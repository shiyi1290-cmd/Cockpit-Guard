import { invoke } from "@tauri-apps/api/core";
import {
  isCodexAgentIdentityAccount,
  isCodexApiKeyAccount,
  isCodexChatgptPlanAccount,
  isCodexPendingOAuthAccount,
  isCodexWebSessionAccount,
  type CodexAccount,
} from "../types/codex";
import type {
  CodexLocalAccessCollection,
  CodexServiceMemberAccess,
} from "../types/codexLocalAccess";
import type {
  CodexCandyParsedAnswer,
  CodexQualityGuardAccountRecord,
  CodexQualityGuardAccountStatus,
  CodexQualityGuardConfig,
  CodexQualityGuardProbeRecord,
  CodexQualityGuardState,
} from "../types/codexQualityGuard";
import { isCodexApiServiceAcpMember } from "../utils/codexApiServiceAccountView";
import { getCodexServiceEndpoint } from "../utils/chatgptPlanOverview";

export const CODEX_QUALITY_GUARD_UPDATED_EVENT = "codex-quality-guard-updated";

export const QUALITY_GUARD_PRESET_MODELS = [
  "gpt-5.4",
  "gpt-6.3-astra",
] as const;

export const QUALITY_GUARD_REASONING_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
] as const;

export const DEFAULT_QUALITY_GUARD_CONFIG: CodexQualityGuardConfig = {
  enabled: false,
  mode: "monitor_only",
  probeModel: "gpt-5.4",
  reasoningEffort: "high",
  patrolIntervalMinutes: 360,
  idleTimeoutMinutes: 30,
  probeConcurrency: 2,
  recoveryIntervalsMinutes: [30, 60, 120, 240],
  suspectedRetestMinutes: 5,
  observationMinutes: 120,
  quotaFloorMarginPercent: 5,
};

/** Edits are applied together. Saving must never toggle an existing plan. */
export function readQualityGuardSettings(
  current: CodexQualityGuardConfig,
  data: FormData,
): CodexQualityGuardConfig | null {
  const model = String(data.get("probeModel") ?? "").trim();
  const hours = Number(data.get("hours"));
  const idle = Number(data.get("idleTimeoutMinutes"));
  const confirm = Number(data.get("suspectedRetestMinutes"));
  const concurrency = Number(data.get("probeConcurrency"));
  const intervals = data.getAll("recoveryMinutes").map(Number);
  const mode = data.get("mode");
  const effort = String(data.get("reasoningEffort"));
  const inRange = (n: number, max: number) => Number.isInteger(n) && n >= 1 && n <= max;
  if (
    !model || !inRange(hours, 168) || !inRange(idle, 1440) || !inRange(confirm, 1440) ||
    (concurrency !== 1 && concurrency !== 2) ||
    (mode !== "monitor_only" && mode !== "auto_quarantine") ||
    !QUALITY_GUARD_REASONING_EFFORTS.some((item) => item === effort) ||
    intervals.length !== 4 ||
    intervals.some((n, i) => !inRange(n, 10080) || (i > 0 && n < intervals[i - 1]))
  ) return null;
  return {
    ...current,
    mode,
    probeModel: model,
    reasoningEffort: effort,
    patrolIntervalMinutes: hours * 60,
    idleTimeoutMinutes: idle,
    probeConcurrency: concurrency,
    suspectedRetestMinutes: confirm,
    recoveryIntervalsMinutes: intervals,
  };
}

export function isGuardRoundBusy(state?: CodexQualityGuardState | null): boolean {
  return Boolean(state?.runningProbeAccountId || state?.runningProbeAccountIds?.length ||
    state?.queuedProbeAccountIds?.length);
}

export function isInconclusiveProbe(record?: CodexQualityGuardAccountRecord | null): boolean {
  const verdict = record?.lastVerdict;
  return verdict === "format_warn" || verdict === "inconclusive" || verdict === "transport_error";
}

/** No scheduled timestamp while waiting for traffic or paused. */
export function visibleNextPatrol(state?: CodexQualityGuardState | null): number | null {
  if (state?.activityStatus !== "active" || !state.config.enabled || !state.nextPatrolAt) return null;
  return Math.max(state.nextPatrolAt, state.rateLimitedUntil ?? 0);
}

export async function getQualityGuardState(): Promise<CodexQualityGuardState> {
  return await invoke("codex_quality_guard_get_state");
}

