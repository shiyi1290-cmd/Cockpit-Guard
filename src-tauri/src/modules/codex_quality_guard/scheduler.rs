use super::{
    activity, candy_grader, emit, now_ms,
    policy::{self, MINUTE},
    quality_guard_pool_context, state, Config, Member, Pool, Probe, Record, Runtime, Status,
    Verdict, GUARD, WAKE,
};
use crate::modules::{
    codex_local_access::{quality_guard_service_running, run_quality_guard_member_probe},
    logger,
};
use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::sync::watch;
static STOP: OnceLock<watch::Sender<bool>> = OnceLock::new();

pub(crate) fn start(app: AppHandle) {
    let (sender, receiver) = watch::channel(false);
    if STOP.set(sender).is_ok() {
        tauri::async_runtime::spawn(run(app, receiver));
    }
}

pub(crate) fn stop() {
    if let Some(tx) = STOP.get() {
        let _ = tx.send(true);
    }
}

fn due(
    cfg: &Config,
    active: bool,
    m: &Member,
    r: &Record,
    now: i64,
) -> Option<(&'static str, i64)> {
    if !cfg.enabled
        || !active
        || !super::can_probe_manually(m)
        || !m.probe_eligible
        || m.fingerprint.is_empty()
        || r.pending_gateway_sync.is_some()
        || m.hourly.is_some_and(|n| {
            n <= m
                .hourly_floor
                .saturating_add(cfg.quota_floor_margin_percent)
        })
        || m.weekly.is_some_and(|n| {
            n <= m
                .weekly_floor
                .saturating_add(cfg.quota_floor_margin_percent)
        })
    {
        return None;
    }
    if r.status == Status::Quarantined {
        let at = r.next_probe_at.unwrap_or(0);
        return (m.quarantined && m.probe_eligible && at <= now)
            .then_some(("quarantine_retest", at));
    }
    if !m.eligible || m.quarantined {
        return None;
    }
    match r.status {
        Status::Suspected | Status::Observing => {
            let reason = if r.status == Status::Suspected {
                "confirm_suspected"
            } else {
                "observation"
            };
            let at = r.next_probe_at?;
            (at <= now).then_some((reason, at))
        }
        Status::Healthy | Status::Untested => {
            // The service is the activity boundary. Never-used backups are members too.
            let at = r
                .last_patrol_at
                .map_or(0, |t| t + i64::from(cfg.patrol_interval_minutes) * MINUTE);
            (at <= now).then_some(("patrol", at))
        }
        Status::Quarantined => None,
    }
}

#[derive(Clone)]
struct Job {
    member: Member,
    revision: u64,
    generation: u64,
    previous_patrol: Option<i64>,
    previous_retest: Option<i64>,
    config_generation: u64,
    config: Config,
    reason: &'static str,
}

tokio::task_local! {
    // This scope travels with a single future (including join_all), never an OS thread.
    static DISPATCH: Job;
}

pub(crate) fn in_probe() -> bool {
    DISPATCH.try_with(|_| ()).is_ok()
}

/// The shared transport calls this after preparing credentials, immediately before sending.
/// A user can disable Guard or remove a member while preparation is in flight.
pub(crate) async fn check_dispatch() -> Result<(), String> {
    let Ok(job) = DISPATCH.try_with(Clone::clone) else {
        return Ok(());
    };
    let pool = quality_guard_pool_context().await?;
    let slot = GUARD.lock().await;
    let rt = slot.as_ref().ok_or("GUARD_CANCELLED")?;
    let now = now_ms();
    let manual = job.reason == "manual";
    let Some(m) = pool.members.iter().find(|m| m.id == job.member.id) else {
        return Err("GUARD_CANCELLED".into());
    };
    if rt.config_generation != job.config_generation
        || pool.revision != job.revision
        || job.member.fingerprint != m.fingerprint
        || !m.supported
        || !super::can_probe_manually(m)
        || job.member.manual != m.manual
        || job.member.quarantined != m.quarantined
        || rt.state.rate_limited_until.is_some_and(|at| at > now)
        || !rt
            .state
            .accounts
            .get(&m.id)
            .is_some_and(|r| policy::matches_binding(r, m, job.generation))
        || (!manual
            && (m.manual
                || !m.probe_eligible
                || activity::status(&rt.state.config, pool.running, now) != "active"))
    {
        return Err("GUARD_CANCELLED".into());
    }
    Ok(())
}

