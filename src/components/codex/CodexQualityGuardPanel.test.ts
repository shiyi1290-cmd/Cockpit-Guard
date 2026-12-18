import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import zh from "../../locales/zh-CN.json";
import { DEFAULT_QUALITY_GUARD_CONFIG } from "../../services/codexQualityGuardService";
import type { CodexQualityGuardState } from "../../types/codexQualityGuard";
import { CodexQualityGuardPanel } from "./CodexQualityGuardPanel";

async function renderGuard(status: CodexQualityGuardState["activityStatus"], extra: Partial<CodexQualityGuardState> = {}) {
  const i18n = createInstance();
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zh } } });
  const qualityState: CodexQualityGuardState = {
    config: { ...DEFAULT_QUALITY_GUARD_CONFIG, enabled: status !== "disabled", patrolIntervalMinutes: 120 },
    activityStatus: status, lastActivityAt: null, nextPatrolAt: 1_700_000_000_000,
    rateLimitedUntil: null, runningProbeAccountId: null, runningProbeAccountIds: [],
    queuedProbeAccountIds: [], dailyProbesUsed: 0, circuitBreakerUntil: null, accounts: {}, recentHistory: [],
    ...extra,
  };
  const view = createElement(CodexQualityGuardPanel, {
    qualityState, collection: null, modelIds: [], eligibleMemberCount: 3, busy: false,
    resolveAccountLabel: (id) => "member-" + id,
    formatDateTime: (ts) => ts ? String(ts) : "—", formatLatencyMs: String,
    onUpdateConfig: async () => assert.fail("rendering must not save settings"),
    onProbePool: async () => assert.fail("rendering must not dispatch a probe"),
  });
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, view));
}

test("embedded guard renders all four service states without claiming an idle patrol", async () => {
  for (const status of ["disabled", "waiting", "idle", "active"] as const) {
    const markup = await renderGuard(status);
    assert.ok(markup.includes(zh.codex.qualityGuard.activity[status]));
    assert.match(markup, /每 2 小时/);
    assert.match(markup, /闲置 30 分钟/);
    assert.match(markup, /可检测成员 3 个/);
    assert.ok(markup.includes("下次巡检：" + (status === "active" ? "1700000000000" : "—")));
    assert.doesNotMatch(markup, /codex\.qualityGuard\.|\{\{|今日已测/);
  }
});

test("both in-flight accounts are visible; HTTP 429 blocks new probes", async () => {
  const busy = await renderGuard("active", { runningProbeAccountIds: ["a", "b"] });
  assert.match(busy, /member-a, member-b/);
  const limited = await renderGuard("active", { rateLimitedUntil: Date.now() + 1_800_000 });
  assert.match(limited, /HTTP 429/);
  for (const markup of [busy, limited]) {
    const button = markup.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*?立即检测<\/button>/);
    assert.ok(button);
    assert.match(button[0], /disabled/);
  }
});
