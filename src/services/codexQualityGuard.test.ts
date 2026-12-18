import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  buildQualityGuardProbeModelOptions,
  consumeForceDisableConfirmNonce,
  countQuarantinedAccounts,
  DEFAULT_QUALITY_GUARD_CONFIG,
  formatCandyTuple,
  formatQualityCountdown,
  isGuardRoundBusy,
  readQualityGuardSettings,
  visibleNextPatrol,
  getQualityGuardAccountHistory,
  getQualityGuardState,
  isExactCandyAnswer,
  isQualityGuardEligibleAccount,
  probeQualityGuardAccount,
  probeQualityGuardPool,
  resolveMemberQualityStatus,
  resolvePendingDisableConfigAfterSubmit,
  resolvePendingDisableConfigForSubmit,
  resolveQualityGuardWarningKey,
  restoreQualityGuardAccount,
  shouldPromptDisableConfirmation,
  summarizeQualityGuardAccounts,
  updateQualityGuardConfig,
} from "./codexQualityGuardService";
import { filterCodexLocalAccessAccountIds } from "../utils/codexLocalAccessAccounts";
import type { CodexAccount } from "../types/codex";
import { summarizeAccountPoolHealth } from "../components/codex/codexLocalAccessModalModel";
import type {
  CodexQualityGuardAccountRecord,
  CodexQualityGuardProbeRecord,
  CodexQualityGuardState,
} from "../types/codexQualityGuard";

function createAccount(overrides: Partial<CodexAccount> = {}): CodexAccount {
  return {
    id: "acc-1",
    email: "user@example.com",
    tokens: { access_token: "oauth-token", id_token: "id-token", refresh_token: "refresh-token" },
    created_at: 1700000000,
    last_used: 1700000000,
    ...overrides,
  };
}

function createRecord(
  overrides: Partial<CodexQualityGuardAccountRecord> = {},
): CodexQualityGuardAccountRecord {
  return {
    accountId: "acc-1",
    sourceAccountId: "acc-1",
    authMode: "codex",
    bindingFingerprint: "fp-1",
    status: "healthy",
    quarantineGeneration: 0,
    consecutiveFailures: 0,
    backoffStep: 0,
    quarantinedAt: null,
    nextProbeAt: null,
    observationUntil: null,
    lastPatrolAt: null,
    lastProbeAt: 1700000000000,
    lastVerdict: "passed",
    lastParsedAnswer: { minTotal: 21, stars: 12, rounds: 9 },
    lastErrorCode: null,
    lastErrorMessage: null,
    lastLatencyMs: 1250,
    pendingGatewaySync: null,
    lastGuardWarning: null,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

function createQualityState(
  overrides: Partial<CodexQualityGuardState> = {},
): CodexQualityGuardState {
  return {
    config: { ...DEFAULT_QUALITY_GUARD_CONFIG },
    activityStatus: "disabled",
    lastActivityAt: null,
    nextPatrolAt: null,
    rateLimitedUntil: null,
    runningProbeAccountIds: [],
    runningProbeAccountId: null,
    queuedProbeAccountIds: [],
    dailyProbesUsed: 0,
    circuitBreakerUntil: null,
    accounts: {},
    recentHistory: [],
    ...overrides,
  };
}

function setupIpcMock(
  t: TestContext,
  handler: (cmd: string, payload: Record<string, unknown>) => unknown,
) {
  const browser = Object.assign(new EventTarget(), { crypto: globalThis.crypto });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: browser,
  });
  const calls: Array<{ cmd: string; payload: Record<string, unknown> }> = [];
  mockIPC((cmd, payload) => {
    const normalizedPayload = (payload ?? {}) as Record<string, unknown>;
    calls.push({ cmd, payload: normalizedPayload });
    return handler(cmd, normalizedPayload);
  });
  t.after(() => {
    clearMocks();
    Reflect.deleteProperty(globalThis, "window");
  });
  return calls;
}

