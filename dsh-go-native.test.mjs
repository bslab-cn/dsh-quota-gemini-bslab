import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "./index.js";
import {
  registerGoEffortDshGoNative,
  buildStripData,
  buildQuotaPanelData,
  buildQuotaPanelView,
  buildLiveHostOpsData,
} from "./dsh-go-native.js";

function createFakeBridgeCtx({ withDshGo = true } = {}) {
  const panels = new Map();
  const strips = new Map();
  const handlers = new Map();
  const effects = [];

  const dshGo = {
    v: 1,
    bridge: "test",
    panel(id, def) {
      panels.set(id, def);
      return () => panels.delete(id);
    },
    strip(id, def) {
      strips.set(id, typeof def === "function" ? def : def.data);
      return () => strips.delete(id);
    },
    on(id, handler) {
      handlers.set(id, handler);
      return () => handlers.delete(id);
    },
  };

  const ctx = {
    get(name) {
      if (name === "dshGo" && withDshGo) return dshGo;
      return null;
    },
    inject(deps, cb) {
      if (deps.includes("dshGo") && withDshGo) {
        cb({ get: (k) => (k === "dshGo" ? dshGo : null), dshGo });
      }
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") effects.push(cleanup);
    },
  };

  return {
    ctx,
    panels,
    strips,
    handlers,
    dispose() {
      for (const fn of effects) fn();
    },
  };
}

test("dsh-go-effort package.json declares valid dshGo v1 manifest", () => {
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dshGo?.v, 1);
  assert.equal(pkg.dshGo?.icon, "chart");
  assert.equal(pkg.dshGo?.contributes?.["composer.strip"]?.length, 1);
  assert.equal(pkg.dshGo?.contributes?.["composer.actions"]?.length, 2);
  assert.equal(pkg.dshGo?.contributes?.panels?.length, 2);
});

test("0.13.x npm 文件清单包含主入口静态依赖 lan-transfer.js", () => {
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  assert.match(pkg.version, /^0\.13\.\d+$/);
  assert.ok(pkg.files.includes("lan-transfer.js"));
  assert.ok(pkg.files.includes("host-ops.js"));
  assert.ok(pkg.files.includes("src/"));
});

test("dsh-go-effort stays silent on desktop host without dshGo bridge", () => {
  const host = createFakeBridgeCtx({ withDshGo: false });
  assert.doesNotThrow(() => apply(host.ctx, {}));
  assert.equal(host.panels.size, 0);
  assert.equal(host.strips.size, 0);
  assert.equal(host.handlers.size, 0);
  host.dispose();
});

test("DSH Go 服务替换时先卸载旧注册再挂载新服务", () => {
  let injectCb; let cleanup;
  const ctx = { inject(_deps, cb) { injectCb = cb; }, effect(fn) { cleanup = fn(); } };
  const native = registerGoEffortDshGoNative(ctx, { runtimeState: {}, readQuotaSummary: () => null });
  const makeService = () => {
    const panels = new Map(); const strips = new Map(); const handlers = new Map();
    return { panels, strips, handlers, panel(id, value) { panels.set(id, value); return () => panels.delete(id); }, strip(id, value) { strips.set(id, value); return () => strips.delete(id); }, on(id, value) { handlers.set(id, value); return () => handlers.delete(id); } };
  };
  const a = makeService(); const b = makeService();
  injectCb({ dshGo: a });
  assert.equal(a.panels.size, 2);
  injectCb({ dshGo: b });
  assert.equal(a.panels.size, 0);
  assert.equal(b.panels.size, 2);
  injectCb({ dshGo: b });
  assert.equal(b.panels.size, 2);
  cleanup();
  assert.equal(b.panels.size, 0);
  native.dispose();
});