export async function updateQualityGuardConfig(
  config: CodexQualityGuardConfig,
  clearQuarantinedOnDisable?: boolean | null,
): Promise<CodexQualityGuardState> {
  return await invoke("codex_quality_guard_update_config", {
    config,
    clearQuarantinedOnDisable: clearQuarantinedOnDisable ?? null,
  });
}

export async function probeQualityGuardAccount(
  accountId: string,
): Promise<CodexQualityGuardState> {
  return await invoke("codex_quality_guard_probe_account", { accountId });
}

export async function probeQualityGuardPool(
  quarantinedOnly: boolean,
): Promise<CodexQualityGuardState> {
  return await invoke("codex_quality_guard_probe_pool", { quarantinedOnly });
}

export async function restoreQualityGuardAccount(
  accountId: string,
): Promise<CodexQualityGuardState> {
  return await invoke("codex_quality_guard_restore_account", { accountId });
}

export async function getQualityGuardAccountHistory(
  accountId: string,
  limit?: number,
): Promise<CodexQualityGuardProbeRecord[]> {
  return await invoke("codex_quality_guard_get_account_history", {
    accountId,
    limit: limit ?? null,
  });
}

/** Normalize epoch seconds or milliseconds into epoch milliseconds. */
export function normalizeQualityGuardTimestampMs(
  value: number | null | undefined,
): number | null {
  if (value == null || !Number.isFinite(value) || value <= 0) return null;
  return value < 1_000_000_000_000 ? value * 1000 : value;
}