test("quality guard IPC wrappers invoke exact command names and argument shapes", async (t) => {
  const mockState = createQualityState({
    config: { ...DEFAULT_QUALITY_GUARD_CONFIG, enabled: true },
    dailyProbesUsed: 3,
  });
  const historyRecord: CodexQualityGuardProbeRecord = {
    id: 42,
    accountId: "acc-1",
    authMode: "codex",
    triggerReason: "manual",
    model: "gpt-5.4",
    reasoningEffort: "high",
    verdict: "passed",
    parsedAnswer: { minTotal: 21, stars: 12, rounds: 9 },
    replyExcerpt: "21",
    errorCode: null,
    errorMessage: null,
    latencyMs: 900,
    hourlyUsedPercent: 12,
    weeklyUsedPercent: 30,
    createdAt: 1700000000000,
  };

  const calls = setupIpcMock(t, (cmd) => {
    if (cmd === "codex_quality_guard_get_account_history") {
      return [historyRecord];
    }
    return mockState;
  });

  assert.deepEqual(await getQualityGuardState(), mockState);
  assert.deepEqual(
    await updateQualityGuardConfig(mockState.config, true),
    mockState,
  );
  assert.deepEqual(await updateQualityGuardConfig(mockState.config), mockState);
  assert.deepEqual(await probeQualityGuardAccount("acc-1"), mockState);
  assert.deepEqual(await probeQualityGuardPool(true), mockState);
  assert.deepEqual(await restoreQualityGuardAccount("acc-1"), mockState);
  assert.deepEqual(await getQualityGuardAccountHistory("acc-1", 10), [
    historyRecord,
  ]);
  assert.deepEqual(await getQualityGuardAccountHistory("acc-1"), [
    historyRecord,
  ]);

  assert.deepEqual(calls, [
    { cmd: "codex_quality_guard_get_state", payload: {} },
    {
      cmd: "codex_quality_guard_update_config",
      payload: { config: mockState.config, clearQuarantinedOnDisable: true },
    },
    {
      cmd: "codex_quality_guard_update_config",
      payload: { config: mockState.config, clearQuarantinedOnDisable: null },
    },
    {
      cmd: "codex_quality_guard_probe_account",
      payload: { accountId: "acc-1" },
    },
    {
      cmd: "codex_quality_guard_probe_pool",
      payload: { quarantinedOnly: true },
    },
    {
      cmd: "codex_quality_guard_restore_account",
      payload: { accountId: "acc-1" },
    },
    {
      cmd: "codex_quality_guard_get_account_history",
      payload: { accountId: "acc-1", limit: 10 },
    },
    {
      cmd: "codex_quality_guard_get_account_history",
      payload: { accountId: "acc-1", limit: null },
    },
  ]);
});

test("formatCandyTuple and isExactCandyAnswer handle valid, wrong, and missing answers", () => {
  assert.equal(formatCandyTuple(null), "");
  assert.equal(
    formatCandyTuple({ minTotal: 21, stars: 12, rounds: 9 }),
    "21 (12★+9●)",
  );
  assert.equal(
    formatCandyTuple({ minTotal: 23, stars: 5, rounds: 18 }),
    "23 (5★+18●)",
  );
  assert.equal(isExactCandyAnswer({ minTotal: 21, stars: 12, rounds: 9 }), true);
  assert.equal(isExactCandyAnswer({ minTotal: 23, stars: 5, rounds: 18 }), false);
  assert.equal(isExactCandyAnswer(null), false);
});

test("formatQualityCountdown formats ms and second timestamps cleanly", () => {
  const now = 1_760_000_000_000;
  assert.equal(formatQualityCountdown(null, now), "");
  assert.equal(formatQualityCountdown(0, now), "");
  assert.equal(formatQualityCountdown(now + 20_000, now), "<1m");
  assert.equal(formatQualityCountdown(now, now), "0m");
  assert.equal(formatQualityCountdown(now - 5_000, now), "0m");
  assert.equal(formatQualityCountdown(now + 5 * 60_000, now), "5m");
  assert.equal(formatQualityCountdown(now + 90 * 60_000, now), "1h 30m");
  assert.equal(formatQualityCountdown(now + 120 * 60_000, now), "2h");
  assert.equal(formatQualityCountdown(now + 26 * 60 * 60_000, now), "1d 2h");
  // Supports Unix seconds as well as milliseconds
  assert.equal(
    formatQualityCountdown(Math.floor(now / 1000) + 1800, now),
    "30m",
  );
});