test("dsh-go-effort registers native strip, effort cycle, quota panel, and host-ops panel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "effort-native-"));
  const poolPath = join(dir, "pool.json");
  writeFileSync(
    poolPath,
    JSON.stringify({
      primaryAccountId: "acc1",
      accounts: [
        {
          id: "acc1",
          enabled: true,
          quotas: {
            google: {
              remainingFraction: 1,
              weeklyFraction: 0.25,
              resetTime: new Date(Date.now() + 3 * 3600_000).toISOString(),
              weeklyResetTime: new Date(Date.now() + 26 * 3600_000).toISOString(),
            },
            anthropic: {
              remainingFraction: 1,
              weeklyFraction: 0.88,
              resetTime: new Date(Date.now() + 4 * 3600_000).toISOString(),
              weeklyResetTime: new Date(Date.now() + 72 * 3600_000).toISOString(),
            },
          },
        },
      ],
    }),
  );

  try {
    const host = createFakeBridgeCtx({ withDshGo: true });
    apply(host.ctx, { agyPoolPath: poolPath });

    assert.equal(host.strips.has("quota-strip"), true);
    assert.equal(host.handlers.has("cycle-effort"), true);
    assert.equal(host.panels.has("quota-panel"), true);
    assert.equal(host.panels.has("host-ops-panel"), true);

    const stripUpdates = [];
    const offStrip = host.strips.get("quota-strip")({}, (d) => stripUpdates.push(d), { locale: "zh-CN" });
    assert.equal(stripUpdates.length, 1);
    assert.match(stripUpdates[0].text, /5h 100%.*周 25%/);
    assert.ok([...stripUpdates[0].text].length <= 24);

    // Clicking cycle-effort updates override and pushes strip refresh.
    const cycleRes = host.handlers.get("cycle-effort")({}, { locale: "zh-CN" });
    assert.match(cycleRes.toast, /低档|low/);
    assert.ok(stripUpdates.length >= 2);
    offStrip();

    const quotaPanel = host.panels.get("quota-panel");
    const zhView = quotaPanel.view({}, { locale: "zh-CN" });
    const enView = quotaPanel.view({}, { locale: "en-US" });
    assert.equal(zhView.title, "额度与档位");
    assert.equal(enView.title, "Quota & Effort");

    const selectRes = quotaPanel.actions["select-effort"]({}, { locale: "zh-CN", value: { value: "high" } });
    assert.equal(selectRes.patch.effortValue, "high");
    assert.equal(selectRes.patch.fiveHourDisplay, "100%");
    assert.equal(selectRes.patch.weeklyDisplay, "25%");
    assert.equal(selectRes.patch.families.length, 2);

    const hostPanel = host.panels.get("host-ops-panel");
    const reloadRes = hostPanel.actions["host-reload"]({}, { locale: "zh-CN" });
    assert.ok(typeof reloadRes.toast === "string" && reloadRes.toast.length > 0);
    const cancelRes = hostPanel.actions["host-cancel"]({}, { locale: "zh-CN" });
    assert.ok(typeof cancelRes.toast === "string" && cancelRes.toast.length > 0);

    host.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dsh-go-effort aligns mobile quota strip and panel with weekly-first + cooldown rules", () => {
  const view = buildQuotaPanelView("zh-CN");
  const metricLabels = view.children[0].children.map((m) => m.label);
  assert.match(metricLabels[1], /周余量/);
  assert.match(metricLabels[2], /5小时/);

  // Case 1: 5h = 100% but weekly = 0% (must NOT mask weekly exhaustion with 5h 100% green)
  const exhaustedSummary = {
    primary: {
      key: "google",
      fiveHour: 100,
      weekly: 0,
      effectiveFiveHour: 100,
      effectiveWeekly: 0,
      weeklyExhausted: true,
      inCooldown: false,
      rateLimited: false,
      bottleneckPercent: 0,
      weeklyReset: "2天后重置",
      fiveHourReset: "3小时后重置",
    },
    families: [
      {
        key: "google",
        label: "Google (Gemini)",
        fiveHour: 100,
        weekly: 0,
        effectiveFiveHour: 100,
        effectiveWeekly: 0,
        weeklyExhausted: true,
      },
    ],
  };

  const stripExhausted = buildStripData({ runtimeState: { effortOverride: "auto" }, summary: exhaustedSummary }, "zh-CN");
  assert.equal(stripExhausted.tone, "bad");
  assert.match(stripExhausted.text, /周 0%/);
  assert.ok([...stripExhausted.text].length <= 24);

  const panelExhausted = buildQuotaPanelData({ runtimeState: { effortOverride: "auto" }, summary: exhaustedSummary }, "zh-CN");
  assert.equal(panelExhausted.weeklyTone, "bad");
  assert.match(panelExhausted.routeText, /周余量仅 0%.*切勿被 5h 100% 假象误导/);
  assert.equal(panelExhausted.families[0].tone, "bad");

  // Case 2: 5h = 100%, weekly = 60%, but pool is in cooldown
  const cooldownSummary = {
    primary: {
      key: "google",
      fiveHour: 100,
      weekly: 60,
      effectiveFiveHour: 100,
      effectiveWeekly: 60,
      inCooldown: true,
      rateLimited: true,
      cooldownUntil: new Date(Date.now() + 10 * 60_000).toISOString(),
      bottleneckPercent: 60,
    },
    families: [
      {
        key: "google",
        label: "Google (Gemini)",
        fiveHour: 100,
        weekly: 60,
        inCooldown: true,
        rateLimited: true,
        note: "冷却中（约10分后恢复）",
      },
    ],
  };

  const stripCooldown = buildStripData({ runtimeState: { effortOverride: "auto" }, summary: cooldownSummary }, "zh-CN");
  assert.equal(stripCooldown.tone, "bad");
  assert.match(stripCooldown.text, /周 60%.*冷却中/);
  assert.ok([...stripCooldown.text].length <= 24);

  const panelCooldown = buildQuotaPanelData({ runtimeState: { effortOverride: "auto" }, summary: cooldownSummary }, "zh-CN");
  assert.equal(panelCooldown.weeklyTone, "bad");
  assert.equal(panelCooldown.fiveHourTone, "bad");
  assert.equal(panelCooldown.inCooldown, true);
  assert.match(panelCooldown.weeklyDisplay, /60%/);
  assert.match(panelCooldown.routeText, /冷却中/);
  assert.equal(panelCooldown.families[0].tone, "bad");
  assert.match(panelCooldown.families[0].trailing, /冷却中/);
});