fn select_job(rt: &mut Runtime, pool: &Pool, automatic: bool, now: i64) -> Option<Job> {
    let state = &mut rt.state;
    let mut manual = None;
    while !state.queued_probe_account_ids.is_empty() {
        let id = state.queued_probe_account_ids.remove(0);
        if let Some(m) = pool.members.iter().find(|m| {
            m.id == id
                && super::can_probe_manually(m)
                && !state.running_probe_account_ids.contains(&id)
                && state.accounts[&id].pending_gateway_sync.is_none()
        }) {
            manual = Some((m, "manual"));
            break;
        }
    }
    let (m, reason) = if let Some(job) = manual {
        job
    } else if automatic {
        pool.members
            .iter()
            .filter_map(|m| {
                let r = state.accounts.get(&m.id)?;
                if state.running_probe_account_ids.contains(&m.id) {
                    return None;
                }
                let (reason, at) = due(&state.config, automatic && pool.running, m, r, now)?;
                Some((m, reason, at))
            })
            .min_by_key(|(_, reason, at)| (*reason == "patrol", *at))
            .map(|(m, reason, _)| (m, reason))?
    } else {
        return None;
    };
    Some(Job {
        member: m.clone(),
        revision: pool.revision,
        config_generation: rt.config_generation,
        generation: state.accounts[&m.id].quarantine_generation,
        previous_patrol: state.accounts[&m.id].last_patrol_at,
        previous_retest: state.accounts[&m.id].next_probe_at,
        config: state.config.clone(),
        reason,
    })
}

async fn record_sync_failure(rt: &mut Runtime, error: &str) {
    logger::log_warn(&format!("[QualityGuard] Gateway sync failed: {error}"));
    let mut next = rt.state.clone();
    for r in next
        .accounts
        .values_mut()
        .filter(|r| r.pending_gateway_sync.is_some())
    {
        r.last_error_code = Some("gateway_sync_failed".into());
        r.last_guard_warning = Some("gateway_sync_failed".into());
    }
    if rt.commit(next, None).await.is_err() {
        logger::log_warn("[QualityGuard] Could not persist gateway sync warning");
    }
}

fn reserve(r: &mut Record, reason: &str, cfg: &Config, now: i64) {
    // Store the dispatch before network I/O. A crash cannot immediately duplicate a billed task.
    match reason {
        "manual" => {}
        "patrol" => r.last_patrol_at = Some(now),
        "quarantine_retest" => {
            r.next_probe_at = Some(
                now + i64::from(cfg.recovery_intervals_minutes[r.backoff_step.min(3) as usize])
                    * MINUTE,
            )
        }
        _ => r.next_probe_at = Some(now + i64::from(cfg.suspected_retest_minutes) * MINUTE),
    }
}

async fn prepare(app: &AppHandle) -> Result<(Vec<Job>, Duration), String> {
    let mut slot = GUARD.lock().await;
    let rt = Runtime::get(&mut slot).await?;
    let now = now_ms();
    let manual = !rt.state.queued_probe_account_ids.is_empty();
    let live = activity::status(&rt.state.config, true, now) == "active";
    rt.service_running = live && quality_guard_service_running().await;
    let status = activity::status(&rt.state.config, rt.service_running || !live, now);
    let changed = status != rt.state.activity_status;
    rt.state.activity_status = status.into();
    if rt.state.rate_limited_until.is_some_and(|t| now >= t) {
        rt.state.rate_limited_until = None;
        emit(app);
    }
    if changed {
        emit(app);
    }
    let cooldown = rt.state.rate_limited_until;
    let active = status == "active";
    // Sleep until a real request/config change while disabled or idle. No local CLI or API polling.
    let mut delay = if active { 60_000 } else { 86_400_000 };
    if active {
        if let Some(last) = activity::last() {
            let remaining = last + i64::from(rt.state.config.idle_timeout_minutes) * MINUTE - now;
            if remaining > 0 {
                delay = delay.min(remaining);
            }
        }
    }
    if let Some(end) = cooldown {
        delay = delay.min((end - now).max(1));
    }
    if !rt.pending() && ((!active && !manual) || cooldown.is_some()) {
        return Ok((Vec::new(), Duration::from_millis(delay as u64)));
    }
    let pool = quality_guard_pool_context().await?;
    if rt.reconcile(&pool).await? {
        emit(app);
    }
    if rt.pending() {
        match rt.flush(&pool, false).await {
            Ok(true) => {
                emit(app);
                return Ok((Vec::new(), Duration::from_millis(100)));
            }
            Err(err) => {
                record_sync_failure(rt, &err).await;
                emit(app);
            }
            Ok(false) => {}
        }
        if rt.pending() {
            delay = delay.min(20_000);
        }
    }
    if cooldown.is_some() {
        return Ok((Vec::new(), Duration::from_millis(delay as u64)));
    }
    let now = now_ms();
    let automatic = !manual && activity::status(&rt.state.config, pool.running, now) == "active";
    let mut jobs = Vec::new();
    for _ in 0..rt.state.config.probe_concurrency {
        let Some(job) = select_job(rt, &pool, automatic, now) else {
            break;
        };
        rt.state
            .running_probe_account_ids
            .push(job.member.id.clone());
        jobs.push(job);
    }
    if jobs.is_empty() {
        if manual {
            emit(app);
        }
        if active {
            if let Some(due) = rt.snapshot().next_patrol_at.filter(|t| *t > now) {
                delay = delay.min(due - now);
            }
        }
        return Ok((jobs, Duration::from_millis(delay.max(1) as u64)));
    }
    let mut next = rt.state.clone();
    next.running_probe_account_id = next.running_probe_account_ids.first().cloned();
    for job in &jobs {
        if let Some(r) = next.accounts.get_mut(&job.member.id) {
            reserve(r, job.reason, &job.config, now);
        }
        next.daily_probes_used = next.daily_probes_used.saturating_add(1);
    }
    if let Err(e) = rt.commit(next, None).await {
        rt.state.running_probe_account_ids.clear();
        return Err(e);
    }
    emit(app);
    Ok((jobs, Duration::ZERO))
}