test("countQuarantinedAccounts and disable-confirmation logic deduplicate sources", () => {
  const state = createQualityState({
    accounts: {
      "acc-1": createRecord({ accountId: "acc-1", status: "quarantined" }),
      "acc-2": createRecord({ accountId: "acc-2", status: "healthy" }),
      "acc-3": createRecord({ accountId: "acc-3", status: "suspected" }),
    },
  });

  // Deduplicates acc-1 across collection and quality state, while adding acc-4 from collection
  assert.equal(
    countQuarantinedAccounts(state, {
      qualityQuarantinedAccountIds: ["acc-1", "acc-4"],
    }),
    2,
  );
  assert.equal(
    shouldPromptDisableConfirmation(false, state, {
      qualityQuarantinedAccountIds: ["acc-1"],
    }),
    true,
  );
  assert.equal(
    shouldPromptDisableConfirmation(true, state, {
      qualityQuarantinedAccountIds: ["acc-1"],
    }),
    false,
  );

  const cleanState = createQualityState({
    accounts: {
      "acc-2": createRecord({ accountId: "acc-2", status: "healthy" }),
    },
  });
  assert.equal(
    shouldPromptDisableConfirmation(false, cleanState, {
      qualityQuarantinedAccountIds: [],
    }),
    false,
  );
});

test("summarizeQualityGuardAccounts aggregates status buckets accurately", () => {
  const state = createQualityState({
    accounts: {
      a: createRecord({ accountId: "a", status: "healthy" }),
      b: createRecord({ accountId: "b", status: "suspected" }),
      c: createRecord({ accountId: "c", status: "observing" }),
      d: createRecord({ accountId: "d", status: "quarantined" }),
      e: createRecord({ accountId: "e", status: "untested" }),
    },
  });

  assert.deepEqual(
    summarizeQualityGuardAccounts(state, {
      qualityQuarantinedAccountIds: ["d", "f"],
    }),
    {
      healthy: 1,
      suspected: 1,
      observing: 1,
      quarantined: 2,
      untested: 1,
      inconclusive: 0,
      total: 6,
    },
  );
});

test("isQualityGuardEligibleAccount accepts OAuth and ChatGPT-Plan accounts while rejecting API keys, agent identities, pending, and web sessions", () => {
  assert.equal(isQualityGuardEligibleAccount(createAccount()), true);
  assert.equal(isQualityGuardEligibleAccount(createAccount({ id: "workbuddy-oauth:a" })), false);
  assert.equal(isQualityGuardEligibleAccount(createAccount({ id: "antigravity-oauth:b" })), false);
  assert.equal(isQualityGuardEligibleAccount(createAccount({ api_provider_mode: "custom" })), false);
  assert.equal(isQualityGuardEligibleAccount(createAccount({ requires_reauth: true })), false);
  assert.equal(
    isQualityGuardEligibleAccount(
      createAccount({
        id: "chatgpt_plan_grant1",
        auth_mode: "apikey",
        api_provider_id: "cockpit_chatgpt_plan",
      }),
    ),
    true,
  );
  assert.equal(
    isQualityGuardEligibleAccount(
      createAccount({ id: "acc-bound" }),
      { officialAccountBindings: { "acc-bound": "grant-1" } },
    ),
    true,
  );
  assert.equal(
    isQualityGuardEligibleAccount(
      createAccount({
        id: "api-1",
        auth_mode: "apikey",
        api_provider_id: "openai",
      }),
    ),
    false,
  );
  assert.equal(
    isQualityGuardEligibleAccount(
      createAccount({
        id: "agent-1",
        agent_identity: {
          agent_runtime_id: "rt-1",
          agent_private_key: "pk",
          account_id: "acc",
          chatgpt_user_id: "usr",
        },
      }),
    ),
    false,
  );
  assert.equal(
    isQualityGuardEligibleAccount(
      createAccount({
        id: "web-1",
        token_source_mode: "chatgpt_web_session",
      }),
    ),
    false,
  );
  assert.equal(
    isQualityGuardEligibleAccount(
      createAccount({
        id: "pending-1",
        authorization_status: "pending",
      }),
    ),
    false,
  );
});