/** Format remaining time until a future timestamp into compact duration labels. */
export function formatQualityCountdown(
  targetAt: number | null | undefined,
  nowMs = Date.now(),
): string {
  const targetMs = normalizeQualityGuardTimestampMs(targetAt);
  if (targetMs === null) return "";
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "0m";
  if (diffMs < 60_000) return "<1m";
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

/** Format parsed candy answer tuple as `21 (12★+9●)`. */
export function formatCandyTuple(
  answer: CodexCandyParsedAnswer | null | undefined,
): string {
  if (!answer) return "";
  return `${answer.minTotal} (${answer.stars}★+${answer.rounds}●)`;
}

export function isExactCandyAnswer(
  answer: CodexCandyParsedAnswer | null | undefined,
): boolean {
  return Boolean(
    answer &&
      answer.minTotal === 21 &&
      answer.stars === 12 &&
      answer.rounds === 9,
  );
}

/** Count distinct accounts currently in Quality Guard quarantine. */
export function countQuarantinedAccounts(
  qualityState: CodexQualityGuardState | null | undefined,
  collection?: Pick<
    CodexLocalAccessCollection,
    "qualityQuarantinedAccountIds"
  > | null,
): number {
  const quarantinedIds = new Set<string>();
  for (const accountId of collection?.qualityQuarantinedAccountIds ?? []) {
    const trimmed = accountId.trim();
    if (trimmed) quarantinedIds.add(trimmed);
  }
  for (const record of Object.values(qualityState?.accounts ?? {})) {
    if (record.status === "quarantined") {
      const id = record.accountId.trim();
      if (id) quarantinedIds.add(id);
    }
  }
  return quarantinedIds.size;
}

/** Turning Quality Guard OFF requires confirmation when accounts are quarantined. */
export function shouldPromptDisableConfirmation(
  nextEnabled: boolean,
  qualityState: CodexQualityGuardState | null | undefined,
  collection?: Pick<
    CodexLocalAccessCollection,
    "qualityQuarantinedAccountIds"
  > | null,
): boolean {
  return !nextEnabled && countQuarantinedAccounts(qualityState, collection) > 0;
}

export interface QualityGuardAccountSummary {
  healthy: number;
  suspected: number;
  observing: number;
  quarantined: number;
  untested: number;
  inconclusive: number;
  total: number;
}

export function summarizeQualityGuardAccounts(
  qualityState: CodexQualityGuardState | null | undefined,
  collection?: Pick<
    CodexLocalAccessCollection,
    "qualityQuarantinedAccountIds"
  > | null,
): QualityGuardAccountSummary {
  const summary: QualityGuardAccountSummary = {
    healthy: 0,
    suspected: 0,
    observing: 0,
    quarantined: 0,
    untested: 0,
    inconclusive: 0,
    total: 0,
  };
  const records = Object.values(qualityState?.accounts ?? {});
  const quarantinedFromCollection = new Set(
    (collection?.qualityQuarantinedAccountIds ?? [])
      .map((id) => id.trim())
      .filter(Boolean),
  );

  for (const record of records) {
    summary.total += 1;
    const isQuarantined =
      record.status === "quarantined" ||
      quarantinedFromCollection.has(record.accountId);
    if (isQuarantined) {
      summary.quarantined += 1;
      quarantinedFromCollection.delete(record.accountId);
    } else if (isInconclusiveProbe(record)) {
      summary.inconclusive += 1;
    } else if (record.status === "healthy") {
      summary.healthy += 1;
    } else if (record.status === "suspected") {
      summary.suspected += 1;
    } else if (record.status === "observing") {
      summary.observing += 1;
    } else {
      summary.untested += 1;
    }
  }

  for (const extraId of quarantinedFromCollection) {
    if (extraId) {
      summary.quarantined += 1;
      summary.total += 1;
    }
  }

  return summary;
}

/** OAuth and ChatGPT-Plan official-binding members are eligible for Candy Quality Guard. */
export function isQualityGuardEligibleAccount(
  account: CodexAccount,
  collection?: Pick<CodexLocalAccessCollection, "officialAccountBindings"> | null,
): boolean {
  const endpoint = getCodexServiceEndpoint(account);
  if (
    isCodexApiServiceAcpMember(endpoint.id) ||
    Boolean(endpoint.upstream_grok_account_id) ||
    isCodexAgentIdentityAccount(endpoint) ||
    isCodexWebSessionAccount(endpoint) ||
    isCodexPendingOAuthAccount(endpoint)
  ) {
    return false;
  }
  if (
    isCodexChatgptPlanAccount(endpoint) ||
    Boolean(collection?.officialAccountBindings?.[account.id])
  ) {
    return true;
  }
  return !isCodexApiKeyAccount(endpoint) && endpoint.api_provider_mode !== "custom" && !endpoint.requires_reauth;
}

export function qualityGuardCommandErrorKey(error: unknown): string {
  switch (String(error).replace(/^Error:\s*/, "")) {
    case "QUALITY_GUARD_BUSY": return "codex.qualityGuard.busyHint";
    case "QUALITY_GUARD_RATE_LIMITED": return "codex.qualityGuard.coolingHint";
    case "QUALITY_GUARD_MEMBER_UNAVAILABLE": return "codex.qualityGuard.unavailableHint";
    case "QUALITY_GUARD_NOT_A_MEMBER": return "codex.qualityGuard.removedHint";
    default: return "codex.qualityGuard.operationFailed";
  }
}

export interface ResolvedMemberQualityStatus {
  targetAccountId: string;
  status: CodexQualityGuardAccountStatus;
  record: CodexQualityGuardAccountRecord | null;
  isQualityQuarantined: boolean;
  isManualPaused: boolean;
  isRunningProbe: boolean;
  isQueuedProbe: boolean;
}

export function resolveMemberQualityStatus(params: {
  accountId: string;
  qualityState: CodexQualityGuardState | null | undefined;
  collection?: Pick<
    CodexLocalAccessCollection,
    "pausedAccountIds" | "qualityQuarantinedAccountIds"
  > | null;
  serviceMembers?: readonly CodexServiceMemberAccess[] | null;
  probingAccountIds?: ReadonlySet<string> | null;
}): ResolvedMemberQualityStatus {
  const {
    accountId,
    qualityState,
    collection,
    serviceMembers,
    probingAccountIds,
  } = params;
  const accountsMap = qualityState?.accounts ?? {};
  const serviceMember =
    serviceMembers?.find((member) => member.accountId === accountId) ??
    serviceMembers?.find((member) => member.sourceAccountId === accountId) ?? null;

  const record =
    accountsMap[accountId] ??
    Object.values(accountsMap).find((item) => item.accountId === accountId) ??
    (serviceMember
      ? accountsMap[serviceMember.accountId] ??
        Object.values(accountsMap).find(
          (item) => item.accountId === serviceMember.accountId,
        )
      : undefined) ??
    null;

  const targetAccountId =
    record?.accountId ?? serviceMember?.accountId ?? accountId;
  const quarantinedSet = new Set(collection?.qualityQuarantinedAccountIds ?? []);
  const pausedSet = new Set(collection?.pausedAccountIds ?? []);

  const isQualityQuarantined = Boolean(
    quarantinedSet.has(accountId) ||
      quarantinedSet.has(targetAccountId) ||
      serviceMember?.qualityQuarantined ||
      record?.status === "quarantined",
  );
  const isManualPaused = Boolean(
    serviceMember?.manualPaused ??
      (pausedSet.has(accountId) || pausedSet.has(targetAccountId)),
  );
  const status: CodexQualityGuardAccountStatus = isQualityQuarantined
    ? "quarantined"
    : record?.status ?? "untested";
  const isRunningProbe = Boolean(
    qualityState?.runningProbeAccountIds?.includes(accountId) ||
      qualityState?.runningProbeAccountIds?.includes(targetAccountId) ||
      qualityState?.runningProbeAccountId === accountId ||
      qualityState?.runningProbeAccountId === targetAccountId ||
      probingAccountIds?.has(accountId) ||
      probingAccountIds?.has(targetAccountId),
  );
  const isQueuedProbe = Boolean(
    qualityState?.queuedProbeAccountIds?.includes(accountId) ||
      qualityState?.queuedProbeAccountIds?.includes(targetAccountId),
  );

  return {
    targetAccountId,
    status,
    record,
    isQualityQuarantined,
    isManualPaused,
    isRunningProbe,
    isQueuedProbe,
  };
}

export function buildQualityGuardProbeModelOptions(
  modelIds: readonly string[],
  currentModel?: string | null,
): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  const push = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    merged.push(trimmed);
  };
  for (const preset of QUALITY_GUARD_PRESET_MODELS) push(preset);
  for (const modelId of modelIds) push(modelId);
  push(currentModel);
  return merged;
}