test("dsh-go-effort parses pendingRestart.active accurately and guards host ops against weak-network retries", async () => {
  // Verify pendingRestart.active contract matches host-ops.js
  const live = buildLiveHostOpsData(
    {
      hostName: "mac-mini",
      currentVersion: "0.2.2-rc.5",
      activeSessions: { count: 2 },
      pendingRestart: { active: true, remainingActiveCount: 2, waitedSec: 18 },
      connectedUiClients: 1,
    },
    "zh-CN",
  );
  assert.equal(live.calloutTone, "warn");
  assert.match(live.restartStatus, /已预约等待空闲重启.*2 任务.*18s/);
  assert.match(live.calloutText, /排队等待 2 个在途任务/);

  let now = 10_000;
  let restartCalls = 0;
  let reloadCalls = 0;
  let statusCalls = 0;
  let releaseStatus;
  let shouldThrowStatus = false;

  const host = createFakeBridgeCtx({ withDshGo: true });
  const logs = [];
  const bridge = registerGoEffortDshGoNative(host.ctx, {
    runtimeState: { effortOverride: "auto" },
    nowFn: () => now,
    writeLog: (m, d) => logs.push([m, d]),
    readQuotaSummary: () => ({
      primary: { fiveHour: 90, weekly: 80 },
      families: [],
    }),
    hostOps: {
      getStatus: () => {
        statusCalls += 1;
        if (shouldThrowStatus) return Promise.reject(new Error("very long host error message that exceeds forty characters limit"));
        return new Promise((resolve) => {
          releaseStatus = () =>
            resolve({
              hostName: "mac-mini",
              currentVersion: "0.2.2",
              activeSessions: { count: 1 },
              pendingRestart: { active: true, remainingActiveCount: 1, waitedSec: 5 },
            });
        });
      },
      triggerUiReload: () => {
        reloadCalls += 1;
        return { ok: true, notifiedClients: 1, message: "已向电脑端 1 个界面窗口发送刷新指令（后台在途任务不受影响）。" };
      },
      triggerRestart: () => {
        restartCalls += 1;
        return {
          ok: true,
          queued: true,
          activeSessions: { count: 1 },
          pendingRestart: { active: true, remainingActiveCount: 1, waitedSec: 0 },
          message: "已在排队等待空闲后自动重启",
        };
      },
      cancelPendingRestart: () => ({ ok: true, message: "已取消排队重启" }),
    },
  });

  const hostPanel = host.panels.get("host-ops-panel");

  // 1. Restart cooldown + requestId idempotency + immediate patch
  const r1 = hostPanel.actions["host-restart-wait"]({ sessionId: "s1" }, { locale: "zh-CN", requestId: "req-rst-1" });
  assert.equal(restartCalls, 1);
  assert.match(r1.patch?.restartStatus || "", /已预约等待空闲重启/);
  assert.ok([...r1.toast].length <= 40);

  // Rapid retry within cooldown (same requestId or double tap) must NOT call triggerRestart again
  now += 500;
  const r2 = hostPanel.actions["host-restart-wait"]({ sessionId: "s1" }, { locale: "zh-CN", requestId: "req-rst-1" });
  const r3 = hostPanel.actions["host-restart-wait"]({ sessionId: "s1" }, { locale: "zh-CN", requestId: "req-rst-2" });
  assert.equal(restartCalls, 1);
  assert.match(r3.toast, /冷却|已触发过/);

  // After cooldown (3000ms) a new requestId can execute
  now += 3_100;
  hostPanel.actions["host-restart-wait"]({ sessionId: "s1" }, { locale: "zh-CN", requestId: "req-rst-3" });
  assert.equal(restartCalls, 2);

  // 2. Reload cooldown + toast <= 40 chars
  const rel1 = hostPanel.actions["host-reload"]({}, { locale: "zh-CN" });
  assert.equal(reloadCalls, 1);
  assert.ok([...rel1.toast].length <= 40);
  const rel2 = hostPanel.actions["host-reload"]({}, { locale: "zh-CN" });
  assert.equal(reloadCalls, 1);
  assert.match(rel2.toast, /勿重复/);

  // 3. host-refresh single-flight in-flight lock + error isolation + <= 40 toast
  const p1 = hostPanel.actions["host-refresh"]({ sessionId: "s1" }, { locale: "zh-CN" });
  const p2 = hostPanel.actions["host-refresh"]({ sessionId: "s1" }, { locale: "zh-CN" });
  const dupRes = await p2;
  assert.equal(statusCalls, 1);
  assert.match(dupRes.toast, /正在检查/);
  releaseStatus();
  const okRes = await p1;
  assert.match(okRes.patch.restartStatus, /已预约/);

  now += 1_000;
  shouldThrowStatus = true;
  const errRes = await hostPanel.actions["host-refresh"]({ sessionId: "s1" }, { locale: "zh-CN" });
  assert.match(errRes.toast, /操作失败/);
  assert.ok([...errRes.toast].length <= 40);

  bridge.dispose();
  host.dispose();
});