test("resolveMemberQualityStatus separates manual pause from quality quarantine and resolves official serviceMembers", () => {
  const state = createQualityState({
    runningProbeAccountId: "chatgpt_plan_g1",
    queuedProbeAccountIds: ["acc-2"],
    accounts: {
      "chatgpt_plan_g1": createRecord({
        accountId: "chatgpt_plan_g1",
        sourceAccountId: "src-1",
        authMode: "official",
        status: "observing",
      }),
    },
  });

  const officialResolved = resolveMemberQualityStatus({
    accountId: "chatgpt_plan_g1",
    qualityState: state,
    collection: {
      pausedAccountIds: ["acc-manual"],
      qualityQuarantinedAccountIds: ["acc-q"],
    },
    serviceMembers: [
      {
        sourceAccountId: "src-1",
        accountId: "chatgpt_plan_g1",
        mode: "official",
        paused: false,
        manualPaused: false,
        qualityQuarantined: false,
      },
    ],
  });
  assert.equal(officialResolved.status, "observing");
  assert.equal(officialResolved.isQualityQuarantined, false);
  assert.equal(officialResolved.isManualPaused, false);
  assert.equal(officialResolved.isRunningProbe, true);

  const manualOnly = resolveMemberQualityStatus({
    accountId: "acc-manual",
    qualityState: state,
    collection: {
      pausedAccountIds: ["acc-manual"],
      qualityQuarantinedAccountIds: [],
    },
  });
  assert.equal(manualOnly.status, "untested");
  assert.equal(manualOnly.isManualPaused, true);
  assert.equal(manualOnly.isQualityQuarantined, false);

  const quarantinedOnly = resolveMemberQualityStatus({
    accountId: "acc-q",
    qualityState: state,
    collection: {
      pausedAccountIds: [],
      qualityQuarantinedAccountIds: ["acc-q"],
    },
  });
  assert.equal(quarantinedOnly.status, "quarantined");
  assert.equal(quarantinedOnly.isQualityQuarantined, true);
  assert.equal(quarantinedOnly.isManualPaused, false);
});

test("buildQualityGuardProbeModelOptions and resolveQualityGuardWarningKey preserve presets and map warning codes", () => {
  assert.deepEqual(
    buildQualityGuardProbeModelOptions(["gpt-5.4", "gpt-5.3-codex"], "custom-model"),
    ["gpt-5.4", "gpt-6.3-astra", "gpt-5.3-codex", "custom-model"],
  );
  assert.equal(
    resolveQualityGuardWarningKey("last_available_account_protected"),
    "codex.qualityGuard.warnings.lastAvailablePreserved",
  );
  assert.equal(
    resolveQualityGuardWarningKey("batch_failure_circuit_breaker"),
    "codex.qualityGuard.warnings.circuitBreakerTriggered",
  );
  assert.equal(
    resolveQualityGuardWarningKey("monitor_only_degraded"),
    "codex.qualityGuard.warnings.monitorOnlyDegraded",
  );
  assert.equal(
    resolveQualityGuardWarningKey("last_available_account"),
    "codex.qualityGuard.warnings.lastAvailablePreserved",
  );
  assert.equal(
    resolveQualityGuardWarningKey("circuit_breaker_triggered"),
    "codex.qualityGuard.warnings.circuitBreakerTriggered",
  );
  assert.equal(
    resolveQualityGuardWarningKey("gateway_sync_pending"),
    "codex.qualityGuard.warnings.gatewaySyncFailed",
  );
  assert.equal(
    resolveQualityGuardWarningKey("gateway_sync_failed"),
    "codex.qualityGuard.warnings.gatewaySyncFailed",
  );
  assert.equal(resolveQualityGuardWarningKey("unknown custom text"), null);
});

test("saving API members retains manual and quality pauses, but never adds an orphan", () => {
  const selected = ["manual", "auto", "orphan"];
  const accounts = selected.map((id) => createAccount({ id, authorization_status: "pending" }));
  const collection = {
    accountIds: ["manual", "auto"],
    pausedAccountIds: ["manual"],
    qualityQuarantinedAccountIds: ["auto", "orphan"],
  };
  assert.deepEqual(filterCodexLocalAccessAccountIds(selected, accounts, collection), ["manual", "auto"]);
  assert.deepEqual(collection.pausedAccountIds, ["manual"]);
});

