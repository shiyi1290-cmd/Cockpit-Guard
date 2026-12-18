import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useEscCloseTopmost } from "../../hooks/useEscClose";
import { useModalFocusTrap } from "../../hooks/useModalFocusTrap";
import { useModalScrollLock } from "../../hooks/useModalScrollLock";
import type { CodexLocalAccessCollection } from "../../types/codexLocalAccess";
import type {
  CodexCandyGradeVerdict,
  CodexQualityGuardConfig,
  CodexQualityGuardProbeRecord,
  CodexQualityGuardState,
} from "../../types/codexQualityGuard";
import {
  buildQualityGuardProbeModelOptions,
  consumeForceDisableConfirmNonce,
  countQuarantinedAccounts,
  DEFAULT_QUALITY_GUARD_CONFIG,
  formatCandyTuple,
  formatQualityCountdown,
  normalizeQualityGuardTimestampMs,
  isGuardRoundBusy,
  readQualityGuardSettings,
  visibleNextPatrol,
  QUALITY_GUARD_REASONING_EFFORTS,
  resolvePendingDisableConfigAfterSubmit,
  resolvePendingDisableConfigForSubmit,
  shouldPromptDisableConfirmation,
  summarizeQualityGuardAccounts,
  type QualityGuardConfigUpdateOutcome,
} from "../../services/codexQualityGuardService";

function verdictKey(verdict: CodexCandyGradeVerdict):
  | "codex.qualityGuard.verdict.passed"
  | "codex.qualityGuard.verdict.failed"
  | "codex.qualityGuard.verdict.format_warn"
  | "codex.qualityGuard.verdict.inconclusive"
  | "codex.qualityGuard.verdict.transport_error" {
  switch (verdict) {
    case "passed":
      return "codex.qualityGuard.verdict.passed";
    case "failed":
      return "codex.qualityGuard.verdict.failed";
    case "format_warn":
      return "codex.qualityGuard.verdict.format_warn";
    case "inconclusive":
      return "codex.qualityGuard.verdict.inconclusive";
    default:
      return "codex.qualityGuard.verdict.transport_error";
  }
}

function verdictPillClass(verdict: CodexCandyGradeVerdict): string {
  switch (verdict) {
    case "passed":
      return "codex-api-service-pill success";
    case "failed":
      return "codex-api-service-pill error";
    case "format_warn":
    case "inconclusive":
      return "codex-api-service-pill codex-quality-guard-pill-warning";
    default:
      return "codex-api-service-pill muted";
  }
}

function triggerReasonKey(reason: string):
  | "codex.qualityGuard.triggers.patrol"
  | "codex.qualityGuard.triggers.confirm_suspected"
  | "codex.qualityGuard.triggers.quarantine_retest"
  | "codex.qualityGuard.triggers.observation"
  | "codex.qualityGuard.triggers.manual"
  | null {
  switch (reason) {
    case "patrol":
      return "codex.qualityGuard.triggers.patrol";
    case "confirm_suspected":
      return "codex.qualityGuard.triggers.confirm_suspected";
    case "quarantine_retest":
      return "codex.qualityGuard.triggers.quarantine_retest";
    case "observation":
      return "codex.qualityGuard.triggers.observation";
    case "manual":
      return "codex.qualityGuard.triggers.manual";
    default:
      return null;
  }
}

function reasoningEffortKey(effort: string):
  | "codex.wakeup.reasoningEfforts.low"
  | "codex.wakeup.reasoningEfforts.medium"
  | "codex.wakeup.reasoningEfforts.high"
  | "codex.wakeup.reasoningEfforts.xhigh" {
  switch (effort) {
    case "low":
      return "codex.wakeup.reasoningEfforts.low";
    case "medium":
      return "codex.wakeup.reasoningEfforts.medium";
    case "xhigh":
      return "codex.wakeup.reasoningEfforts.xhigh";
    default:
      return "codex.wakeup.reasoningEfforts.high";
  }
}

