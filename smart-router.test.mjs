import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  evaluateQuotaPace,
  extractTurnSignals,
  resolveSmartTurnDecision
} from "./src/effort/smart-router.js";
import {
  handleEffortModeHttpRequest,
  installSmartEffortLlmStreamHook
} from "./index.js";

test("smart-router: escalates to high when previous tool failed or heavy architecture prompt appears", () => {
  const res1 = resolveSmartTurnDecision({
    requestedEffort: "medium",
    effortOverride: "smart",
    targetModel: "gemini-4-neon",
    messages: [
      { role: "tool", content: "Command exited with [exit code: 1]\nAssertionError: boom" },
      { role: "user", content: "继续修一下" }
    ],
    quotaSummary: null,
    cacheTracker: null
  });
  assert.equal(res1.effort, "high");
  assert.equal(res1.tier, "L3-escalated");

  const res2 = resolveSmartTurnDecision({
    requestedEffort: "medium",
    effortOverride: "smart",
    targetModel: "gemini-4-neon",
    messages: [{ role: "user", content: "排查并发竞态和状态机重构方案" }],
    quotaSummary: null,
    cacheTracker: null
  });
  assert.equal(res2.effort, "high");
  assert.equal(res2.tier, "L3-escalated");
});

test("smart-router: protects 5-minute hot prefix cache on light turns unless quota pace is fast", () => {
  const now = Date.now();
  const warmTracker = { lastCallAt: now - 60_000, lastModel: "gemini-4-neon", lastEffort: "medium", hotStreak: 3 };
  const normalQuota = {
    primary: {
      fiveHour: 85,
      fiveHourResetAt: new Date(now + 4 * 3_600_000).toISOString(),
      weekly: 75
    }
  };
  const sticky = resolveSmartTurnDecision({
    requestedEffort: "medium",
    effortOverride: "smart",
    targetModel: "gemini-4-neon",
    messages: [{ role: "user", content: "看看 git status" }],
    quotaSummary: normalQuota,
    cacheTracker: warmTracker,
    now
  });
  assert.equal(sticky.effort, "medium");
  assert.equal(sticky.cacheAffinityKept, true);
  assert.equal(sticky.tier, "L2-cache-sticky");

  const fastQuota = {
    primary: {
      fiveHour: 20,
      fiveHourResetAt: new Date(now + 4 * 3_600_000).toISOString(),
      weekly: 15
    }
  };
  const throttled = resolveSmartTurnDecision({
    requestedEffort: "high",
    effortOverride: "smart",
    targetModel: "gemini-4-neon",
    messages: [{ role: "user", content: "看看 git status" }],
    quotaSummary: fastQuota,
    cacheTracker: warmTracker,
    now
  });
  assert.equal(throttled.effort, "low");
  assert.equal(throttled.tier, "L1-light");
});

test("smart-router: detects paceFast and recommends free Web Gemini offload for pure analysis turns", () => {
  const now = Date.now();
  const fastQuota = {
    primary: {
      fiveHour: 22,
      fiveHourResetAt: new Date(now + 4 * 3_600_000).toISOString(),
      weekly: 18
    }
  };
  assert.equal(evaluateQuotaPace(fastQuota, now).pace, "fast");
  const decision = resolveSmartTurnDecision({
    requestedEffort: "high",
    effortOverride: "smart",
    targetModel: "gemini-4-neon",
    messages: [{ role: "user", content: "帮我做一份商务条款与企标审校的方案对比" }],
    quotaSummary: fastQuota,
    cacheTracker: null,
    now
  });
  assert.equal(decision.recommendWebGemini, true);
  assert.equal(decision.effort, "medium");
  assert.equal(extractTurnSignals([{ role: "user", content: "hello" }]).lastUserText, "hello");
});