test("settings: first start off, monitor only; custom hours, idle, concurrency and ordered retests", () => {
  const initial = DEFAULT_QUALITY_GUARD_CONFIG;
  assert.equal(initial.enabled, false);
  assert.equal(initial.mode, "monitor_only");
  assert.equal(initial.idleTimeoutMinutes, 30);
  assert.deepEqual(initial.recoveryIntervalsMinutes, [30, 60, 120, 240]);
  const form = new FormData();
  const fields = { hours: "2", idleTimeoutMinutes: "40", suspectedRetestMinutes: "3",
    probeModel: " custom ", reasoningEffort: "medium", probeConcurrency: "1", mode: "auto_quarantine" };
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  for (const n of ["15", "30", "45", "60"]) form.append("recoveryMinutes", n);
  const updated = readQualityGuardSettings(initial, form);
  assert.deepEqual(updated, { ...initial, patrolIntervalMinutes: 120, idleTimeoutMinutes: 40,
    probeModel: "custom", reasoningEffort: "medium", probeConcurrency: 1, mode: "auto_quarantine",
    suspectedRetestMinutes: 3, recoveryIntervalsMinutes: [15, 30, 45, 60] });
  for (const [k, value] of [["hours", "0"], ["hours", "169"], ["hours", "1.5"],
    ["idleTimeoutMinutes", ""], ["probeConcurrency", "3"], ["probeModel", "  "]]) {
    const old = String(form.get(k));
    form.set(k, value);
    assert.equal(readQualityGuardSettings(initial, form), null);
    form.set(k, old);
  }
  form.delete("recoveryMinutes");
  for (const n of ["15", "10", "45", "60"]) form.append("recoveryMinutes", n);
  assert.equal(readQualityGuardSettings(initial, form), null);
});

test("only an active enabled schedule shows the next patrol; cooling down delays that time", () => {
  const state = createQualityState({ config: { ...DEFAULT_QUALITY_GUARD_CONFIG, enabled: true }, nextPatrolAt: 100 });
  for (const activityStatus of ["waiting", "disabled", "idle"] as const) {
    assert.equal(visibleNextPatrol({ ...state, activityStatus }), null);
  }
  assert.equal(visibleNextPatrol({ ...state, activityStatus: "active" }), 100);
  assert.equal(visibleNextPatrol({ ...state, activityStatus: "active", rateLimitedUntil: 150 }), 150);
});

test("both concurrent members are busy and a newer error cannot display the previous pass", () => {
  const state = createQualityState({
    runningProbeAccountIds: ["a", "b"],
    accounts: { a: createRecord({ accountId: "a", lastVerdict: "transport_error" }) },
  });
  assert.equal(isGuardRoundBusy(state), true);
  for (const accountId of ["a", "b"]) {
    assert.equal(resolveMemberQualityStatus({ accountId, qualityState: state }).isRunningProbe, true);
  }
  assert.equal(summarizeQualityGuardAccounts(state).healthy, 0);
  assert.equal(summarizeQualityGuardAccounts(state).inconclusive, 1);
  assert.equal(isGuardRoundBusy(createQualityState({ queuedProbeAccountIds: ["q"] })), true);
});