const GUARD_WARNING_KEYS: Record<string, string> = {
  last_available_account_protected:
    "codex.qualityGuard.warnings.lastAvailablePreserved",
  last_available_account: "codex.qualityGuard.warnings.lastAvailablePreserved",
  last_available_preserved: "codex.qualityGuard.warnings.lastAvailablePreserved",
  last_account_preserved: "codex.qualityGuard.warnings.lastAvailablePreserved",
  last_usable_account_preserved:
    "codex.qualityGuard.warnings.lastAvailablePreserved",
  keep_last_available: "codex.qualityGuard.warnings.lastAvailablePreserved",
  batch_failure_circuit_breaker:
    "codex.qualityGuard.warnings.circuitBreakerTriggered",
  circuit_breaker: "codex.qualityGuard.warnings.circuitBreakerTriggered",
  circuit_breaker_triggered:
    "codex.qualityGuard.warnings.circuitBreakerTriggered",
  batch_circuit_breaker: "codex.qualityGuard.warnings.circuitBreakerTriggered",
  batch_quarantine_paused: "codex.qualityGuard.warnings.circuitBreakerTriggered",
  monitor_only_degraded: "codex.qualityGuard.warnings.monitorOnlyDegraded",
  gateway_sync_pending: "codex.qualityGuard.warnings.gatewaySyncFailed",
  gateway_sync_failed: "codex.qualityGuard.warnings.gatewaySyncFailed",
};

export function resolveQualityGuardWarningKey(
  warning: string | null | undefined,
): string | null {
  const normalized = warning?.trim().toLowerCase();
  if (!normalized) return null;
  return GUARD_WARNING_KEYS[normalized] ?? null;
}

export type QualityGuardConfigUpdateOutcome =
  | "updated"
  | "confirm_required"
  | "failed";

export function consumeForceDisableConfirmNonce(
  nonce: number | undefined,
  lastConsumedNonce: number,
): { shouldOpen: boolean; nextLastConsumedNonce: number } {
  const normalized = typeof nonce === "number" && nonce > 0 ? nonce : 0;
  if (normalized === 0) {
    return { shouldOpen: false, nextLastConsumedNonce: 0 };
  }
  if (normalized === lastConsumedNonce) {
    return { shouldOpen: false, nextLastConsumedNonce: lastConsumedNonce };
  }
  return { shouldOpen: true, nextLastConsumedNonce: normalized };
}

export function resolvePendingDisableConfigForSubmit(
  currentEnabled: boolean,
  nextConfig: CodexQualityGuardConfig,
): CodexQualityGuardConfig | null {
  return currentEnabled && !nextConfig.enabled ? nextConfig : null;
}

export function resolvePendingDisableConfigAfterSubmit(
  currentPending: CodexQualityGuardConfig | null,
  outcome: QualityGuardConfigUpdateOutcome | void,
): CodexQualityGuardConfig | null {
  return outcome === "confirm_required" ? currentPending : null;
}