test("dsh-go-effort isolates malformed inputs, deduplicates identical emits, and cleans up on dispose", () => {
  const host = createFakeBridgeCtx({ withDshGo: true });
  const runtimeState = { effortOverride: "auto" };
  let summaryObj = { primary: { fiveHour: 80, weekly: 50 }, families: [] };
  let throwSummary = false;

  const bridge = registerGoEffortDshGoNative(host.ctx, {
    runtimeState,
    readQuotaSummary: () => {
      if (throwSummary) throw new Error("disk corrupt");
      return summaryObj;
    },
  });

  const stripEmits = [];
  const offStrip = host.strips.get("quota-strip")(null, (d) => stripEmits.push(d), null);
  assert.equal(stripEmits.length, 1);

  // Identical state notifyChange must not emit duplicate snapshot
  bridge.notifyChange();
  assert.equal(stripEmits.length, 1);

  // Malformed summary throwing error is isolated
  throwSummary = true;
  assert.doesNotThrow(() => bridge.notifyChange());
  assert.equal(stripEmits.length, 2);

  // Malformed event / value on select-effort does not throw
  const quotaPanel = host.panels.get("quota-panel");
  const badSelect = quotaPanel.actions["select-effort"](null, { value: { value: { bad: 1 } } });
  assert.match(badSelect.toast, /不支持的思考档位/);

  // Dispose stops future notifications
  bridge.dispose();
  throwSummary = false;
  summaryObj = { primary: { fiveHour: 20, weekly: 10 }, families: [] };
  bridge.notifyChange();
  assert.equal(stripEmits.length, 2);
  offStrip();
  host.dispose();
});

test("dsh-go-effort native strip & panel follow active session model family (Codex 87% never shadowed by Google 36%)", () => {
  const host = createFakeBridgeCtx({ withDshGo: true });
  const runtimeState = { effortOverride: "auto" };
  const multiSummary = {
    primary: { key: "google", label: "Google (Gemini)", fiveHour: 74, weekly: 36, effectiveFiveHour: 74, effectiveWeekly: 36 },
    families: [
      { key: "google", label: "Google (Gemini)", fiveHour: 74, weekly: 36, effectiveFiveHour: 74, effectiveWeekly: 36 },
      { key: "openai", poolKey: "codex", provider: "codex", label: "OpenAI (Codex)", fiveHour: null, weekly: 87, effectiveFiveHour: null, effectiveWeekly: 87 },
      { key: "anthropic", poolKey: "claude-code", provider: "claude-code", label: "Claude (独立 pro)", fiveHour: 100, weekly: 95, effectiveFiveHour: 100, effectiveWeekly: 95 },
    ],
  };

  registerGoEffortDshGoNative(host.ctx, {
    runtimeState,
    readQuotaSummary: () => multiSummary,
    resolveActiveFamily: (sid) => (sid === "sess_codex" ? "openai" : sid === "sess_claude" ? "anthropic" : "google"),
  });

  const codexStrip = [];
  const off1 = host.strips.get("quota-strip")({ sessionId: "sess_codex" }, (d) => codexStrip.push(d), { locale: "zh-CN" });
  assert.match(codexStrip[0].text, /Codex周87%/);
  assert.doesNotMatch(codexStrip[0].text, /36%/);
  assert.ok([...codexStrip[0].text].length <= 24);

  const codexPanel = [];
  const off2 = host.panels.get("quota-panel").data({ sessionId: "sess_codex" }, (d) => codexPanel.push(d), { locale: "zh-CN" });
  assert.equal(codexPanel[0].weeklyDisplay, "87%");
  assert.equal(codexPanel[0].weeklyValue, 87);

  const claudeStrip = [];
  const off3 = host.strips.get("quota-strip")({ sessionId: "sess_claude" }, (d) => claudeStrip.push(d), { locale: "zh-CN" });
  assert.match(claudeStrip[0].text, /Claude周95%/);
  assert.match(claudeStrip[0].text, /5h100%/);
  assert.ok([...claudeStrip[0].text].length <= 24);

  off1();
  off2();
  off3();
  host.dispose();
});