export interface CodexQualityGuardEvidenceModalProps {
  open: boolean;
  records: CodexQualityGuardProbeRecord[];
  loading?: boolean;
  error?: string;
  resolveAccountLabel: (accountId: string) => string;
  formatDateTime: (value: number | null | undefined) => string;
  formatLatencyMs: (value: number) => string;
  onClose: () => void;
}

export function CodexQualityGuardEvidenceModal({
  open,
  records,
  loading = false,
  error = "",
  resolveAccountLabel,
  formatDateTime,
  formatLatencyMs,
  onClose,
}: CodexQualityGuardEvidenceModalProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [selectedRecordId, setSelectedRecordId] = useState<number | null>(null);

  useEffect(() => {
    if (!open) {
      setSelectedRecordId(null);
      return;
    }
    setSelectedRecordId((current) =>
      current != null && records.some((item) => item.id === current)
        ? current
        : records[0]?.id ?? null,
    );
  }, [open, records]);

  useEscCloseTopmost(open, onClose, dialogRef);
  useModalFocusTrap(dialogRef, open);
  useModalScrollLock(open);

  if (!open) return null;

  const activeRecord =
    records.find((item) => item.id === selectedRecordId) ?? records[0] ?? null;
  const triggerKey = activeRecord
    ? triggerReasonKey(activeRecord.triggerReason)
    : null;
  const parsedTuple = activeRecord
    ? formatCandyTuple(activeRecord.parsedAnswer)
    : "";
  const hourlyQuota =
    activeRecord?.hourlyUsedPercent != null
      ? `${Math.round(100 - activeRecord.hourlyUsedPercent)}%`
      : "--";
  const weeklyQuota =
    activeRecord?.weeklyUsedPercent != null
      ? `${Math.round(100 - activeRecord.weeklyUsedPercent)}%`
      : "--";

  return createPortal(
    <div
      className="modal-overlay codex-quality-guard-modal-overlay"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        className="modal codex-quality-guard-evidence-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id={titleId}>{t("codex.qualityGuard.evidenceTitle")}</h2>
          <button
            type="button"
            className="modal-close"
            onClick={onClose}
            aria-label={t("common.close")}
          >
            <X size={18} />
          </button>
        </div>

        <div className="modal-body codex-quality-guard-evidence-body">
          {loading ? (
            <div className="codex-quality-guard-history-empty">
              {t("common.loading")}
            </div>
          ) : error ? (
            <div className="codex-api-service-message error" role="alert">
              <AlertTriangle size={15} />
              <span>{error}</span>
            </div>
          ) : !activeRecord ? (
            <div className="codex-quality-guard-history-empty">
              {t("codex.qualityGuard.historyEmpty")}
            </div>
          ) : (
            <>
              {records.length > 1 && (
                <div className="codex-quality-guard-evidence-tabs">
                  {records.map((item) => {
                    const active = item.id === activeRecord.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`codex-quality-guard-evidence-tab${active ? " is-active" : ""}`}
                        onClick={() => setSelectedRecordId(item.id)}
                      >
                        <span>
                          {formatDateTime(
                            normalizeQualityGuardTimestampMs(item.createdAt),
                          )}
                        </span>
                        <span className={verdictPillClass(item.verdict)}>
                          {t(verdictKey(item.verdict))}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="codex-quality-guard-evidence-grid">
                <div className="codex-quality-guard-evidence-item">
                  <span>{t("codex.qualityGuard.evidenceFields.account")}</span>
                  <strong>{resolveAccountLabel(activeRecord.accountId)}</strong>
                </div>
                <div className="codex-quality-guard-evidence-item">
                  <span>{t("codex.qualityGuard.evidenceFields.verdict")}</span>
                  <div>
                    <span className={verdictPillClass(activeRecord.verdict)}>
                      {t(verdictKey(activeRecord.verdict))}
                    </span>
                  </div>
                </div>
                <div className="codex-quality-guard-evidence-item">
                  <span>
                    {t("codex.qualityGuard.evidenceFields.parsedAnswer")}
                  </span>
                  <strong>{parsedTuple || "--"}</strong>
                  <small>
                    {t("codex.qualityGuard.evidenceFields.expectedAnswer")}
                  </small>
                </div>
                <div className="codex-quality-guard-evidence-item">
                  <span>
                    {t("codex.qualityGuard.evidenceFields.modelEffort")}
                  </span>
                  <strong>
                    {activeRecord.model} · {activeRecord.reasoningEffort}
                  </strong>
                </div>
                <div className="codex-quality-guard-evidence-item">
                  <span>{t("codex.qualityGuard.evidenceFields.trigger")}</span>
                  <strong>
                    {triggerKey ? t(triggerKey) : activeRecord.triggerReason}
                  </strong>
                </div>
                <div className="codex-quality-guard-evidence-item">
                  <span>{t("codex.qualityGuard.evidenceFields.authMode")}</span>
                  <strong>{activeRecord.authMode}</strong>
                </div>
                <div className="codex-quality-guard-evidence-item">
                  <span>{t("codex.qualityGuard.evidenceFields.latency")}</span>
                  <strong>{formatLatencyMs(activeRecord.latencyMs)}</strong>
                </div>
                <div className="codex-quality-guard-evidence-item">
                  <span>
                    {t("codex.qualityGuard.evidenceFields.quotaSnapshot")}
                  </span>
                  <strong>
                    5h {hourlyQuota} · {t("codex.localAccess.quotaPool.weeklyShort")} {weeklyQuota}
                  </strong>
                </div>
                <div className="codex-quality-guard-evidence-item">
                  <span>{t("codex.qualityGuard.evidenceFields.time")}</span>
                  <strong>
                    {formatDateTime(
                      normalizeQualityGuardTimestampMs(activeRecord.createdAt),
                    )}
                  </strong>
                </div>
              </div>

              {(activeRecord.errorCode || activeRecord.errorMessage) && (
                <div className="codex-api-service-message error">
                  <AlertTriangle size={15} />
                  <span>
                    {[activeRecord.errorCode, activeRecord.errorMessage]
                      .filter(Boolean)
                      .join(": ")}
                  </span>
                </div>
              )}

              <div className="codex-quality-guard-evidence-excerpt">
                <span>
                  {t("codex.qualityGuard.evidenceFields.replyExcerpt")}
                </span>
                <pre>{activeRecord.replyExcerpt || "--"}</pre>
              </div>
            </>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export interface CodexQualityGuardPanelProps {
  qualityState: CodexQualityGuardState | null;
  collection: CodexLocalAccessCollection | null;
  modelIds: string[];
  eligibleMemberCount: number;
  busy: boolean;
  loadError?: string;
  forceDisableConfirmNonce?: number;
  resolveAccountLabel: (accountId: string) => string;
  formatDateTime: (value: number | null | undefined) => string;
  formatLatencyMs: (value: number) => string;
  onRetryLoad?: () => void;
  onConsumeForceDisableConfirm?: () => void;
  onUpdateConfig: (
    config: CodexQualityGuardConfig,
    clearQuarantinedOnDisable?: boolean | null,
  ) => Promise<QualityGuardConfigUpdateOutcome | void>;
  onProbePool: (quarantinedOnly: boolean) => Promise<void>;
}

export function CodexQualityGuardPanel({
  qualityState,
  collection,
  modelIds,
  eligibleMemberCount,
  busy,
  loadError = "",
  forceDisableConfirmNonce = 0,
  resolveAccountLabel,
  formatDateTime,
  formatLatencyMs,
  onRetryLoad,
  onConsumeForceDisableConfirm,
  onUpdateConfig,
  onProbePool,
}: CodexQualityGuardPanelProps) {
  const { t } = useTranslation();
  const config = qualityState?.config ?? DEFAULT_QUALITY_GUARD_CONFIG;
  const [disableConfirmOpen, setDisableConfirmOpen] = useState(false);
  const [pendingDisableConfig, setPendingDisableConfig] =
    useState<CodexQualityGuardConfig | null>(null);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [selectedEvidence, setSelectedEvidence] =
    useState<CodexQualityGuardProbeRecord | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [invalidSettings, setInvalidSettings] = useState(false);
  const modelListId = useId();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const confirmDialogRef = useRef<HTMLDivElement>(null);
  const lastConsumedDisableNonceRef = useRef(0);
  const confirmTitleId = useId();
  const confirmBodyId = useId();

  useEffect(() => {
    const decision = consumeForceDisableConfirmNonce(
      forceDisableConfirmNonce,
      lastConsumedDisableNonceRef.current,
    );
    lastConsumedDisableNonceRef.current = decision.nextLastConsumedNonce;
    if (decision.shouldOpen) {
      setDisableConfirmOpen(true);
      onConsumeForceDisableConfirm?.();
    }
  }, [forceDisableConfirmNonce, onConsumeForceDisableConfirm]);

  useEffect(() => {
    const until = Math.max(qualityState?.circuitBreakerUntil ?? 0, qualityState?.rateLimitedUntil ?? 0);
    const now = Date.now();
    setNowMs(now);
    if (until <= now) return;
    const timer = window.setInterval(() => {
      const next = Date.now();
      setNowMs(next);
      if (next >= until) window.clearInterval(timer);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [qualityState?.circuitBreakerUntil, qualityState?.rateLimitedUntil]);

  const closeConfirmModal = () => {
    setDisableConfirmOpen(false);
    setPendingDisableConfig(null);
  };
  useEscCloseTopmost(disableConfirmOpen, closeConfirmModal, confirmDialogRef);
  useModalFocusTrap(confirmDialogRef, disableConfirmOpen);
  useModalScrollLock(disableConfirmOpen);

  const summary = useMemo(
    () => summarizeQualityGuardAccounts(qualityState, collection),
    [qualityState, collection],
  );
  const quarantinedCount = useMemo(
    () => countQuarantinedAccounts(qualityState, collection),
    [qualityState, collection],
  );

  const activityLabels = {
    disabled: t("codex.qualityGuard.activity.disabled"),
    waiting: t("codex.qualityGuard.activity.waiting"),
    active: t("codex.qualityGuard.activity.active"),
    idle: t("codex.qualityGuard.activity.idle"),
  };

  const submitConfigUpdate = async (nextConfig: CodexQualityGuardConfig) => {
    setPendingDisableConfig(
      resolvePendingDisableConfigForSubmit(config.enabled, nextConfig),
    );
    let outcome: QualityGuardConfigUpdateOutcome | void = "failed";
    try {
      outcome = await onUpdateConfig(nextConfig);
    } finally {
      setPendingDisableConfig((current) =>
        resolvePendingDisableConfigAfterSubmit(current, outcome),
      );
    }
  };

  const handleToggleEnabled = (nextEnabled: boolean) => {
    if (busy) return;
    if (shouldPromptDisableConfirmation(nextEnabled, qualityState, collection)) {
      setPendingDisableConfig({ ...config, enabled: false });
      setDisableConfirmOpen(true);
      return;
    }
    submitConfigUpdate({ ...config, enabled: nextEnabled });
  };

  const handleConfirmDisable = async (clearQuarantinedOnDisable: boolean) => {
    const nextConfig = pendingDisableConfig ?? { ...config, enabled: false };
    setDisableConfirmOpen(false);
    setPendingDisableConfig(null);
    await onUpdateConfig(
      { ...nextConfig, enabled: false },
      clearQuarantinedOnDisable,
    );
  };

  const saveSettings = async (form: HTMLFormElement) => {
    const next = readQualityGuardSettings(config, new FormData(form));
    setInvalidSettings(!next);
    if (!next) return;
    const outcome = await onUpdateConfig(next);
    if (outcome === "updated") setSettingsOpen(false);
  };

  const breakerMs = normalizeQualityGuardTimestampMs(
    qualityState?.circuitBreakerUntil,
  );
  const breakerCountdown =
    breakerMs && breakerMs > nowMs
      ? formatQualityCountdown(breakerMs, nowMs)
      : "";

  const recentHistory = qualityState?.recentHistory ?? [];
  const running = qualityState?.runningProbeAccountIds?.length
    ? qualityState.runningProbeAccountIds
    : qualityState?.runningProbeAccountId ? [qualityState.runningProbeAccountId] : [];
  const queuedCount = qualityState?.queuedProbeAccountIds?.length ?? 0;
  const controlsDisabled = busy || !qualityState;
  const roundBusy = isGuardRoundBusy(qualityState);
  const coolingDown = (qualityState?.rateLimitedUntil ?? 0) > nowMs;
  const canProbe = !controlsDisabled && !roundBusy && !coolingDown;
  const nextPatrol = visibleNextPatrol(qualityState);

  return (
    <section className="codex-api-service-panel codex-quality-guard-panel">
      <div className="codex-api-service-panel-head">
        <div className="codex-quality-guard-head-left">
          <h2 className="codex-api-service-title-with-icon">
            <ShieldCheck size={16} />
            {t("codex.qualityGuard.title")}
            {qualityState && (
              <span className="codex-api-service-pill muted" role="status">
                {activityLabels[qualityState.activityStatus]}
              </span>
            )}
          </h2>
          <p className="codex-api-service-panel-desc">
            {t("codex.qualityGuard.desc", {
              hours: config.patrolIntervalMinutes / 60,
              idle: config.idleTimeoutMinutes,
            })}
          </p>
        </div>
        <div className="codex-api-service-head-actions">
          <button type="button" className="btn btn-secondary btn-sm" aria-expanded={settingsOpen}
            disabled={controlsDisabled}
            onClick={() => { setSettingsOpen((open) => !open); setInvalidSettings(false); }}>
            {t("codex.qualityGuard.settings")}
            {settingsOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          <label className="codex-quality-guard-switch">
            <span>{t("codex.qualityGuard.enabledLabel")}</span>
            <input
              type="checkbox"
              role="switch"
              checked={config.enabled}
              disabled={controlsDisabled}
              onChange={(event) => handleToggleEnabled(event.target.checked)}
            />
          </label>
        </div>
      </div>

      {loadError && (
        <div className="codex-api-service-message error" role="alert">
          <AlertTriangle size={15} />
          <span>{t("codex.qualityGuard.loadFailed", { error: loadError })}</span>
          {onRetryLoad && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onRetryLoad}
              disabled={busy}
            >
              <RefreshCw size={12} />
              {t("common.retry")}
            </button>
          )}
        </div>
      )}

      <div className="codex-quality-guard-schedule">
        <span>{config.mode === "auto_quarantine"
          ? t("codex.qualityGuard.modes.auto_quarantine") : t("codex.qualityGuard.modes.monitor_only")}</span>
        <span>{t("codex.qualityGuard.lastProbe", { time: formatDateTime(recentHistory[0]?.createdAt) })}</span>
        <span>{t("codex.qualityGuard.nextPatrol", { time: nextPatrol ? formatDateTime(nextPatrol) : "—" })}</span>
        <span>{t("codex.qualityGuard.perRound", { count: eligibleMemberCount })}</span>
      </div>

      {settingsOpen && (
        <form className="codex-quality-guard-settings" onSubmit={(event) => {
          event.preventDefault();
          void saveSettings(event.currentTarget);
        }}>
          <fieldset disabled={controlsDisabled || roundBusy}>
            <div className="codex-quality-guard-controls">
              <label className="codex-quality-guard-field">
                <span>{t("codex.qualityGuard.modeLabel")}</span>
                <select name="mode" defaultValue={config.mode}>
                  <option value="monitor_only">{t("codex.qualityGuard.modes.monitor_only")}</option>
                  <option value="auto_quarantine">{t("codex.qualityGuard.modes.auto_quarantine")}</option>
                </select>
              </label>
              <label className="codex-quality-guard-field">
                <span>{t("codex.qualityGuard.patrolIntervalLabel")}</span>
                <input type="number" name="hours" required min="1" max="168"
                  defaultValue={config.patrolIntervalMinutes / 60} />
              </label>
              <label className="codex-quality-guard-field">
                <span>{t("codex.qualityGuard.idleMinutes")}</span>
                <input type="number" name="idleTimeoutMinutes" required min="1" max="1440"
                  defaultValue={config.idleTimeoutMinutes} />
              </label>
              <label className="codex-quality-guard-field">
                <span>{t("codex.qualityGuard.probeModelLabel")}</span>
                <input name="probeModel" defaultValue={config.probeModel} list={modelListId} required
                  placeholder={t("codex.qualityGuard.customModelPlaceholder")} autoComplete="off" />
                <datalist id={modelListId}>
                  {buildQualityGuardProbeModelOptions(modelIds, config.probeModel).map((model) => (
                    <option value={model} key={model} />
                  ))}
                </datalist>
              </label>
              <label className="codex-quality-guard-field">
                <span>{t("codex.qualityGuard.reasoningEffortLabel")}</span>
                <select name="reasoningEffort" defaultValue={config.reasoningEffort}>
                  {QUALITY_GUARD_REASONING_EFFORTS.map((effort) => (
                    <option value={effort} key={effort}>{t(reasoningEffortKey(effort))}</option>
                  ))}
                </select>
              </label>
              <label className="codex-quality-guard-field">
                <span>{t("codex.qualityGuard.concurrency")}</span>
                <select name="probeConcurrency" defaultValue={config.probeConcurrency}>
                  <option value="1">1</option>
                  <option value="2">2</option>
                </select>
              </label>
            </div>
            <details className="codex-quality-guard-advanced"
              onInvalidCapture={(event) => { event.currentTarget.open = true; }}>
              <summary>{t("codex.qualityGuard.advanced")}</summary>
              <div className="codex-quality-guard-controls">
                <label className="codex-quality-guard-field">
                  <span>{t("codex.qualityGuard.confirmMinutes")}</span>
                  <input type="number" name="suspectedRetestMinutes" min="1" max="1440" required
                    defaultValue={config.suspectedRetestMinutes} />
                </label>
                {config.recoveryIntervalsMinutes.map((n, index) => (
                  <label className="codex-quality-guard-field" key={index}>
                    <span>{t("codex.qualityGuard.recoveryStep", { step: index + 1 })}</span>
                    <input type="number" name="recoveryMinutes" min="1" max="10080" required defaultValue={n} />
                  </label>
                ))}
              </div>
            </details>
            {invalidSettings && (
              <div role="alert" className="codex-api-service-message error">{t("codex.qualityGuard.invalidSettings")}</div>
            )}
            <div className="codex-api-service-head-actions">
              <button type="button" className="btn btn-secondary btn-sm"
                onClick={() => setSettingsOpen(false)}>{t("common.cancel")}</button>
              <button type="submit" className="btn btn-primary btn-sm">{t("common.save")}</button>
            </div>
          </fieldset>
        </form>
      )}

      {coolingDown && (
        <div className="codex-api-service-message warning" role="status">
          <ShieldAlert size={15} />
          <span>{t("codex.qualityGuard.rateLimit", { time: formatDateTime(qualityState?.rateLimitedUntil) })}</span>
        </div>
      )}

      {breakerCountdown && (
        <div className="codex-api-service-message warning" role="status">
          <ShieldAlert size={15} />
          <span>
            {t("codex.qualityGuard.circuitBreakerBanner", {
              countdown: breakerCountdown,
            })}
          </span>
        </div>
      )}

      <div className="codex-quality-guard-status-bar">
        <div className="codex-quality-guard-pills">
          <span className="codex-api-service-pill success">
            {t("codex.qualityGuard.status.healthy")}{" "}
            {summary.healthy}
          </span>
          <span className="codex-api-service-pill codex-quality-guard-pill-warning">
            {t("codex.qualityGuard.status.suspected")}{" "}
            {summary.suspected}
          </span>
          <span className="codex-api-service-pill codex-quality-guard-pill-info">
            {t("codex.qualityGuard.status.observing")}{" "}
            {summary.observing}
          </span>
          <span className="codex-api-service-pill error">
            {t("codex.qualityGuard.status.quarantined")}{" "}
            {quarantinedCount}
          </span>
          <span className="codex-api-service-pill muted">
            {t("codex.qualityGuard.undetermined")} {summary.inconclusive}
          </span>
          {roundBusy && (
            <span className="codex-quality-guard-running" role="status">
              <RefreshCw size={12} className="loading-spinner" />
              <span>
                {running.length > 0 && t("codex.qualityGuard.probingAccount", {
                  account: running.map(resolveAccountLabel).join(", "),
                })}
                {queuedCount > 0 && t("codex.qualityGuard.queuedCount", { count: queuedCount })}
              </span>
            </span>
          )}
        </div>

        <div className="codex-api-service-head-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void onProbePool(false)}
            disabled={!canProbe || eligibleMemberCount === 0}
          >
            <Play size={13} />
            {t("codex.qualityGuard.probeAllAction")}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void onProbePool(true)}
            disabled={!canProbe || quarantinedCount === 0}
          >
            <RefreshCw size={13} />
            {t("codex.qualityGuard.probeQuarantinedAction")}
          </button>
        </div>
      </div>

      <div className="codex-quality-guard-history-section">
        <button
          type="button"
          className="codex-quality-guard-history-toggle"
          aria-expanded={historyExpanded}
          onClick={() => setHistoryExpanded((current) => !current)}
        >
          <span>
            {t("codex.qualityGuard.recentHistoryTitle", {
              count: recentHistory.length,
            })}
          </span>
          {historyExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>

        {historyExpanded && (
          <div className="codex-quality-guard-history-list">
            {recentHistory.length === 0 ? (
              <div className="codex-quality-guard-history-empty">
                {t("codex.qualityGuard.recentHistoryEmpty")}
              </div>
            ) : (
              recentHistory.map((record) => {
                const tuple = formatCandyTuple(record.parsedAnswer);
                const triggerKey = triggerReasonKey(record.triggerReason);
                return (
                  <button
                    key={record.id}
                    type="button"
                    className="codex-quality-guard-history-row"
                    onClick={() => setSelectedEvidence(record)}
                  >
                    <span className="codex-quality-guard-history-account">
                      {resolveAccountLabel(record.accountId)}
                    </span>
                    <span className="codex-quality-guard-history-meta">
                      {triggerKey ? t(triggerKey) : record.triggerReason}
                    </span>
                    <span className="codex-quality-guard-history-meta">
                      {record.model} · {record.reasoningEffort}
                    </span>
                    <span className="codex-quality-guard-history-meta">
                      {tuple || "--"}
                    </span>
                    <span className={verdictPillClass(record.verdict)}>
                      {t(verdictKey(record.verdict))}
                    </span>
                    <span className="codex-quality-guard-history-meta">
                      {formatLatencyMs(record.latencyMs)} ·{" "}
                      {formatDateTime(
                        normalizeQualityGuardTimestampMs(record.createdAt),
                      )}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        )}
      </div>

      {disableConfirmOpen &&
        createPortal(
          <div
            className="modal-overlay codex-quality-guard-modal-overlay"
            onClick={closeConfirmModal}
          >
            <div
              ref={confirmDialogRef}
              className="modal codex-quality-guard-confirm-modal"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby={confirmTitleId}
              aria-describedby={confirmBodyId}
              tabIndex={-1}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="modal-header">
                <h2 id={confirmTitleId}>
                  {t("codex.qualityGuard.disableModal.title")}
                </h2>
                <button
                  type="button"
                  className="modal-close"
                  onClick={closeConfirmModal}
                  aria-label={t("common.close")}
                >
                  <X size={18} />
                </button>
              </div>
              <div className="modal-body" id={confirmBodyId}>
                <p>
                  {t("codex.qualityGuard.disableModal.message", {
                    count: quarantinedCount,
                  })}
                </p>
              </div>
              <div className="modal-footer codex-quality-guard-confirm-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={closeConfirmModal}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleConfirmDisable(false)}
                >
                  {t("codex.qualityGuard.disableModal.keepAndDisable")}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleConfirmDisable(true)}
                >
                  {t("codex.qualityGuard.disableModal.releaseAndDisable")}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      <CodexQualityGuardEvidenceModal
        open={selectedEvidence !== null}
        records={selectedEvidence ? [selectedEvidence] : []}
        resolveAccountLabel={resolveAccountLabel}
        formatDateTime={formatDateTime}
        formatLatencyMs={formatLatencyMs}
        onClose={() => setSelectedEvidence(null)}
      />
    </section>
  );
}