async fn pause_for_limit() {
    let mut slot = GUARD.lock().await;
    if let Some(rt) = slot.as_mut() {
        let mut next = rt.state.clone();
        next.rate_limited_until = Some(now_ms() + 30 * MINUTE);
        next.queued_probe_account_ids.clear();
        if rt.commit(next.clone(), None).await.is_err() {
            // A database error must not allow the other dispatch to proceed.
            rt.state = next;
            logger::log_warn("[QualityGuard] Cooldown is active but could not be persisted");
        }
    }
}

async fn probe(job: &Job) -> (Probe, Option<u64>) {
    let m = &job.member;
    let start = Instant::now();
    let result = DISPATCH
        .scope(
            job.clone(),
            run_quality_guard_member_probe(
                &m.id,
                &m.source,
                &m.mode,
                &job.config.probe_model,
                &job.config.reasoning_effort,
                &candy_grader::prompt(),
            ),
        )
        .await;
    let revision = result
        .as_ref()
        .ok()
        .and_then(|output| output.credential_revision);
    let mut hourly = m.hourly.map(|n| f64::from(100 - n.clamp(0, 100)));
    let (verdict, parsed_answer, reply_excerpt, error_code) = match result {
        Ok(output) => {
            let output = output.chat;
            let (verdict, answer) = candy_grader::grade_candy_reply(&output.reply);
            if let Some(quota) = output.quota {
                hourly = Some(quota.used_percent);
            }
            (verdict, answer, state::excerpt(&output.reply), None)
        }
        Err(err) if err == "GUARD_CANCELLED" => (
            Verdict::TransportError,
            None,
            String::new(),
            Some("not_dispatched".to_owned()),
        ),
        Err(err) => {
            let (verdict, code) = candy_grader::classify_transport_error(&err);
            if code == "rate_limited" {
                // Prevent a sibling still preparing credentials from sending before join_all returns.
                pause_for_limit().await;
            }
            (verdict, None, String::new(), Some(code.to_owned()))
        }
    };
    (
        Probe {
            id: 0,
            account_id: m.id.clone(),
            auth_mode: m.mode.clone(),
            trigger_reason: job.reason.into(),
            model: job.config.probe_model.clone(),
            reasoning_effort: job.config.reasoning_effort.clone(),
            verdict,
            parsed_answer,
            reply_excerpt,
            error_message: error_code.clone(),
            error_code,
            latency_ms: start.elapsed().as_millis() as u64,
            hourly_used_percent: hourly,
            weekly_used_percent: m.weekly.map(|n| f64::from(100 - n.clamp(0, 100))),
            created_at: now_ms(),
        },
        revision,
    )
}

