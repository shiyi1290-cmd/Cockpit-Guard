import { useEffect, useState } from "react";
import { AlertTriangle, FileText, Play, RefreshCw, RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  formatCandyTuple,
  formatQualityCountdown,
  isExactCandyAnswer,
  isInconclusiveProbe,
  normalizeQualityGuardTimestampMs,
  resolveQualityGuardWarningKey,
} from "../../services/codexQualityGuardService";
import type {
  CodexQualityGuardAccountRecord,
  CodexQualityGuardAccountStatus,
} from "../../types/codexQualityGuard";

function statusLabelKey(status: CodexQualityGuardAccountStatus):
  | "codex.qualityGuard.status.healthy"
  | "codex.qualityGuard.status.suspected"
  | "codex.qualityGuard.status.observing"
  | "codex.qualityGuard.status.quarantined"
  | "codex.qualityGuard.status.untested" {
  switch (status) {
    case "healthy":
      return "codex.qualityGuard.status.healthy";
    case "suspected":
      return "codex.qualityGuard.status.suspected";
    case "observing":
      return "codex.qualityGuard.status.observing";
    case "quarantined":
      return "codex.qualityGuard.status.quarantined";
    default:
      return "codex.qualityGuard.status.untested";
  }
}

export interface CodexMemberQualityBadgeProps {
  accountId: string;
  record: CodexQualityGuardAccountRecord | null;
  status: CodexQualityGuardAccountStatus;
  isQualityQuarantined: boolean;
  isRunningProbe: boolean;
  isQueuedProbe: boolean;
  disabled?: boolean;
  probeDisabled?: boolean;
  scheduleActive: boolean;
  onProbe: (accountId: string) => void | Promise<void>;
  onRestore: (accountId: string) => void | Promise<void>;
  onInspectHistory?: (accountId: string) => void | Promise<void>;
}

export function CodexMemberQualityBadge({
  accountId,
  record,
  status,
  isQualityQuarantined,
  isRunningProbe,
  isQueuedProbe,
  disabled = false,
  probeDisabled = false,
  scheduleActive,
  onProbe,
  onRestore,
  onInspectHistory,
}: CodexMemberQualityBadgeProps) {
  const { t } = useTranslation();
  const [nowMs, setNowMs] = useState(() => Date.now());

  const nextProbeMs = normalizeQualityGuardTimestampMs(record?.nextProbeAt);
  const observeUntilMs = normalizeQualityGuardTimestampMs(
    record?.observationUntil,
  );
  const activeTimerMs =
    scheduleActive && (status === "quarantined" || status === "suspected")
      ? nextProbeMs
      : status === "observing"
        ? observeUntilMs
        : null;

  useEffect(() => {
    setNowMs(Date.now());
    if (!activeTimerMs || activeTimerMs <= Date.now()) return undefined;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= activeTimerMs) window.clearInterval(timer);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [activeTimerMs]);

  const countdown =
    activeTimerMs != null && activeTimerMs > nowMs ? formatQualityCountdown(activeTimerMs, nowMs) : "";
  const undetermined = isInconclusiveProbe(record);
  const primaryStatus = undetermined && !isQualityQuarantined ? "untested" : status;
  const candyTuple = undetermined ? "" : formatCandyTuple(record?.lastParsedAnswer);
  const candyPassed = isExactCandyAnswer(record?.lastParsedAnswer);
  const warningText = record?.lastGuardWarning?.trim();
  const warningKey = resolveQualityGuardWarningKey(warningText);
  const pendingSyncKey =
    record?.pendingGatewaySync === "quarantine"
      ? "codex.qualityGuard.pendingSync.quarantine"
      : record?.pendingGatewaySync === "restore"
        ? "codex.qualityGuard.pendingSync.restore"
        : null;
  const canRestore =
    status === "quarantined" || isQualityQuarantined || status === "suspected";

  return (
    <div className="codex-member-quality-guard">
      <div className="codex-member-quality-guard-info">
        <button type="button" className={`codex-member-quality-badge is-${primaryStatus}`}
          title={t("codex.qualityGuard.historyAction")}
          disabled={!onInspectHistory || !record?.lastProbeAt}
          onClick={() => void onInspectHistory?.(accountId)}>
          {(!undetermined || isQualityQuarantined) && <span>{t(statusLabelKey(status))}</span>}
          {undetermined && <span>{t("codex.qualityGuard.undetermined")}</span>}
          {(status === "quarantined" || status === "suspected") && countdown && (
            <span>
              · {t("codex.qualityGuard.nextProbeIn", { countdown })}
            </span>
          )}
          {status === "observing" && countdown && (
            <span>
              · {t("codex.qualityGuard.observeUntilIn", { countdown })}
            </span>
          )}
        </button>

        {candyTuple && (
          <span
            className={`codex-member-quality-tuple${candyPassed ? "" : " is-fail"}`}
          >
            {candyTuple}
          </span>
        )}

        {isRunningProbe && (
          <span className="codex-quality-guard-running">
            <RefreshCw size={11} className="loading-spinner" />
            <span>{t("codex.qualityGuard.probing")}</span>
          </span>
        )}

        {!isRunningProbe && isQueuedProbe && (
          <span className="codex-api-service-pill muted">
            {t("codex.qualityGuard.queued")}
          </span>
        )}

        {pendingSyncKey && (
          <span className="codex-api-service-pill codex-quality-guard-pill-warning">
            {t(pendingSyncKey)}
          </span>
        )}

        {warningText && (
          <span className="codex-member-quality-warning">
            <AlertTriangle size={11} />
            <span>{warningKey ? t(warningKey) : warningText}</span>
          </span>
        )}
      </div>

      <div className="codex-member-quality-actions">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void onProbe(accountId)}
          disabled={disabled || probeDisabled || isRunningProbe || isQueuedProbe}
        >
          <Play size={12} />
          {isRunningProbe
            ? t("codex.qualityGuard.probing")
            : t("codex.qualityGuard.probeNowAction")}
        </button>

        {canRestore && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void onRestore(accountId)}
            disabled={disabled || isRunningProbe}
          >
            <RotateCcw size={12} />
            {t("codex.qualityGuard.restoreAction")}
          </button>
        )}

        {onInspectHistory && record?.lastProbeAt && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void onInspectHistory(accountId)}
            title={t("codex.qualityGuard.historyAction")}
            aria-label={t("codex.qualityGuard.historyAction")}
          >
            <FileText size={12} />
          </button>
        )}
      </div>
    </div>
  );
}