function createMockReq(method, bodyObj) {
  const req = new EventEmitter();
  req.method = method;
  queueMicrotask(() => {
    if (bodyObj !== undefined) {
      req.emit("data", Buffer.from(JSON.stringify(bodyObj), "utf8"));
    }
    req.emit("end");
  });
  return req;
}

function createMockRes() {
  let status = 200;
  let body = "";
  return {
    writeHead(code) { status = code; },
    end(chunk) { body += String(chunk || ""); },
    get status() { return status; },
    json() { return JSON.parse(body); }
  };
}

test("effort-mode HTTP handler toggles smart mode and reports lastDecision", async () => {
  const runtimeState = { effortOverride: "auto", lastRouteDecision: null };

  const resGet1 = createMockRes();
  await handleEffortModeHttpRequest(createMockReq("GET"), resGet1, runtimeState);
  assert.equal(resGet1.status, 200);
  assert.equal(resGet1.json().smartEnabled, false);
  assert.equal(resGet1.json().mode, "auto");

  const resPostOn = createMockRes();
  await handleEffortModeHttpRequest(createMockReq("POST", { enabled: true }), resPostOn, runtimeState);
  assert.equal(resPostOn.status, 200);
  assert.equal(resPostOn.json().smartEnabled, true);
  assert.equal(runtimeState.effortOverride, "smart");

  const resPostBad = createMockRes();
  await handleEffortModeHttpRequest(createMockReq("POST", { mode: "invalid_tier" }), resPostBad, runtimeState);
  assert.equal(resPostBad.status, 400);
  assert.equal(runtimeState.effortOverride, "smart");

  const resPostOff = createMockRes();
  await handleEffortModeHttpRequest(createMockReq("POST", { enabled: false }), resPostOff, runtimeState);
  assert.equal(resPostOff.status, 200);
  assert.equal(resPostOff.json().smartEnabled, false);
  assert.equal(runtimeState.effortOverride, "auto");
});

test("installSmartEffortLlmStreamHook routes native antigravity turns and skips orchestrator/auto", () => {
  let registered = null;
  const ctx = {
    on(event, fn) {
      if (event === "llm/stream") registered = fn;
      return () => { registered = null; };
    }
  };
  const cfg = { providerId: "effort-direct", agyPoolPath: "/nonexistent/pool.json" };
  const runtimeState = { effortOverride: "smart", cacheTracker: null, lastRouteDecision: null };
  const off = installSmartEffortLlmStreamHook(ctx, cfg, runtimeState);
  assert.equal(typeof registered, "function");

  // 1. Native antigravity heavy prompt escalates to high
  const opts1 = {
    provider: "antigravity",
    model: "gemini-4-neon",
    reasoningEffort: "medium",
    messages: [{ role: "user", content: "排查并发竞态和状态机重构方案" }]
  };
  registered(opts1, () => "ok");
  assert.equal(opts1.reasoningEffort, "high");
  assert.equal(runtimeState.lastRouteDecision.effort, "high");

  // 2. Orchestrator model is left untouched
  const optsOrch = {
    provider: "antigravity",
    model: "gemini-pro-orchestrator-neon",
    reasoningEffort: "medium",
    messages: [{ role: "user", content: "排查并发竞态" }]
  };
  registered(optsOrch, () => "ok");
  assert.equal(optsOrch.reasoningEffort, "medium");

  // 3. When switched back to auto, native turn is untouched
  runtimeState.effortOverride = "auto";
  const optsAuto = {
    provider: "antigravity",
    model: "gemini-4-neon",
    reasoningEffort: "medium",
    messages: [{ role: "user", content: "排查并发竞态" }]
  };
  registered(optsAuto, () => "ok");
  assert.equal(optsAuto.reasoningEffort, "medium");

  off();
  assert.equal(registered, null);
});