fn record_verdict(
    next: &mut super::State,
    pool: &Pool,
    p: &Probe,
    limited: bool,
) -> Result<(), String> {
    let now = p.created_at;
    if !limited
        && p.verdict == Verdict::Failed
        && policy::batch_failure(next.recent_history.iter().chain(std::iter::once(p)), now)
    {
        next.circuit_breaker_until = Some(now + 30 * MINUTE);
    }
    let pending: HashSet<_> = next
        .accounts
        .values()
        .filter(|r| r.pending_gateway_sync.as_deref() == Some("quarantine"))
        .map(|r| r.account_id.clone())
        .collect();
    let backup = policy::has_backup(pool, &p.account_id, &pending);
    let breaker = next.circuit_breaker_until.is_some_and(|until| until > now);
    let r = next
        .accounts
        .get_mut(&p.account_id)
        .ok_or("QUALITY_GUARD_NOT_A_MEMBER")?;
    r.last_parsed_answer = p.parsed_answer;
    r.last_error_code.clone_from(&p.error_code);
    r.last_error_message.clone_from(&p.error_message);
    r.last_latency_ms = Some(p.latency_ms);
    // A manual request before a confirmation deadline cannot accelerate isolation.
    let too_early = p.trigger_reason == "manual"
        && p.verdict == Verdict::Failed
        && r.status == Status::Suspected
        && r.next_probe_at.is_some_and(|at| at > now);
    if limited || too_early {
        r.last_verdict = Some(p.verdict);
        r.last_probe_at = Some(now);
        r.updated_at = now;
        return Ok(());
    }
    policy::apply(r, &next.config, p.verdict, now, backup, breaker);
    Ok(())
}

async fn finish(jobs: Vec<Job>, results: Vec<(Probe, Option<u64>)>) -> Result<(), String> {
    let mut slot = GUARD.lock().await;
    let rt = slot.as_mut().ok_or("QUALITY_GUARD_UNAVAILABLE")?;
    rt.state.running_probe_account_id = None;
    rt.state.running_probe_account_ids.clear();
    let limited = results
        .iter()
        .any(|(p, _)| p.error_code.as_deref() == Some("rate_limited"));
    let pool = quality_guard_pool_context().await?;
    rt.reconcile(&pool).await?;
    // Validate the entire wave against the same pre-publication pool snapshot.
    // Publish once, so quarantining A cannot invalidate B's result in the same wave.
    for (job, (p, revision)) in jobs.into_iter().zip(results) {
        let Some(m) = pool.members.iter().find(|m| m.id == job.member.id) else {
            continue;
        };
        if p.error_code.as_deref() == Some("not_dispatched") {
            let mut next = rt.state.clone();
            next.daily_probes_used = next.daily_probes_used.saturating_sub(1);
            if let Some(record) = next.accounts.get_mut(&m.id) {
                if policy::matches_binding(record, m, job.generation) {
                    if job.reason == "patrol" {
                        record.last_patrol_at = job.previous_patrol;
                    } else if job.reason != "manual"
                        && rt.config_generation == job.config_generation
                    {
                        record.next_probe_at = job.previous_retest;
                    }
                }
            }
            rt.commit(next, None).await?;
            continue;
        }
        if rt.config_generation != job.config_generation
            || pool.revision != job.revision
            || m.credential_revision != revision.unwrap_or(job.member.credential_revision)
            || m.fingerprint != job.member.fingerprint
            || !m.supported
            || !policy::matches_binding(&rt.state.accounts[&m.id], m, job.generation)
        {
            continue;
        }
        let mut next = rt.state.clone();
        record_verdict(&mut next, &pool, &p, limited)?;
        rt.commit(next, Some(p)).await?;
    }
    if rt.pending() {
        if let Err(err) = rt.flush(&pool, true).await {
            record_sync_failure(rt, &err).await;
        }
    }
    Ok(())
}