test("summarizeAccountPoolHealth accounts for qualityQuarantinedAccountIds without miscounting as available or abnormal", () => {
  const accounts = [
    createAccount({ id: "acc-ok", email: "ok@example.com" }),
    createAccount({ id: "acc-q", email: "q@example.com" }),
    createAccount({ id: "acc-paused", email: "paused@example.com" }),
    createAccount({ id: "acc-err", email: "err@example.com" }),
  ];

  const summary = summarizeAccountPoolHealth(
    accounts,
    ["acc-ok", "acc-q", "acc-paused", "acc-err"],
    {
      accountHealth: [
        {
          accountId: "acc-err",
          email: "err@example.com",
          available: false,
          consecutiveFailures: 3,
          lastSuccessAt: null,
          lastFailureAt: 1700000000000,
          lastFailureStatus: 401,
          lastFailureCategory: "auth_unavailable",
          lastFailureMessage: "unauthorized",
          imageGenerationStatus: "unknown",
          imageGenerationCheckedAt: null,
          schedulerAvailable: false,
          schedulerReason: "unauthorized",
          schedulerNextRetryAt: null,
          cooldowns: [],
        },
      ],
      accountPoolHealth: [],
      recoverySuppressedAccountIds: [],
      collection: {
        pausedAccountIds: ["acc-paused"],
        qualityQuarantinedAccountIds: ["acc-q"],
      },
    },
  );

  assert.deepEqual(summary, {
    total: 4,
    available: 1,
    abnormal: 1,
    cooldown: 0,
    missing: 0,
    authError: 1,
    quotaLimited: 0,
    unconfirmed: 0,
    qualityQuarantined: 1,
  });
});

test("consumeForceDisableConfirmNonce prevents duplicate modal on tab switch remount and allows subsequent triggers", () => {
  // Initial trigger opens modal and marks nonce=1 consumed
  const first = consumeForceDisableConfirmNonce(1, 0);
  assert.deepEqual(first, { shouldOpen: true, nextLastConsumedNonce: 1 });

  // Re-render on the same mount before parent resets must not re-open
  assert.deepEqual(consumeForceDisableConfirmNonce(1, first.nextLastConsumedNonce), {
    shouldOpen: false,
    nextLastConsumedNonce: 1,
  });

  // After parent consumes & resets nonce to 0, ref resets to 0
  const reset = consumeForceDisableConfirmNonce(0, first.nextLastConsumedNonce);
  assert.deepEqual(reset, { shouldOpen: false, nextLastConsumedNonce: 0 });

  // Remounting after switching tabs (fresh ref=0, parent nonce=0) must NOT re-open modal
  assert.deepEqual(consumeForceDisableConfirmNonce(0, 0), {
    shouldOpen: false,
    nextLastConsumedNonce: 0,
  });

  // A later backend confirmation error increments nonce (1 -> 2, or 0 -> 1) and opens again
  assert.deepEqual(consumeForceDisableConfirmNonce(1, reset.nextLastConsumedNonce), {
    shouldOpen: true,
    nextLastConsumedNonce: 1,
  });
  assert.deepEqual(consumeForceDisableConfirmNonce(2, 1), {
    shouldOpen: true,
    nextLastConsumedNonce: 2,
  });
});

test("pendingDisableConfig helpers only retain pending config when disabling requires confirmation", () => {
  const disabledDraft = {
    ...DEFAULT_QUALITY_GUARD_CONFIG,
    enabled: false,
    probeModel: "gpt-6.3-astra",
  };
  const editedWhileDisabled = {
    ...DEFAULT_QUALITY_GUARD_CONFIG,
    enabled: false,
    probeModel: "gpt-5.4",
  };
  const enabledDraft = {
    ...DEFAULT_QUALITY_GUARD_CONFIG,
    enabled: true,
  };

  // Editing model/effort while already disabled must not store a stale pendingDisableConfig
  assert.equal(resolvePendingDisableConfigForSubmit(false, editedWhileDisabled), null);
  // Re-enabling must not store a pendingDisableConfig
  assert.equal(resolvePendingDisableConfigForSubmit(false, enabledDraft), null);
  assert.equal(resolvePendingDisableConfigForSubmit(true, enabledDraft), null);
  // Toggling enabled true -> false stores the draft until the outcome is known
  assert.deepEqual(
    resolvePendingDisableConfigForSubmit(true, disabledDraft),
    disabledDraft,
  );

  // Only confirm_required preserves pendingDisableConfig; updated/failed/void clear it
  assert.deepEqual(
    resolvePendingDisableConfigAfterSubmit(disabledDraft, "confirm_required"),
    disabledDraft,
  );
  assert.equal(resolvePendingDisableConfigAfterSubmit(disabledDraft, "updated"), null);
  assert.equal(resolvePendingDisableConfigAfterSubmit(disabledDraft, "failed"), null);
  assert.equal(resolvePendingDisableConfigAfterSubmit(disabledDraft, undefined), null);
});