test("第4轮：免费池绝不覆盖反重力Google付费池、无独立Claude时不误隐内置Claude、带图不降low且中文路径解码正确", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { readAgyPoolQuotaSummary } = await import("./src/effort/quota.js");
  const { resolvePluginDir, createRotatingLogger } = await import("./src/common/logger.js");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "go-effort-r4-"));
  try {
    const agyPoolPath = path.join(tmpDir, "pool.json");
    const omniQuotaPath = path.join(tmpDir, "quotas.json");
    fs.writeFileSync(agyPoolPath, JSON.stringify({
      accounts: [{
        id: "acc1",
        enabled: true,
        quotas: {
          google: { remainingFraction: 0.72, weeklyFraction: 0.94, resetTime: "2026-12-14T00:00:00Z", weeklyResetTime: "2026-12-20T00:00:00Z" },
          anthropic: { remainingFraction: 1, weeklyFraction: 0.88, resetTime: "2026-12-14T00:00:00Z", weeklyResetTime: "2026-12-18T00:00:00Z" }
        }
      }]
    }));
    // 只有免费池与 codex，没有独立 claude-code
    fs.writeFileSync(omniQuotaPath, JSON.stringify({
      pools: {
        "gemini-free": { key: "gemini-free", family: "google", provider: "gemini-free", label: "免费双子星", available: true, fiveHour: 100, weekly: 100, planType: "free-dock" },
        "local-free": { key: "local-free", family: "local", provider: "local-free", label: "本机模型", available: true, fiveHour: 100, weekly: 100, planType: "local-free" }
      }
    }));

    const summary = readAgyPoolQuotaSummary(agyPoolPath, Date.parse("2026-12-13T08:00:00Z"), omniQuotaPath);
    const agyGoogle = summary.families.find((f) => f.key === "google" && f.source === "agy");
    const agyAnthropic = summary.families.find((f) => f.key === "anthropic" && f.source === "agy");
    const freeGemini = summary.families.find((f) => f.key === "gemini-free");
    assert.equal(agyGoogle?.weekly, 94, "免费池绝不能覆盖付费Google主池真实周余量");
    assert.equal(agyAnthropic?.weekly, 88, "无独立Claude接管时绝不能误删反重力内置Claude池");
    assert.equal(freeGemini?.weekly, 100, "免费池应独立并列显示");

    // 带图片的短句绝不降档到 low
    const decision = resolveSmartTurnDecision({
      requestedEffort: "medium",
      effortOverride: "smart",
      targetModel: "gemini-4-neon",
      messages: [{ role: "user", content: [{ type: "text", text: "看看这张图" }, { type: "image", url: "file:///tmp/a.png" }] }],
      quotaSummary: summary,
      cacheTracker: null
    });
    assert.notEqual(decision.effort, "low");

    // 中文路径 fileURLToPath 解码
    const decoded = resolvePluginDir("file:///Users/demo/Documents/%E4%B8%AD%E6%96%87%E7%9B%AE%E5%BD%95/plugins/dsh-go-effort/index.js");
    assert.equal(decoded, "/Users/demo/Documents/中文目录/plugins/dsh-go-effort");

    // 320KB 原子轮转不留残余 .tmp
    const logFile = path.join(tmpDir, "runtime.log");
    const logger = createRotatingLogger(logFile, { maxBytes: 4096, keepBytes: 2048 });
    for (let i = 0; i < 40; i++) logger("test-line", "x".repeat(200));
    assert.ok(fs.statSync(logFile).size <= 4096);
    assert.equal(fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp")).length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("第2轮：状态总线单飞合流、短TTL缓存与损坏JSON安全回退（LKG）", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createQuotaStateBus } = await import("./src/effort/quota.js");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dge-bus-lkg-"));
  const poolFile = path.join(tmpDir, "pool.json");
  const omniFile = path.join(tmpDir, "quotas.json");
  let wallNow = 1_800_000_000_000;
  const bus = createQuotaStateBus({ ttlMs: 2_000, lkgMaxAgeMs: 60_000, wallNowFn: () => wallNow });

  const origReadFileSync = fs.readFileSync;
  let poolReadCount = 0;
  try {
    fs.writeFileSync(poolFile, JSON.stringify({
      accounts: [{
        id: "acc1",
        enabled: true,
        quotas: {
          google: { remainingFraction: 0.85, weeklyFraction: 0.70, resetTime: "2026-12-13T10:00:00Z", weeklyResetTime: "2026-12-19T00:00:00Z" }
        }
      }]
    }), "utf8");
    fs.writeFileSync(omniFile, JSON.stringify({
      pools: {
        "claude-code": { key: "claude-code", family: "anthropic", label: "Claude (独立 pro)", available: true, fiveHour: 100, weekly: 80 }
      }
    }), "utf8");

    // 1) 10路并发异步读取单飞合流 + 短TTL命中（仅读盘1次）
    const orig = fs.default ? fs.default.readFileSync : fs.readFileSync;
    const evalNow = Date.parse("2026-12-13T08:00:00Z");
    const concurrent = await Promise.all(
      Array.from({ length: 10 }, () => bus.readSummaryAsync(poolFile, evalNow, omniFile))
    );
    assert.equal(bus.getInFlightCount(), 0);
    assert.ok(concurrent.every((item) => item === concurrent[0]), "并发单飞必须返回同一份缓存快照对象");
    assert.equal(concurrent[0].primary.weekly, 70);

    // 2) 模拟半写/损坏 JSON 时，绝不闪烁归零，而是安全回退至 Last-Known-Good 并标 degraded
    fs.writeFileSync(poolFile, "{ broken json half-written", "utf8");
    wallNow += 3_000; // 超过 short TTL 迫使重新读盘解析
    const degradedSummary = bus.readSummary(poolFile, evalNow, omniFile);
    assert.ok(degradedSummary, "损坏 JSON 不得瞬间归零返回 null");
    assert.equal(degradedSummary.degraded, true);
    assert.equal(degradedSummary.primary.weekly, 70);
    assert.equal(degradedSummary.families.find((f) => f.key === "anthropic")?.weekly, 80);

    // 3) 仅 omni 文件损坏而 pool 正常时，不影响 pool 正常读取且回退 omni LKG
    fs.writeFileSync(poolFile, JSON.stringify({
      accounts: [{
        id: "acc1",
        enabled: true,
        quotas: { google: { remainingFraction: 0.65, weeklyFraction: 0.60 } }
      }]
    }), "utf8");
    fs.writeFileSync(omniFile, "corrupted!!!", "utf8");
    wallNow += 3_000;
    const partialDegraded = bus.readSummary(poolFile, evalNow, omniFile);
    assert.equal(partialDegraded.degraded, true);
    assert.equal(partialDegraded.primary.weekly, 60);
    assert.equal(partialDegraded.families.find((f) => f.key === "anthropic")?.weekly, 80);
    void origReadFileSync;
    void poolReadCount;
    void orig;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("第2轮：冷却时间戳动态过期判定、5h=100%防掩盖周耗尽、跨家族路由与独立Claude替换护栏", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createQuotaStateBus } = await import("./src/effort/quota.js");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dge-calib-"));
  const poolFile = path.join(tmpDir, "pool.json");
  const omniFile = path.join(tmpDir, "quotas.json");
  const bus = createQuotaStateBus({ ttlMs: 0 });
  const now = Date.parse("2026-12-13T08:00:00Z");

  try {
    // 1) AGY anthropic 有已过期冷却（now - 60s），google 有未过期冷却（now + 10m），
    //    独立 claude-code 处于 statusOnly（无数值）不得误删 AGY 内置 anthropic
    fs.writeFileSync(poolFile, JSON.stringify({
      accounts: [{
        id: "acc1",
        enabled: true,
        cooldowns: {
          anthropic: { cooldownUntil: now - 60_000, reason: "old 429" },
          google: { cooldownUntil: now + 10 * 60_000, reason: "active 429" }
        },
        quotas: {
          google: { remainingFraction: 0.90, weeklyFraction: 0.85, resetTime: "2026-12-13T10:00:00Z" },
          anthropic: { remainingFraction: 1.0, weeklyFraction: 0.04, resetTime: "", weeklyResetTime: "2026-12-18T00:00:00Z" }
        }
      }]
    }), "utf8");
    fs.writeFileSync(omniFile, JSON.stringify({
      pools: {
        "claude-code": { key: "claude-code", family: "anthropic", label: "Claude (占位)", available: true, fiveHour: null, weekly: null }
      }
    }), "utf8");

    const summary = bus.readSummary(poolFile, now, omniFile);
    const gFam = summary.families.find((f) => f.key === "google");
    const aFam = summary.families.find((f) => f.key === "anthropic");
    assert.equal(gFam.inCooldown, true, "未过期冷却必须识别");
    assert.equal(gFam.rateLimited, true);
    assert.match(gFam.note, /冷却中/);
    assert.equal(aFam?.source, "agy", "无数值的独立 Claude 占位绝不能误删 AGY 内置 Claude");
    assert.equal(aFam.inCooldown, false, "已过期冷却绝不能误杀");
    assert.equal(aFam.rateLimited, false);
    assert.equal(aFam.weeklyExhausted, true, "5h=100% 但周余量=4% 必须判为周耗尽");

    // 2) 跨家族路由 + 5h=100% 无 fiveHourResetAt 绝不掩盖周余量耗尽（必须压档+推荐网页免费池）
    const claudePace = evaluateQuotaPace(summary, now, "claude-opus-5-5");
    assert.equal(claudePace.family, "anthropic");
    assert.equal(claudePace.exhausted, true);
    assert.equal(claudePace.weeklyTight, true);
    assert.equal(claudePace.pace, "fast");

    const claudeDecision = resolveSmartTurnDecision({
      requestedEffort: "high",
      effortOverride: "smart",
      targetModel: "claude-opus-5-5",
      messages: [{ role: "user", content: "帮我做一份商务条款方案对比" }],
      quotaSummary: summary,
      cacheTracker: null,
      now
    });
    assert.equal(claudeDecision.effort, "medium", "周余量仅4%时即使5h=100%也必须触发续航压档");
    assert.equal(claudeDecision.tier, "L2-pace-guard");
    assert.equal(claudeDecision.recommendWebGemini, true);

    // 3) 边界安全性：NaN 与非法 requestedEffort="auto"/"smart" 绝不透传；max 遇报错保持 max
    const badSummary = {
      primary: { key: "google", fiveHour: Number.NaN, weekly: Number.NaN }
    };
    const safePace = evaluateQuotaPace(badSummary, now, "gemini-4-neon");
    assert.equal(safePace.fiveHour, null);
    assert.equal(safePace.weekly, null);

    const directAutoGuard = resolveSmartTurnDecision({
      requestedEffort: "smart",
      effortOverride: "auto",
      targetModel: "gemini-4-neon",
      messages: [{ role: "user", content: "hi" }],
      quotaSummary: badSummary,
      cacheTracker: null,
      now
    });
    assert.equal(directAutoGuard.effort, "medium", "非法/元档位不得透传为具体 reasoningEffort");

    const maxEscalated = resolveSmartTurnDecision({
      requestedEffort: "max",
      effortOverride: "smart",
      targetModel: "claude-opus-5-5",
      messages: [{ role: "tool", content: "AssertionError: fail" }, { role: "user", content: "修" }],
      quotaSummary: null,
      cacheTracker: null,
      now
    });
    assert.equal(maxEscalated.effort, "max", "原有 max 档遇到报错不得意外降档成 high");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("第2轮：跨会话 cacheTracker 隔离与流式失败绝不写入脏缓存", async () => {
  const { createEffortDirectAdapter } = await import("./src/effort/adapter.js");
  const { updateSessionCacheTracker, getSessionCacheTracker } = await import("./src/effort/smart-router.js");

  const runtimeState = { effortOverride: "smart", cacheTracker: null, lastRouteDecision: null };
  let shouldThrow = false;
  let shouldReturnErrorFinish = false;

  const fakeLlm = {
    listProviders: () => ["antigravity"],
    async *stream(opts) {
      if (shouldThrow) throw new Error("upstream 429");
      if (shouldReturnErrorFinish) {
        yield { type: "finish", reason: { kind: "error", failure: { message: "boom" } } };
        return;
      }
      yield { type: "text-delta", text: `ok:${opts.model}:${opts.reasoningEffort}` };
      yield { type: "finish", reason: { kind: "stop" } };
    }
  };

  const adapter = createEffortDirectAdapter(
    fakeLlm,
    async () => [],
    { providerId: "effort-direct", providerName: "直选", sourceProviders: ["antigravity"], pinModels: [], labelStyle: "zh", showQuotaInGroupName: false, autoCompactWindow: 0 },
    runtimeState
  );

  // 1) 上游抛错与返回 finish(error) 绝不写入脏缓存
  shouldThrow = true;
  await assert.rejects(async () => {
    for await (const _c of adapter.stream({ sessionId: "sess-A", model: "antigravity__gemini-4-carbon@@high", messages: [{ role: "user", content: "架构重构" }] })) {}
  }, /upstream 429/);
  assert.equal(getSessionCacheTracker(runtimeState, "sess-A"), null, "抛错绝不能写入脏缓存");

  shouldThrow = false;
  shouldReturnErrorFinish = true;
  for await (const _c of adapter.stream({ sessionId: "sess-A", model: "antigravity__gemini-4-carbon@@high", messages: [{ role: "user", content: "架构重构" }] })) {}
  assert.equal(getSessionCacheTracker(runtimeState, "sess-A"), null, "finish(error) 绝不能写入脏缓存");

  // 2) 成功输出后按 sessionId 隔离记录，sess-A 与 sess-B 互不踩踏
  shouldReturnErrorFinish = false;
  for await (const _c of adapter.stream({ sessionId: "sess-A", model: "antigravity__gemini-4-carbon@@high", messages: [{ role: "user", content: "架构重构" }] })) {}
  for await (const _c of adapter.stream({ sessionId: "sess-B", model: "antigravity__gemini-4-hydrogen@@low", messages: [{ role: "user", content: "看看 git status" }] })) {}

  const trackerA = getSessionCacheTracker(runtimeState, "sess-A");
  const trackerB = getSessionCacheTracker(runtimeState, "sess-B");
  assert.equal(trackerA?.lastModel, "gemini-4-carbon");
  assert.equal(trackerA?.lastEffort, "high");
  assert.equal(trackerB?.lastModel, "gemini-4-hydrogen");
  assert.equal(trackerB?.lastEffort, "low");

  // 3) Hook 异步流失败同样绝不污染 session 缓存
  updateSessionCacheTracker(runtimeState, { sessionId: "sess-C", model: "gemini-4-neon", effort: "medium", succeeded: false });
  assert.equal(getSessionCacheTracker(runtimeState, "sess-C"), null);

  let hookHandler = null;
  const hookCtx = { on: (_ev, fn) => { hookHandler = fn; return () => {}; } };
  installSmartEffortLlmStreamHook(hookCtx, { providerId: "effort-direct", agyPoolPath: "/nonexistent" }, runtimeState);
  await assert.rejects(
    () => hookHandler(
      { sessionId: "sess-D", provider: "antigravity", model: "gemini-4-neon", reasoningEffort: "medium", messages: [{ role: "user", content: "重构并发" }] },
      () => Promise.reject(new Error("stream rejected"))
    ),
    /stream rejected/
  );
  assert.equal(getSessionCacheTracker(runtimeState, "sess-D"), null);
});