async fn run(app: AppHandle, mut stop: watch::Receiver<bool>) {
    let mut delay = Duration::ZERO;
    loop {
        tokio::select! {
            biased;
            _ = stop.changed() => break,
            _ = WAKE.notified() => {},
            _ = tokio::time::sleep(delay) => {},
        }
        let jobs = match prepare(&app).await {
            Ok((jobs, wait)) => {
                delay = wait;
                jobs
            }
            Err(_) => {
                logger::log_warn("[QualityGuard] State or gateway synchronization pending");
                delay = Duration::from_secs(30);
                continue;
            }
        };
        if jobs.is_empty() {
            continue;
        }
        let results = tokio::select! {
            biased;
            _ = stop.changed() => break,
            results = futures::future::join_all(jobs.iter().map(probe)) => results,
        };
        if finish(jobs, results).await.is_err() {
            logger::log_warn("[QualityGuard] Could not commit wave or sync gateway");
            delay = Duration::from_secs(30);
        }
        emit(&app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member() -> Member {
        Member {
            id: "a".into(),
            supported: true,
            manual_probe_eligible: true,
            probe_eligible: true,
            eligible: true,
            fingerprint: "binding".into(),
            hourly: Some(21),
            hourly_floor: 15,
            weekly: Some(6),
            ..Default::default()
        }
    }

    #[test]
    fn routable_but_unauthorized_never_enters_a_dispatch_loop() {
        let cfg = Config {
            enabled: true,
            ..Default::default()
        };
        let m = Member {
            manual_probe_eligible: false,
            probe_eligible: true,
            ..member()
        };
        assert!(due(&cfg, true, &m, &Record::default(), 1).is_none());
    }

    #[test]
    fn pool_wide_without_member_traffic_and_no_catch_up() {
        let m = member();
        let mut r = Record::default();
        let cfg = Config {
            enabled: true,
            patrol_interval_minutes: 120,
            ..Default::default()
        };
        let first = 9 * 60 * MINUTE;
        assert_eq!(due(&cfg, true, &m, &r, first), Some(("patrol", 0)));
        reserve(&mut r, "patrol", &cfg, first);
        assert_eq!(due(&cfg, true, &m, &r, first + 75 * MINUTE), None);
        assert_eq!(due(&cfg, false, &m, &r, first + 120 * MINUTE), None);
        let resume = first + 420 * MINUTE;
        assert!(due(&cfg, true, &m, &r, resume).is_some());
        reserve(&mut r, "patrol", &cfg, resume);
        assert_eq!(due(&cfg, true, &m, &r, resume + 1), None);
        reserve(&mut r, "manual", &cfg, resume + MINUTE);
        assert_eq!(r.last_patrol_at, Some(resume));
    }

    #[test]
    fn active_only_for_all_automatic_modes_and_floor_protection() {
        let now = 1000 * MINUTE;
        let mut m = member();
        let mut cfg = Config::default();
        let mut r = Record::default();
        assert_eq!(due(&cfg, true, &m, &r, now), None);
        cfg.enabled = true;
        for status in [
            Status::Untested,
            Status::Healthy,
            Status::Suspected,
            Status::Observing,
            Status::Quarantined,
        ] {
            r.status = status;
            r.next_probe_at = Some(now);
            m.quarantined = status == Status::Quarantined;
            m.eligible = !m.quarantined;
            m.probe_eligible = true;
            assert!(due(&cfg, false, &m, &r, now).is_none());
            assert!(due(&cfg, true, &m, &r, now).is_some());
        }
        m.weekly = Some(5);
        assert!(due(&cfg, true, &m, &r, now).is_none());
        m.weekly = None;
        m.manual = true;
        assert!(due(&cfg, true, &m, &r, now).is_none());
        m.manual = false;
        m.probe_eligible = false;
        assert!(due(&cfg, true, &m, &r, now).is_none());
    }

    #[test]
    fn rate_limited_wave_and_early_manual_failure_are_log_only() {
        let mut state = super::super::State::default();
        state.config.enabled = true;
        state.config.mode = super::super::Mode::AutoQuarantine;
        let mut pool = Pool::default();
        pool.members.push(member());
        pool.members.push(Member {
            id: "b".into(),
            ..member()
        });
        policy::reconcile(&mut state, &pool, 0);
        let mut p = state::sample("a", 1);
        record_verdict(&mut state, &pool, &p, true).unwrap();
        assert_eq!(state.accounts["a"].consecutive_failures, 0);
        record_verdict(&mut state, &pool, &p, false).unwrap();
        p.trigger_reason = "manual".into();
        p.created_at = MINUTE;
        record_verdict(&mut state, &pool, &p, false).unwrap();
        assert_eq!(state.accounts["a"].status, Status::Suspected);
        assert_eq!(state.accounts["a"].consecutive_failures, 1);
    }

    #[test]
    fn breaker_counts_distinct_accounts_within_window() {
        let now = 100 * MINUTE;
        let mut probes = vec![
            state::sample("a", now),
            state::sample("b", now),
            state::sample("a", now),
        ];
        assert!(!policy::batch_failure(probes.iter(), now));
        probes.push(state::sample("c", now - 15 * MINUTE));
        assert!(policy::batch_failure(probes.iter(), now));
        assert!(!policy::batch_failure(probes.iter(), now + 1));
        for id in ["d", "e", "f", "g"] {
            let mut p = state::sample(id, now);
            p.verdict = Verdict::Passed;
            probes.push(p);
        }
        assert!(!policy::batch_failure(probes.iter(), now));
        probes.pop();
        assert!(policy::batch_failure(probes.iter(), now));
    }
}
