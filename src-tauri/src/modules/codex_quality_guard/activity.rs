//! Only a real upstream attempt owns a lease. No saved timestamps, log replay,
//! account identifiers, prompts, gateway locks or per-request worker tasks.
use super::{now_ms, policy::MINUTE, WAKE};
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering::SeqCst};

#[derive(Default)]
struct Activity {
    last: AtomicI64,
    in_flight: AtomicUsize,
}
use std::sync::{Arc, LazyLock, RwLock};

// A draining stream owns the old epoch. Stop swaps the epoch rather than zeroing
// shared counters that the old stream might later decrement or refresh.
static SERVICE: LazyLock<RwLock<Arc<Activity>>> =
    LazyLock::new(|| RwLock::new(Arc::new(Activity::default())));

fn current() -> Arc<Activity> {
    SERVICE.read().unwrap_or_else(|e| e.into_inner()).clone()
}

impl Activity {
    fn start(&self, now: i64) -> bool {
        let empty = self.in_flight.fetch_add(1, SeqCst) == 0;
        let previous = self.last.swap(now, SeqCst);
        // Wake once when resuming from a possible idle window, not for every token/request.
        previous == 0 || (empty && (now < previous || now - previous >= MINUTE))
    }

    fn end(&self, now: i64) {
        self.last.fetch_max(now, SeqCst);
        self.in_flight.fetch_sub(1, SeqCst);
    }

    fn status(&self, enabled: bool, running: bool, idle: u32, now: i64) -> &'static str {
        if !enabled {
            return "disabled";
        }
        if !running {
            return "waiting";
        }
        let busy = self.in_flight.load(SeqCst) > 0;
        let last = self.last.load(SeqCst);
        if last > 0 && (busy || (now >= last && now - last < i64::from(idle) * MINUTE)) {
            "active"
        } else if last == 0 {
            "waiting"
        } else {
            "idle"
        }
    }
}

pub(crate) struct BusinessRequest(Arc<Activity>);

pub(crate) fn service_stopped() {
    *SERVICE.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(Activity::default());
    WAKE.notify_one();
}

pub(crate) fn begin_activity() -> BusinessRequest {
    let epoch = current();
    if epoch.start(now_ms()) {
        WAKE.notify_one();
    }
    BusinessRequest(epoch)
}

impl Drop for BusinessRequest {
    fn drop(&mut self) {
        self.0.end(now_ms());
    }
}

pub(super) fn status(cfg: &super::Config, running: bool, now: i64) -> &'static str {
    current().status(cfg.enabled, running, cfg.idle_timeout_minutes, now)
}

pub(super) fn last() -> Option<i64> {
    let t = current().last.load(SeqCst);
    (t > 0).then_some(t)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_draining_request_never_reopens_the_new_service_epoch() {
        let old = Arc::new(Activity::default());
        old.start(MINUTE);
        let new = Arc::new(Activity::default());
        new.start(250 * MINUTE);
        new.end(250 * MINUTE);
        old.end(290 * MINUTE);
        assert_eq!(new.status(true, true, 30, 290 * MINUTE), "idle");
        assert_eq!(new.last.load(SeqCst), 250 * MINUTE);
    }

    #[test]
    fn fresh_launch_streams_and_inclusive_idle_boundary() {
        let activity = Activity::default();
        assert_eq!(activity.status(true, true, 30, 42), "waiting");
        assert!(activity.start(100));
        assert!(!activity.start(101));
        activity.end(120);
        assert_eq!(activity.status(true, true, 30, 90 * MINUTE), "active");
        activity.end(91 * MINUTE);
        assert_eq!(activity.status(true, true, 30, 121 * MINUTE - 1), "active");
        assert_eq!(activity.status(true, true, 30, 121 * MINUTE), "idle");
        assert!(activity.start(150 * MINUTE));
        assert_eq!(activity.status(false, true, 30, 150 * MINUTE), "disabled");
        assert_eq!(activity.status(true, false, 30, 150 * MINUTE), "waiting");
        activity.end(151 * MINUTE);
        assert_eq!(activity.status(true, true, 30, 151 * MINUTE), "active");
    }
}