test("dsh-go-effort native strip & panel support agy-anthropic and __untracked__ pay-as-you-go state", async () => {
  const host = createFakeBridgeCtx({ withDshGo: true });
  const runtimeState = { effortOverride: "auto" };
  const summary = {
    primary: { key: "google", label: "Google (Gemini)", fiveHour: 80, weekly: 55, effectiveFiveHour: 80, effectiveWeekly: 55 },
    families: [
      { key: "google", poolKey: "agy-google", label: "Google (Gemini)", fiveHour: 80, weekly: 55, effectiveFiveHour: 80, effectiveWeekly: 55 },
      { key: "agy-anthropic", poolKey: "agy-anthropic", provider: "antigravity", label: "反重力 · Claude", fiveHour: 60, weekly: 39, effectiveFiveHour: 60, effectiveWeekly: 39 },
      { key: "anthropic", poolKey: "claude-code", provider: "claude-code", label: "Claude (独立 pro)", fiveHour: 90, weekly: 74, effectiveFiveHour: 90, effectiveWeekly: 74 },
    ],
  };

  const agyClaudeStrip = buildStripData({ runtimeState, summary, activeFamilyKey: "agy-anthropic" }, "zh-CN");
  assert.match(agyClaudeStrip.text, /反Claude周39%/);
  assert.match(agyClaudeStrip.text, /5h60%/);
  assert.ok([...agyClaudeStrip.text].length <= 24);

  const untrackedStrip = buildStripData({ runtimeState, summary, activeFamilyKey: "__untracked__" }, "zh-CN");
  assert.match(untrackedStrip.text, /按量/);
  assert.equal(untrackedStrip.tone, "info");
  assert.doesNotMatch(untrackedStrip.text, /55%|80%/);

  const untrackedPanel = buildQuotaPanelData({ runtimeState, summary, activeFamilyKey: "__untracked__" }, "zh-CN");
  assert.equal(untrackedPanel.weeklyDisplay, "—");
  assert.equal(untrackedPanel.fiveHourDisplay, "—");
  assert.match(untrackedPanel.routeText, /按量计费/);
  assert.equal(untrackedPanel.families.length, 3);

  // Also verify withDirectQuota supports provider.id === "codex"
  const dir = mkdtempSync(join(tmpdir(), "effort-codex-quota-"));
  try {
    const { execFileSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { apply } from './index.js';
      import { DEFAULT_OMNI_QUOTA_PATH as omni } from './src/effort/quota.js';
      fs.mkdirSync(path.dirname(omni), { recursive: true });
      fs.writeFileSync(omni, JSON.stringify({
        pools: { codex: { key: 'codex', family: 'openai', fiveHour: 92, weekly: 33, updatedAt: new Date().toISOString() } }
      }));
      const llm = { listProviders: () => [{ id: 'codex', name: 'Codex 直连' }], registerAdapter: () => () => {} };
      const cleanups = [];
      apply({ llm, effect(fn) { cleanups.push(fn()); } }, { registerDirectProvider: false, resumeQueuePath: null, sourceProviders: ['codex'] });
      assert.equal(llm.listProviders()[0].name, 'Codex 直连 (5h 92% · 周 33%)');
      cleanups.reverse().forEach(fn => fn?.());
    `], {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      env: { ...process.env, HOME: dir, USERPROFILE: dir, DSH_HOME: join(dir, ".dsh") },
      timeout: 10_000,
    });
  } finally {
    host.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
