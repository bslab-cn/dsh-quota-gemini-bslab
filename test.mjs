import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
// 单测默认钉死网页通道，绝不误触本机真实的 Gemini.app；双通道用例显式传 transport 并注入 mock
process.env.DSH_GEMINI_TRANSPORT = "web";

import {
  apply,
  checkDshConnectionRejection,
  guardDshRouteHandler,
  isAllowedOrigin,
  isTestRuntimeEnv,
  createDefaultRuntimeLogger,
  createLeadingCooldownThrottle,
  encodeEffortModelId,
  decodeEffortModelId,
  formatEffortLabel,
  handleMdCommand,
  installManualEffortLlmStreamHook,
  readAgyPoolQuotaSummary,
  formatQuotaMarkdown,
  createOutsourceStore,
  createDirectTurnQueue,
  installOutsourcePreStepHook,
  installOutsourceLlmStreamHook,
  handleOutsourceHttpRequest,
  handleWebGeminiCommand,
  QUOTA_API_PATH,
  inferQuotaFamilyFromModel,
  selectFamilyForQuota,
  extractSessionModelInfo,
  handleQuotaHttpRequest
} from "./index.js";
import { formatCacheWarmthStatus } from "./src/effort/quota.js";
import {
  packProjectMaterials,
  packReviewMaterials,
  parseMcpResponseBody,
  extractMarkedJsonFromRunResult,
  shouldAttachProjectContext,
  cleanExtractedGeminiBody,
  stripHtmlToCleanText,
  normalizeWebGeminiRole,
  wrapPromptWithRole,
  extractReviewVerdict,
  formatMarkdownCodeFence,
  readLatestIndex,
  updateLatestIndex,
  archiveWebGeminiResult,
  buildSetupAndSendRunCode,
  buildPollAndExtractRunCode,
  buildClickRetryButtonRunCode,
  buildReloadAndCheckRunCode,
  isValidGeminiAppUrl,
  isGenericWebGeminiRefusal,
  softenLocalActionPhrasing,
  rewritePromptForRefusalRetry,
  sanitizeHistoryForWebGemini,
  createWebGeminiSerialQueue,
  executeWebGeminiDirect
} from "./web-gemini-runner.js";
import {
  extractMessageText,
  buildCompactHistoryContext
} from "./outsource.js";

test("encode and decode effort model ids cleanly", () => {
  const id = encodeEffortModelId("antigravity", "gemini-4-neon", "high");
  assert.equal(id, "antigravity__gemini-4-neon@@high");
  assert.deepEqual(decodeEffortModelId(id), {
    sourceProvider: "antigravity",
    sourceModel: "gemini-4-neon",
    effort: "high"
  });
  assert.equal(decodeEffortModelId("plain-model-id"), null);
  assert.equal(decodeEffortModelId("no-provider@@high"), null);
});

test("formatEffortLabel supports zh and en labels", () => {
  assert.equal(formatEffortLabel("medium", "Medium", "zh"), "中 (medium)");
  assert.equal(formatEffortLabel("xhigh", "Extra", "zh"), "超高 (xhigh)");
  assert.equal(formatEffortLabel("high", "High", "en"), "High");
});

test("expands models with pinning, enriches catalog, registers commands, and forwards reasoningEffort", async () => {
  let registeredAdapter = null;
  let capturedStreamOpts = null;
  let disposeFn = null;
  const registeredCommands = new Map();

  const llm = {
    listProviders: () => [{ id: "antigravity", name: "Antigravity" }],
    async discoverModels(provider) {
      if (provider !== "antigravity") return [];
      return [
        { provider: "antigravity", id: "claude-sonnet", name: "Claude Sonnet", inputModalities: ["text"] },
        { provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon", inputModalities: ["text", "image"] }
      ];
    },
    async resolveModelInfo(provider, modelId) {
      if (provider === "antigravity" && modelId === "gemini-4-neon") {
        return {
          provider: "antigravity",
          id: "gemini-4-neon",
          name: "Gemini 4 Neon",
          context: { contextWindow: 1_048_576 },
          defaultMaxTokens: 16384,
          reasoning: {
            efforts: [
              { id: "low", name: "Low" },
              { id: "medium", name: "Medium" },
              { id: "high", name: "High" }
            ],
            defaultEffort: "medium"
          }
        };
      }
      if (provider === "antigravity" && modelId === "claude-sonnet") {
        return {
          provider: "antigravity",
          id: "claude-sonnet",
          name: "Claude Sonnet",
          reasoning: {
            efforts: [{ id: "medium", name: "Medium" }],
            defaultEffort: "medium"
          }
        };
      }
      return { provider, id: modelId, name: modelId };
    },
    registerAdapter(providers, adapter) {
      assert.deepEqual(providers, ["effort-direct"]);
      registeredAdapter = adapter;
      return { dispose: () => { registeredAdapter = null; } };
    },
    async *stream(options) {
      capturedStreamOpts = options;
      yield { type: "text-delta", text: "ok" };
    }
  };

  const ctx = {
    llm,
    commands: {
      register(def) {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
      // Mirrors DSH: list() carries handler-less descriptors, find(agent, name) the definition.
      list: () => [...registeredCommands.keys()].map((name) => ({ name, description: "" })),
      find: (agent, name) => (agent?.id === "agent-1" ? registeredCommands.get(name) : undefined)
    },
    effect(fn) {
      disposeFn = fn();
    }
  };

  apply(ctx, { enabled: true });
  assert.ok(registeredAdapter, "adapter should be registered");
  assert.ok(registeredCommands.has("md"), "/md should be registered");
  assert.ok(registeredCommands.has("effort"), "/effort should be registered");
  assert.ok(registeredCommands.has("go-status"), "/go-status should be registered");

  // Pinned gemini-4-neon should appear BEFORE claude-sonnet
  const directModels = await registeredAdapter.listModels("effort-direct");
  assert.equal(directModels.length, 4);
  assert.equal(directModels[0].id, "antigravity__gemini-4-neon@@low");
  assert.equal(directModels[3].id, "antigravity__claude-sonnet@@medium");

  // prepareCall + stream forwards reasoningEffort
  const prepared = await registeredAdapter.prepareCall("effort-direct", "antigravity__gemini-4-neon@@high");
  for await (const _ of prepared.stream({ messages: [{ role: "user", content: "hi" }] })) {
    // consume
  }
  assert.equal(capturedStreamOpts.provider, "antigravity");
  assert.equal(capturedStreamOpts.model, "gemini-4-neon");
  assert.equal(capturedStreamOpts.reasoningEffort, "high");

  // /effort command overrides effort temporarily
  const setRes = await registeredCommands.get("effort").handler({ rawInput: "low" });
  assert.equal(setRes.kind, "success");
  for await (const _ of prepared.stream({ messages: [{ role: "user", content: "hi2" }] })) {
    // consume
  }
  assert.equal(capturedStreamOpts.reasoningEffort, "low");

  // /go-status returns summary
  const statusRes = await registeredCommands.get("go-status").handler({ rawInput: "" });
  assert.equal(statusRes.kind, "success");
  assert.match(statusRes.text, /已展开 \*\*4\*\* 个思考档位项/);

  // /compact bridge resolves /acompact through find(agent, name), not list().
  assert.ok(registeredCommands.has("compact"), "/compact bridge should register when native compact is absent");
  let acompactInvocation = null;
  registeredCommands.set("acompact", { name: "acompact", handler: (inv) => { acompactInvocation = inv; return { kind: "success", text: "agy compacted" }; } });
  const agent = { id: "agent-1" };
  const compactRes = await registeredCommands.get("compact").handler(Object.freeze({ agent, rawInput: " 保留配置 " }));
  assert.equal(compactRes.kind, "success");
  assert.equal(acompactInvocation.agent, agent);
  assert.equal(acompactInvocation.rawInput, "保留配置");
  registeredCommands.delete("acompact");

  disposeFn();
  assert.equal(registeredAdapter, null);
  assert.equal(registeredCommands.size, 0);
});

test("/md lists, reads, and extracts toc from markdown files safely", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-go-md-"));
  const mdPath = path.join(tmpDir, "demo-plan.md");
  fs.writeFileSync(mdPath, "# 主标题\n\n第一段内容\n\n## 二级标题\n\n详细说明", "utf8");
  const state = {};

  const listRes = handleMdCommand("", [tmpDir], state);
  assert.equal(listRes.kind, "success");
  assert.match(listRes.text, /demo-plan\.md/);

  const readRes = handleMdCommand("1", [tmpDir], state);
  assert.equal(readRes.kind, "success");
  assert.match(readRes.text, /第一段内容/);

  const tocRes = handleMdCommand("toc 1", [tmpDir], state);
  assert.equal(tocRes.kind, "success");
  assert.match(tocRes.text, /## 二级标题/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("/md 编号映射按会话与授权根隔离且 toc/翻页使用原列表", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-md-session-"));
  const rootA = path.join(tmp, "a"); const rootB = path.join(tmp, "b");
  fs.mkdirSync(rootA); fs.mkdirSync(rootB);
  fs.writeFileSync(path.join(rootA, "alpha.md"), "# Alpha\n\nalpha-body");
  fs.writeFileSync(path.join(rootA, "beta.md"), "# Beta\n\nbeta-body");
  fs.writeFileSync(path.join(rootB, "other.md"), "# Other\n\nother-body");
  const state = {};
  state.mdSessionKey = "A";
  handleMdCommand("", [rootA], state);
  fs.writeFileSync(path.join(rootA, "new.md"), "# New\n\nnew-body");
  assert.match(handleMdCommand("toc 1", [rootA], state).text, /Alpha|Beta/);
  assert.match(handleMdCommand("1 p2", [rootA], state).text, /alpha-body|beta-body/);
  state.mdSessionKey = "B";
  assert.match(handleMdCommand("1", [rootA], state).text, /new-body/);
  state.mdSessionKey = "A";
  assert.match(handleMdCommand("1", [rootB], state).text, /other-body/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("同 root 新旧宿主交接只保留一组命令且卸载活动版恢复前版", () => {
  const root = {}; const cleanups = []; const commands = new Map();
  let routes = 0; const routeCleanups = [];
  const ctx = { root, llm: { listModels: () => [], registerAdapter: () => () => {} }, commands: { register(def) { commands.set(def.name, def); return () => commands.delete(def.name); } }, inject(_deps, fn) { fn({ webServer: { register() { routes++; return () => { routes--; }; } }, connection: { admit: () => true }, effect(cb) { routeCleanups.push(cb()); } }); }, effect(fn) { cleanups.push(fn()); } };
  apply(ctx, { enabled: true, registerDirectProvider: false, showQuotaInGroupName: false });
  const oldCount = commands.size;
  assert.equal(routes, 5);
  apply(ctx, { enabled: true, registerDirectProvider: false, showQuotaInGroupName: false });
  assert.equal(commands.size, oldCount);
  assert.equal(routes, 5);
  cleanups[1]?.();
  assert.equal(commands.size, oldCount, "卸载新版后旧版应重新接手注册");
  assert.equal(routes, 5, "卸载新版后四条宿主路由及屏幕路由由旧版接手");
  cleanups[0]?.();
  assert.equal(commands.size, oldCount, "非活动旧卸载不得卸掉当前接手方");
  const otherRoot = {}; const otherCommands = new Map(); const otherCleanups = [];
  const otherCtx = { ...ctx, root: otherRoot, commands: { register(def) { otherCommands.set(def.name, def); return () => otherCommands.delete(def.name); } }, effect(fn) { otherCleanups.push(fn()); } };
  apply(otherCtx, { enabled: true, registerDirectProvider: false, showQuotaInGroupName: false });
  assert.equal(otherCommands.size, oldCount, "不同 root 应各自拥有独立宿主注册");
  otherCleanups[0]?.();
  cleanups.at(-1)?.();
});

test("reads 5h and weekly quota summary from pool.json and formats markdown", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-go-quota-"));
  const poolPath = path.join(tmpDir, "pool.json");
  const now = Date.parse("2026-11-30T08:00:00Z");
  fs.writeFileSync(poolPath, JSON.stringify({
    activeAccountIds: { google: "acc1", anthropic: "acc1" },
    primaryAccountId: "acc1",
    accounts: [{
      id: "acc1",
      enabled: true,
      quotas: {
        google: {
          remainingFraction: 0.96,
          resetTime: "2026-11-30T10:30:00Z",
          weeklyFraction: 0.72,
          weeklyResetTime: "2026-12-03T08:00:00Z"
        },
        anthropic: {
          weeklyFraction: 0.46,
          weeklyResetTime: "2026-12-03T08:00:00Z"
        }
      }
    }]
  }), "utf8");

  const summary = readAgyPoolQuotaSummary(poolPath, now);
  assert.equal(summary.compactTag, "5h 96%(2小时30分后重置) / 周 72%(3天0小时后重置)");
  assert.equal(summary.families.length, 2);

  fs.writeFileSync(poolPath, JSON.stringify({
    activeAccountIds: { google: "acc1", anthropic: "acc2", openai: "missing" },
    accounts: [
      { id: "acc1", quotas: { google: { weeklyFraction: 0.8 }, anthropic: { weeklyFraction: 0.03 }, openai: { weeklyFraction: 0.12 } } },
      { id: "acc2", quotas: { anthropic: { weeklyFraction: 0.78 }, openai: { weeklyFraction: 0.89 } } }
    ]
  }), "utf8");
  const split = readAgyPoolQuotaSummary(poolPath, now);
  assert.deepEqual(split.families.map((f) => [f.key, f.weekly]), [["google", 80], ["anthropic", 78]]);

  const md = formatQuotaMarkdown(summary);
  assert.match(md, /\*\*96%\*\*/);
  assert.match(md, /\*\*72%\*\*/);
  assert.match(md, /\*\*46%\*\*/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("enforces autoCompactWindow cap and formats cache warmth status", () => {
  const now = Date.parse("2026-11-30T10:00:00Z");
  const hot = formatCacheWarmthStatus({
    lastCallAt: now - 45_000,
    lastModel: "gemini-4-neon",
    lastEffort: "medium",
    hotStreak: 3
  }, now);
  assert.match(hot, /热缓存窗口内/);
  assert.match(hot, /连续热命中 3 轮/);

  const cold = formatCacheWarmthStatus({
    lastCallAt: now - 7 * 60_000,
    lastModel: "gemini-4-neon",
    lastEffort: "medium",
    hotStreak: 0
  }, now);
  assert.match(cold, /已静置 7 分钟/);
});

test("direct Web Gemini pipeline queues on pre-step, short-circuits llm/stream with 0 AGY calls, skips title requests, and resets cleanly", async () => {
  const store = createOutsourceStore({
    probeFn: async (host, port) => ({ connected: true, host, port, checkedAt: Date.now() })
  });
  store.update("session-abc", {
    enabled: true,
    model: "carbon",
    thinking: "high",
    webSearch: true,
    attachProject: true,
    onceOnly: true,
    keepHistory: false
  });

  let preStepHandler = null;
  let llmStreamHandler = null;
  const fakeCtx = {
    on(evt, fn) {
      if (evt === "agent/pre-step") preStepHandler = fn;
      if (evt === "llm/stream") llmStreamHandler = fn;
      return () => {
        if (evt === "agent/pre-step") preStepHandler = null;
        if (evt === "llm/stream") llmStreamHandler = null;
      };
    }
  };
  const queue = createDirectTurnQueue();
  const disposePre = installOutsourcePreStepHook(fakeCtx, store, () => {}, queue);

  let runnerCalledWith = null;
  const disposeStream = installOutsourceLlmStreamHook(fakeCtx, store, queue, {
    async *executeRunner(args) {
      runnerCalledWith = args;
      yield { kind: "progress", text: "🌐 正在连接浏览器…\n" };
      yield {
        kind: "done",
        body: "这是网页版 4 Carbon 直接生成的审查报告。",
        actualLabel: "Carbon 高",
        url: "",
        resultFile: "/tmp/demo/03_双子星成品.md",
        elapsedSec: 12,
        packStats: { includedCount: 5, redactedCount: 1 }
      };
    }
  });
  assert.equal(typeof preStepHandler, "function");
  assert.equal(typeof llmStreamHandler, "function");

  const userMsg = {
    id: "msg-user-1",
    role: "user",
    content: [{ type: "text", text: "审核本项目 看看缺陷" }],
    source: { kind: "user" }
  };

  // step === 2 must NOT enqueue
  await preStepHandler(
    { step: 2, agent: { session: { id: "session-abc", header: { cwd: "/tmp/proj" } } }, messages: [userMsg] },
    async () => ({ kind: "accept", messages: [userMsg] })
  );
  assert.equal(queue.size(), 0);

  // step === 1 enqueues direct ticket without injecting synthetic reminder message
  const step1Res = await preStepHandler(
    { step: 1, agent: { session: { id: "session-abc", header: { cwd: "/tmp/proj" } } }, messages: [userMsg] },
    async () => ({ kind: "accept", messages: [userMsg] })
  );
  assert.equal(step1Res.messages.length, 1);
  assert.equal(queue.size(), 1);
  assert.equal(store.getRaw("session-abc").enabled, false);
  assert.equal(store.getRaw("session-abc").model, "carbon");
  assert.equal(store.getRaw("session-abc").thinking, "high");
  assert.equal(store.getRaw("session-abc").attachProject, true);

  // Auxiliary title generation request must pass straight through to next()
  let nextCalledForTitle = false;
  const titleStream = llmStreamHandler(
    {
      provider: "antigravity",
      model: "gemini-4-neon",
      sessionId: "session-abc",
      system: "Create a concise title for an AI coding-assistant session",
      messages: [userMsg]
    },
    () => {
      nextCalledForTitle = true;
      return (async function* () {
        yield { type: "text-delta", text: "标题" };
      })();
    }
  );
  for await (const _ of titleStream) {}
  assert.equal(nextCalledForTitle, true);
  assert.equal(queue.size(), 1);

  // Real turn llm/stream MUST short-circuit (next NEVER called -> 0 AGY quota)
  let nextCalledForMain = false;
  const mainStream = llmStreamHandler(
    {
      provider: "antigravity",
      model: "gemini-4-neon",
      sessionId: "session-abc",
      messages: [userMsg]
    },
    () => {
      nextCalledForMain = true;
      throw new Error("AGY should NEVER be invoked when Web Gemini free pool is active");
    }
  );
  const chunks = [];
  for await (const ch of mainStream) chunks.push(ch);
  assert.equal(nextCalledForMain, false);
  assert.equal(queue.size(), 0);
  assert.equal(runnerCalledWith.promptText, "审核本项目 看看缺陷");
  assert.equal(runnerCalledWith.cwd, "/tmp/proj");
  assert.equal(runnerCalledWith.state.model, "carbon");
  assert.equal(runnerCalledWith.state.thinking, "high");
  assert.ok(chunks.some((c) => c.type === "reasoning-delta" && c.text.includes("正在连接浏览器")));
  const fullText = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  assert.match(fullText, /这是网页版 4 Carbon 直接生成的审查报告/);
  assert.match(fullText, /反重力额度消耗：\*\*0\*\*/);
  assert.deepEqual(chunks.find((c) => c.type === "usage")?.usage, { inputTokens: 0, outputTokens: 0 });
  assert.deepEqual(chunks.find((c) => c.type === "finish")?.reason, { kind: "stop" });

  // Next turn (onceOnly auto-reset) must NOT intercept and must fall back to AGY next()
  const userMsg2 = { id: "msg-user-2", role: "user", content: [{ type: "text", text: "下一句" }], source: { kind: "user" } };
  await preStepHandler(
    { step: 1, agent: { session: { id: "session-abc" } }, messages: [userMsg2] },
    async () => ({ kind: "accept", messages: [userMsg2] })
  );
  assert.equal(queue.size(), 0);
  let fellBackToAgy = false;
  const agyStream = llmStreamHandler(
    { provider: "antigravity", model: "gemini-4-neon", sessionId: "session-abc", messages: [userMsg2] },
    () => {
      fellBackToAgy = true;
      return (async function* () { yield { type: "finish", reason: { kind: "stop" } }; })();
    }
  );
  for await (const _ of agyStream) {}
  assert.equal(fellBackToAgy, true);

  disposeStream();
  disposePre();
});

test("web-gemini-runner packs project safely with redaction and parses SSE MCP responses", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-pack-"));
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-out-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Demo\nkey=sk-1234567890abcdefghijklmno", "utf8");
    fs.writeFileSync(path.join(tmpDir, ".env"), "SECRET=topsecret", "utf8");
    fs.writeFileSync(path.join(tmpDir, "device-sessions.json"), "{\"token\":\"abc\"}", "utf8");
    fs.writeFileSync(path.join(tmpDir, "app.mjs"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "GB_T_题录页.html"), "<html><head><style>body{}</style><script>alert(1)</script></head><body><h1>标准标题</h1><p>正文内容</p></body></html>", "utf8");
    fs.writeFileSync(path.join(tmpDir, "dummy.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    const intent = shouldAttachProjectContext("审核本项目 看看缺陷", false, tmpDir);
    assert.equal(intent.attach, true);
    const plainChat = shouldAttachProjectContext("今天武汉天气怎么样", false, tmpDir);
    assert.equal(plainChat.attach, false);

    const packed = packProjectMaterials({ targets: [tmpDir], cwd: tmpDir, title: "Demo", archiveRoot: outDir });
    assert.equal(packed.stats.includedCount, 3);
    assert.equal(packed.stats.includedHtmlSnapshotCount, 1);
    assert.equal(packed.stats.directCount, 0);
    assert.equal(packed.stats.redactedCount, 1);
    const bundleContent = fs.readFileSync(packed.bundlePath, "utf8");
    assert.match(bundleContent, /\[已脱敏_接口密钥\]/);
    assert.doesNotMatch(bundleContent, /topsecret/);
    assert.doesNotMatch(bundleContent, /device-sessions/);
    assert.doesNotMatch(bundleContent, /alert\(1\)/);
    assert.match(bundleContent, /标准标题/);
    assert.equal(stripHtmlToCleanText("<script>x</script><p>你好</p><p>世界</p>"), "你好\n世界");

    const sseBody = 'data: \nid: 0\n\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"__DGE_WG_JSON_BEGIN__{\\"ok\\":true,\\"pageId\\":42}__DGE_WG_JSON_END__"}]}}\n\n';
    const parsedMcp = parseMcpResponseBody(sseBody, "text/event-stream");
    assert.equal(parsedMcp.id, 1);
    const extracted = extractMarkedJsonFromRunResult(parsedMcp.result);
    assert.deepEqual(extracted.parsed, { ok: true, pageId: 42 });
    assert.equal(cleanExtractedGeminiBody("正文内容\n01_项目脱敏材料包.md\n第二段。\n01_项目脱敏材料包.md", ["01_项目脱敏材料包.md"]), "正文内容\n第二段。");
    assert.equal(cleanExtractedGeminiBody("句尾换行\n。\n\n\n下一段", []), "句尾换行。\n\n下一段");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("/api/dsh-go-effort/outsource HTTP endpoint & /web-gemini command stay synchronized", async () => {
  const store = createOutsourceStore({
    probeFn: async (host, port) => ({ connected: true, host, port, checkedAt: Date.now() })
  });
  const server = http.createServer((req, res) => {
    void handleOutsourceHttpRequest(req, res, store);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const postRes = await fetch(`http://127.0.0.1:${port}/api/dsh-go-effort/outsource`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "session-http",
        enabled: true,
        model: "neon",
        thinking: "high",
        webSearch: true,
        onceOnly: false,
        keepHistory: true
      })
    });
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.equal(postJson.ok, true);
    assert.equal(postJson.state.enabled, true);
    assert.equal(postJson.state.model, "neon");
    assert.equal(postJson.state.thinking, "high");
    assert.equal(postJson.state.webSearch, true);
    assert.equal(postJson.badge, "网页免费 · Neon · 高 · 联网");
    assert.equal(postJson.models.length, 4);
    assert.equal(postJson.thinkingLevels.length, 3);
    assert.equal(postJson.browser.connected, true);

    const getRes = await fetch(`http://127.0.0.1:${port}/api/dsh-go-effort/outsource?sessionId=session-http`);
    const getJson = await getRes.json();
    assert.equal(getJson.state.model, "neon");

    const cmdRes = await handleWebGeminiCommand("carbon low search=0 proj=1 once=1 keep=0", "session-http", store);
    assert.equal(cmdRes.kind, "success");
    assert.match(cmdRes.text, /4 Carbon/);
    assert.match(cmdRes.text, /\[wg:v=6;enabled=1;model=carbon;thinking=low;search=0;once=1;keep=0;proj=1;conn=1\]/);
    assert.equal(store.getRaw("session-http").enabled, true);
    assert.equal(store.getRaw("session-http").model, "carbon");
    assert.equal(store.getRaw("session-http").thinking, "low");
    assert.equal(store.getRaw("session-http").attachProject, true);

    // Backward-compatible legacy alias should also work smoothly
    const legacyRes = await handleWebGeminiCommand("review once=1 keep=0", "session-http", store);
    assert.equal(legacyRes.kind, "success");
    assert.equal(store.getRaw("session-http").model, "carbon");
    assert.equal(store.getRaw("session-http").thinking, "high");

    const offRes = await handleWebGeminiCommand("off", "session-http", store);
    assert.equal(offRes.kind, "success");
    assert.equal(store.getRaw("session-http").enabled, false);

    // /web-gemini fetch retrieves finished background tab cleanly
    const fetchRes = await handleWebGeminiCommand("fetch 184", "session-http", store, () => {}, {
      fetchPageFn: async ({ pageId }) => ({
        ok: true,
        done: true,
        pageId,
        body: "补抓到的完整报告正文",
        url: "https://gemini.google.com/app/demo",
        resultFile: "/tmp/03_双子星成品.md"
      })
    });
    assert.equal(fetchRes.kind, "success");
    assert.match(fetchRes.text, /补抓到的完整报告正文/);
    assert.match(fetchRes.text, /反重力额度消耗：\*\*0\*\*/);

    const badRes = await handleWebGeminiCommand("unknown_mode", "session-http", store);
    assert.equal(badRes.kind, "error");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("client.js registers dual composer slots cleanly in module loader sandbox", () => {
  const clientCode = fs.readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let loadedMod = null;
  const registeredSlots = [];
  const fakeDoc = {
    head: { appendChild() {} },
    body: {},
    getElementById() { return null; },
    createElement() { return { id: "", textContent: "" }; }
  };
  const sandbox = {
    console,
    document: fakeDoc,
    window: {
      location: { pathname: "/", search: "", hash: "" },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      __ModuleLoader__: {
        load({ factory }) {
          loadedMod = factory((id) => {
            if (id === "react") {
              return {
                Fragment: Symbol("Fragment"),
                createElement: () => ({}),
                useState: (v) => [typeof v === "function" ? v() : v, () => {}],
                useEffect: () => {},
                useRef: (v) => ({ current: v }),
                useCallback: (fn) => fn
              };
            }
            if (id === "react-dom") return { createPortal: (node) => node };
            throw new Error(`unexpected require: ${id}`);
          });
        }
      }
    }
  };
  vm.runInNewContext(clientCode, sandbox, { filename: "client.js" });
  assert.ok(loadedMod && typeof loadedMod.apply === "function");

  let cleanup = null;
  loadedMod.apply({
    slots: {
      inject(slotName, fn) {
        return fn();
      },
      register(meta) {
        registeredSlots.push(meta);
        return () => {};
      }
    },
    effect(fn) {
      cleanup = fn();
    }
  });
  const names = registeredSlots.map((s) => s.name);
  assert.deepEqual(names, [
    "conversation.input.right",
    "conversation.input.right",
    "conversation.input.model.options",
    "conversation.chat.commandview",
    "conversation.chat.commandview",
    "conversation.chat.commandview",
    "conversation.chat.commandview",
    "conversation.chat.commandview",
    "conversation.chat.commandview",
  ]);
  assert.deepEqual(registeredSlots.slice(0, 3).map((s) => s.id), ["dge-quota-ring-badge", "dge-web-gemini-pill", "dge-web-gemini-option"]);
  assert.deepEqual(registeredSlots.slice(3).map((s) => s.key), ["dsh-host", "autopin", "freefall-screen", "lan-direct", "phone-bridge", "quota"]);

  // Render component functions in sandbox to verify v0.9.0 quota dual ring + preset/continue/handover nodes construct cleanly
  const createEl = (type, props, ...children) => ({ type, props: props || {}, children });
  let quotaComp = null;
  let pillComp = null;
  let optComp = null;
  const fakeDoc2 = {
    head: { appendChild() {} },
    body: {},
    getElementById() { return null; },
    createElement() { return { id: "", textContent: "" }; },
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll() { return []; }
  };
  const sandbox2 = {
    console,
    document: fakeDoc2,
    window: {
      location: { pathname: "/session-demo12345", search: "", hash: "" },
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      __ModuleLoader__: {
        load({ factory }) {
          const mod = factory((id) => {
            if (id === "react") {
              return {
                Fragment: "Fragment",
                createElement: createEl,
                useState: (v) => [typeof v === "function" ? v() : v, () => {}],
                useEffect: () => {},
                useRef: (v) => ({ current: v }),
                useCallback: (fn) => fn
              };
            }
            if (id === "react-dom") return { createPortal: (node) => node };
            throw new Error(`unexpected require: ${id}`);
          });
          mod.apply({
            slots: {
              inject(_slotName, fn) { return fn(); },
              register(meta, comp) {
                if (meta.id === "dge-quota-ring-badge") quotaComp = comp;
                if (meta.id === "dge-web-gemini-pill") pillComp = comp;
                if (meta.id === "dge-web-gemini-option") optComp = comp;
                return () => {};
              }
            }
          });
        }
      }
    }
  };
  vm.runInNewContext(clientCode, sandbox2, { filename: "client.js" });
  assert.equal(typeof quotaComp, "function");
  assert.equal(typeof pillComp, "function");
  assert.equal(typeof optComp, "function");
  assert.equal(quotaComp({ sessionId: "session-demo12345" }), null, "未拉取到配额前应静默隐藏不占位");
  const pillTree = pillComp({ sessionId: "session-demo12345" });
  const optTree = optComp({ sessionId: "session-demo12345" });
  assert.ok(pillTree && optTree);

  if (typeof cleanup === "function") cleanup();
});

test("role prompt wrapping and review verdict extraction cover PASS/BLOCK/UNKNOWN", () => {
  assert.equal(normalizeWebGeminiRole("plan"), "plan");
  assert.equal(normalizeWebGeminiRole("调研"), "research");
  assert.equal(normalizeWebGeminiRole("审稿"), "review");
  assert.equal(normalizeWebGeminiRole("free"), "none");
  assert.equal(normalizeWebGeminiRole("invalid-role"), null);

  const researchPrompt = wrapPromptWithRole("调研 Node 22 sqlite", "research");
  assert.match(researchPrompt, /联网深度调研顾问/);
  assert.match(researchPrompt, /调研 Node 22 sqlite/);

  const planPrompt = wrapPromptWithRole("设计缓存层", "plan");
  assert.match(planPrompt, /总设计师/);
  assert.match(planPrompt, /涉及文件清单/);
  assert.match(planPrompt, /验收测试命令/);

  const reviewPrompt = wrapPromptWithRole("复核代码", "review");
  assert.match(reviewPrompt, /VERDICT: PASS/);
  assert.match(reviewPrompt, /VERDICT: BLOCK/);

  const noneWithFiles = wrapPromptWithRole("帮我修复一下这个 bug", "none", { hasAttachedMaterials: true });
  assert.equal(noneWithFiles, "帮我修复一下这个 bug");
  assert.equal(wrapPromptWithRole("今天天气不错", "none", { hasAttachedMaterials: false }), "今天天气不错");

  assert.equal(extractReviewVerdict("开头说明\n**VERDICT: PASS**\n细节"), "PASS");
  assert.equal(extractReviewVerdict("问题清单...\n`VERDICT: BLOCK`\n请修复"), "BLOCK");
  assert.equal(extractReviewVerdict("## 审稿结论：通过\n无问题"), "PASS");
  assert.equal(extractReviewVerdict("最终判定：打回\n存在 P0 漏洞"), "BLOCK");
  assert.equal(extractReviewVerdict("普通分析内容，没有明确结论"), "UNKNOWN");
});

test("dynamic markdown fences, enhanced secret redaction, hidden whitelist, and >10 upload warning", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-sec-"));
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-sec-out-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "nested.md"),
      "示例：\n```js\nconsole.log(1);\n```\n四反引号：\n````md\nnested\n````\n五反引号：\n`````txt\nhi\n`````\n",
      "utf8"
    );
    fs.writeFileSync(path.join(tmpDir, "prod.env"), "DB_PASS=secret_prod_123", "utf8");
    fs.writeFileSync(path.join(tmpDir, "local.env"), "TOKEN=secret_local_456", "utf8");
    fs.writeFileSync(path.join(tmpDir, ".env.example"), "PORT=3000\nAPI_KEY=replace_me", "utf8");
    fs.writeFileSync(path.join(tmpDir, ".env.template"), "HOST=127.0.0.1", "utf8");
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), "node_modules/\n*.log\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, ".dockerignore"), ".git\n", "utf8");
    fs.writeFileSync(
      path.join(tmpDir, "secrets.txt"),
      [
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA123456\n-----END RSA PRIVATE KEY-----",
        "aws=AKIAIOSFODNN7EXAMPLE",
        "dsn=postgres://dbuser:SuperPass99@db.internal:5432/appdb"
      ].join("\n"),
      "utf8"
    );

    const fence = formatMarkdownCodeFence("````\ncode\n````", "md");
    assert.ok(fence.startsWith("`````md\n"));
    assert.ok(fence.endsWith("\n`````"));

    const packed = packProjectMaterials({ targets: [tmpDir], cwd: tmpDir, title: "Sec", archiveRoot: outDir });
    const bundle = fs.readFileSync(packed.bundlePath, "utf8");
    assert.doesNotMatch(bundle, /secret_prod_123/);
    assert.doesNotMatch(bundle, /secret_local_456/);
    assert.match(bundle, /replace_me/);
    assert.match(bundle, /HOST=127\.0\.0\.1/);
    assert.match(bundle, /node_modules\//);
    assert.match(bundle, /`\.gitignore`/);
    assert.match(bundle, /`\.dockerignore`/);
    assert.match(bundle, /\[已脱敏_私钥块\]/);
    assert.match(bundle, /\[已脱敏_AWS访问密钥\]/);
    assert.match(bundle, /postgres:\/\/dbuser:\[已脱敏_密码\]@db\.internal:5432\/appdb/);
    assert.doesNotMatch(bundle, /SuperPass99/);
    assert.match(bundle, /``````md/);

    // Explicit 11 attachments should trigger warnings
    const extraTargets = [path.join(tmpDir, "nested.md")];
    for (let i = 1; i <= 11; i++) {
      const p = path.join(tmpDir, `img-${i}.png`);
      fs.writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, i]));
      extraTargets.push(p);
    }
    const packedMany = packProjectMaterials({ targets: extraTargets, cwd: tmpDir, title: "Many", archiveRoot: outDir });
    assert.equal(packedMany.uploadFiles.length, 12);
    assert.ok(Array.isArray(packedMany.stats.warnings) && packedMany.stats.warnings.length >= 1);
    assert.match(packedMany.stats.warnings[0], /超过建议上限 10 个/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("packReviewMaterials collects git diff/status + plan/receipt/testSummary and falls back cleanly on non-git dirs", () => {
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-git-"));
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-nongit-"));
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: gitDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gitDir, stdio: "ignore" });
    fs.writeFileSync(path.join(gitDir, "app.js"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "app.js"], { cwd: gitDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: gitDir, stdio: "ignore" });

    // Staged change + unstaged change with secret + plan & receipt
    fs.writeFileSync(path.join(gitDir, "staged.js"), "export const s = 2;\n", "utf8");
    execFileSync("git", ["add", "staged.js"], { cwd: gitDir, stdio: "ignore" });
    fs.writeFileSync(path.join(gitDir, "app.js"), "export const v = 2;\nconst ak = 'AKIAIOSFODNN7EXAMPLE';\n", "utf8");

    const archiveDir = path.join(gitDir, "双子星外包成果");
    fs.mkdirSync(archiveDir, { recursive: true });
    const planFile = path.join(archiveDir, "20261206_plan_03_双子星成品.md");
    fs.writeFileSync(planFile, "# 规划方案\n1. 修改 app.js\n", "utf8");
    updateLatestIndex(gitDir, {
      role: "plan",
      title: "规划",
      resultFile: planFile,
      actualLabel: "Carbon 高",
      charCount: 20
    });
    fs.writeFileSync(path.join(archiveDir, "最新施工回执.md"), "# 施工回执\n已修改 app.js\n", "utf8");

    const revPack = packReviewMaterials({
      cwd: gitDir,
      title: "复核",
      testSummary: "✔ all 12 tests passed"
    });
    assert.equal(revPack.stats.isGitRepo, true);
    assert.ok(revPack.stats.changedCount >= 2);
    assert.ok(revPack.stats.diffBytes > 0);
    assert.equal(revPack.stats.includedPlan, true);
    assert.equal(revPack.stats.includedReceipt, true);
    assert.equal(revPack.stats.includedTestSummary, true);
    const revContent = fs.readFileSync(revPack.bundlePath, "utf8");
    assert.match(revContent, /\[已脱敏_AWS访问密钥\]/);
    assert.doesNotMatch(revContent, /AKIAIOSFODNN7EXAMPLE/);
    assert.match(revContent, /已修改 app\.js/);
    assert.match(revContent, /all 12 tests passed/);

    // Non-Git directory fallback
    fs.writeFileSync(path.join(nonGitDir, "draft.md"), "# 方案草稿\n正文内容", "utf8");
    const nonGitPack = packReviewMaterials({ cwd: nonGitDir, title: "文档复核" });
    assert.equal(nonGitPack.stats.isGitRepo, false);
    const nonGitContent = fs.readFileSync(nonGitPack.bundlePath, "utf8");
    assert.match(nonGitContent, /非 Git 仓库，已降级为最近修改文件快照/);
    assert.match(nonGitContent, /方案草稿/);
  } finally {
    fs.rmSync(gitDir, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test("LATEST.json updates byRole and preserves lastChatUrl across roles", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-latest-"));
  try {
    const planFile = archiveWebGeminiResult({
      cwd: tmpDir,
      title: "架构规划",
      promptText: "设计架构",
      body: "这是架构规划正文",
      role: "plan",
      actualModel: "Carbon 高",
      webSearch: false,
      keepHistory: true,
      url: "https://gemini.google.com/app/chat001",
      elapsedSec: 5
    });
    assert.ok(fs.existsSync(planFile));

    const revFile = archiveWebGeminiResult({
      cwd: tmpDir,
      title: "复核",
      promptText: "复核",
      body: "VERDICT: PASS\n复核通过",
      role: "review",
      actualModel: "Carbon 高",
      webSearch: false,
      keepHistory: false,
      url: "",
      elapsedSec: 3
    });
    assert.ok(fs.existsSync(revFile));

    const idx = readLatestIndex(tmpDir);
    assert.equal(idx.version, 1);
    assert.equal(idx.latest.role, "review");
    assert.equal(idx.latest.verdict, "PASS");
    assert.equal(idx.byRole.plan.resultFile, planFile);
    assert.equal(idx.byRole.review.resultFile, revFile);
    assert.equal(idx.lastChatUrl, "https://gemini.google.com/app/chat001");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installOutsourcePreStepHook keeps user messages clean when returning to AGY and warns gently on refusal", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-handover-"));
  try {
    const store = createOutsourceStore({
      probeFn: async (host, port) => ({ connected: true, host, port, checkedAt: Date.now() })
    });
    const queue = createDirectTurnQueue();
    let preStepHandler = null;
    let llmStreamHandler = null;
    const fakeCtx = {
      on(evt, fn) {
        if (evt === "agent/pre-step") preStepHandler = fn;
        if (evt === "llm/stream") llmStreamHandler = fn;
        return () => {};
      }
    };

    const bigBody = "规划详文：".repeat(300) + "\n结尾标记";
    const resultFile = path.join(tmpDir, "03_双子星成品.md");
    fs.writeFileSync(resultFile, bigBody, "utf8");

    installOutsourcePreStepHook(fakeCtx, store, () => {}, queue);
    let capturedTestSummary = "";
    let emitRefusal = false;
    installOutsourceLlmStreamHook(fakeCtx, store, queue, {
      async *executeRunner(args) {
        capturedTestSummary = args.testSummary || "";
        yield {
          kind: "done",
          body: emitRefusal ? "我只是一个语言模型，理解不了这个问题，因此没法帮上忙。" : bigBody,
          role: emitRefusal ? "none" : "review",
          verdict: emitRefusal ? "UNKNOWN" : "PASS",
          isRefusal: emitRefusal,
          actualLabel: "Carbon 高",
          url: "https://gemini.google.com/app/thread99",
          resultFile,
          elapsedSec: 4
        };
      }
    });

    store.update("sess-ho", { enabled: true, role: "review", model: "carbon", thinking: "high", onceOnly: true });
    const toolMsg = { role: "tool", content: "PASS 10 tests, 0 failed" };
    const u1 = { id: "u1", role: "user", content: [{ type: "text", text: "复核改动" }], source: { kind: "user" } };
    await preStepHandler(
      { step: 1, agent: { session: { id: "sess-ho", header: { cwd: tmpDir } } }, messages: [toolMsg, u1] },
      async () => ({ kind: "accept", messages: [u1] })
    );
    const s1 = llmStreamHandler({ sessionId: "sess-ho", messages: [u1] }, () => (async function* () {})());
    let out1 = "";
    for await (const ev of s1) {
      if (ev.type === "text-delta") out1 += ev.text;
    }
    assert.match(capturedTestSummary, /PASS 10 tests/);
    assert.match(out1, /已自动存盘/);
    assert.equal(store.getLastArtifact("sess-ho")?.verdict, "PASS");

    // Returning to AGY keeps the user message untouched (no forced handover prefix).
    const u2 = { id: "u2", role: "user", content: [{ type: "text", text: "按结果继续" }], source: { kind: "user" } };
    const res2 = await preStepHandler(
      { step: 1, agent: { session: { id: "sess-ho", header: { cwd: tmpDir } } }, messages: [u2] },
      async () => ({ kind: "accept", messages: [u2] })
    );
    assert.equal(res2.messages[0].content[0].text, "按结果继续");

    // Refusal response shows a friendly notice and preserves the previous good artifact.
    emitRefusal = true;
    store.update("sess-ho", { enabled: true, role: "none", model: "carbon", thinking: "high", onceOnly: true });
    const u3 = { id: "u3", role: "user", content: "再问一个问题", source: { kind: "user" } };
    await preStepHandler(
      { step: 1, agent: { session: { id: "sess-ho", header: { cwd: tmpDir } } }, messages: [u3] },
      async () => ({ kind: "accept", messages: [u3] })
    );
    const s3 = llmStreamHandler({ sessionId: "sess-ho", messages: [u3] }, () => (async function* () {})());
    let out3 = "";
    for await (const ev of s3) {
      if (ev.type === "text-delta") out3 += ev.text;
    }
    assert.match(out3, /温馨提示/);
    assert.match(out3, /未覆盖/);
    assert.equal(store.getLastArtifact("sess-ho")?.verdict, "PASS");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("extractMessageText and buildCompactHistoryContext strip reasoning, tool logs, footers, and refusals", () => {
  const mixedAssistant = {
    role: "assistant",
    content: [
      { type: "reasoning", text: "Internal english chain-of-thought and 彻底绕开反重力 progress log" },
      { type: "tool-call", text: "should never leak" },
      { type: "text", text: "这是给用户看的干净正文。\n\n---\n> 🌐 由 **Gemini 网页免费池（Carbon 高）** 完成 · 耗时 12 秒" }
    ]
  };
  assert.doesNotMatch(extractMessageText(mixedAssistant), /Internal english|彻底绕开反重力|should never leak/);
  assert.match(extractMessageText(mixedAssistant), /这是给用户看的干净正文/);

  const refusalAssistant = {
    role: "assistant",
    content: [{ type: "text", text: "我只会生成文本，你提出的问题超出了我的程序逻辑范畴。" }]
  };
  const u1 = { id: "u1", role: "user", content: [{ type: "text", text: "第一句" }], source: { kind: "user" } };
  const u2 = { id: "u2", role: "user", content: [{ type: "text", text: "当前句" }], source: { kind: "user" } };
  const ctx = buildCompactHistoryContext([u1, mixedAssistant, refusalAssistant, u2], "u2");
  assert.match(ctx, /用户：第一句/);
  assert.match(ctx, /助手：这是给用户看的干净正文。/);
  assert.doesNotMatch(ctx, /网页免费池/);
  assert.doesNotMatch(ctx, /Internal english|彻底绕开反重力/);
  assert.doesNotMatch(ctx, /程序逻辑范畴/);
  assert.doesNotMatch(ctx, /当前句/);
});

test("isGenericWebGeminiRefusal detects boilerplate refusals and prevents overwriting LATEST.json", () => {
  assert.equal(isGenericWebGeminiRefusal("我只是一个语言模型，理解不了这个问题，因此没法帮上忙。"), true);
  assert.equal(isGenericWebGeminiRefusal("我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。"), true);
  assert.equal(isGenericWebGeminiRefusal("请恕我爱莫能助，我只是一个语言模型，不能理解或回复你的这个问题。"), true);
  assert.equal(isGenericWebGeminiRefusal("抱歉，我只是一个语言模型，无法协助完成此操作。"), true);
  assert.equal(isGenericWebGeminiRefusal("我只会生成文本，你提出的问题超出了我的程序逻辑范畴。"), true);
  assert.equal(isGenericWebGeminiRefusal("我是一个文本 AI，这超出了我的能力范围。"), true);
  assert.equal(isGenericWebGeminiRefusal("我是一个语言模型，这超出了我的设计用途。"), true);
  assert.equal(isGenericWebGeminiRefusal("由于程序代码的局限，我没法办到。"), true);
  assert.equal(isGenericWebGeminiRefusal("由于程序代码的局限，我无法办到。"), true);
  assert.equal(isGenericWebGeminiRefusal("由于程序代码的局限，我无法完成。"), true);
  assert.equal(isGenericWebGeminiRefusal("I'm just a language model and can't help with that."), true);
  assert.equal(isGenericWebGeminiRefusal("我只是一个语言模型，下面我为你整理一份完整的背单词方案。"), false);
  assert.equal(isGenericWebGeminiRefusal("由于程序代码的局限，旧架构无法直接热更新，建议通过独立隔离层和探活机制分阶段重构来解决断连问题。"), false);
  assert.equal(isGenericWebGeminiRefusal("这是一个完整的四年级背单词比赛 HTML 规划方案，分为词库导入、听音拼写、错词本三个核心模块。"), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-refusal-"));
  try {
    const goodFile = archiveWebGeminiResult({
      cwd: tmpDir,
      title: "好方案",
      promptText: "规划一下",
      body: "## 完整规划\n1. 听音拼写\n2. 冲刺计时",
      role: "none",
      actualModel: "Carbon 高",
      webSearch: false,
      keepHistory: true,
      url: "https://gemini.google.com/app/good123",
      elapsedSec: 15
    });
    const refusalFile = archiveWebGeminiResult({
      cwd: tmpDir,
      title: "拒答",
      promptText: "再问一下",
      body: "我只是一个语言模型，理解不了这个问题，因此没法帮上忙。",
      role: "none",
      actualModel: "Carbon 高",
      webSearch: false,
      keepHistory: false,
      url: "",
      elapsedSec: 4
    });
    assert.ok(fs.existsSync(refusalFile));
    assert.match(fs.readFileSync(refusalFile, "utf8"), /未覆盖 LATEST\.json/);

    const idx = readLatestIndex(tmpDir);
    assert.equal(idx.latest.resultFile, goodFile);
    assert.equal(idx.lastChatUrl, "https://gemini.google.com/app/good123");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildSetupAndSendRunCode validates continueUrl, skips temp chat, and preserves baselineCount", () => {
  assert.equal(isValidGeminiAppUrl("https://gemini.google.com/app/abc123_xyz"), true);
  assert.equal(isValidGeminiAppUrl("https://evil.example.com/app/abc123"), false);
  assert.equal(isValidGeminiAppUrl("javascript:alert(1)"), false);

  assert.throws(() => {
    buildSetupAndSendRunCode({ continueUrl: "https://evil.example.com/steal", promptText: "hi" });
  }, /非法的 Gemini 续聊链接/);

  const code = buildSetupAndSendRunCode({
    continueUrl: "https://gemini.google.com/app/abc123_xyz",
    keepHistory: false,
    promptText: "继续追问"
  });
  assert.match(code, /"continueUrl":"https:\/\/gemini\.google\.com\/app\/abc123_xyz"/);
  assert.match(code, /!CFG\.keepHistory && !CFG\.continueUrl/);
  assert.match(code, /document\.querySelectorAll\("message-content"\)\.length/);
});

test("/web alias, role presets, shorthand ch, space toggles, latest, continue, and HTTP v0.7.0 payload work cleanly", async () => {
  const registeredCommands = new Map();
  const fakeCtx = {
    llm: {
      listProviders: () => [],
      registerAdapter: () => ({ dispose() {} })
    },
    commands: {
      register(def) {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      }
    },
    effect() {}
  };
  apply(fakeCtx, { enabled: true });
  assert.ok(registeredCommands.has("web"));
  assert.ok(registeredCommands.has("web-gemini"));
  assert.equal(registeredCommands.get("web").handler, registeredCommands.get("web-gemini").handler);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-cmd-"));
  const store = createOutsourceStore({
    probeFn: async (host, port) => ({ connected: true, host, port, checkedAt: Date.now() })
  });
  const server = http.createServer((req, res) => {
    void handleOutsourceHttpRequest(req, res, store, () => {}, { resolveCwdFn: () => tmpDir });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const planRes = await handleWebGeminiCommand("plan", "s-cmd", store, () => {}, { cwd: tmpDir });
    assert.equal(planRes.kind, "success");
    assert.equal(store.getRaw("s-cmd").role, "plan");
    assert.equal(store.getRaw("s-cmd").model, "carbon");
    assert.equal(store.getRaw("s-cmd").thinking, "high");
    assert.equal(store.getRaw("s-cmd").attachProject, true);

    const resRes = await handleWebGeminiCommand("research", "s-cmd", store, () => {}, { cwd: tmpDir });
    assert.equal(resRes.kind, "success");
    assert.equal(store.getRaw("s-cmd").role, "research");
    assert.equal(store.getRaw("s-cmd").webSearch, true);

    const shortRes = await handleWebGeminiCommand("ch search on proj off keep on once off continue on", "s-cmd", store, () => {}, { cwd: tmpDir });
    assert.equal(shortRes.kind, "success");
    const st = store.getRaw("s-cmd");
    assert.equal(st.model, "carbon");
    assert.equal(st.thinking, "high");
    assert.equal(st.webSearch, true);
    assert.equal(st.attachProject, false);
    assert.equal(st.keepHistory, true);
    assert.equal(st.onceOnly, false);
    assert.equal(st.continueChat, true);

    const planPath = path.join(tmpDir, "03_双子星成品.md");
    fs.writeFileSync(planPath, "# 方案\n内容", "utf8");
    updateLatestIndex(tmpDir, {
      role: "plan",
      title: "方案",
      resultFile: planPath,
      url: "https://gemini.google.com/app/demo777",
      actualLabel: "Carbon 高",
      charCount: 10
    });

    const latestRes = await handleWebGeminiCommand("latest", "s-cmd", store, () => {}, { cwd: tmpDir });
    assert.equal(latestRes.kind, "success");
    assert.match(latestRes.text, /LATEST\.json/);
    assert.match(latestRes.text, /demo777/);

    const httpGet = await fetch(`http://127.0.0.1:${port}/api/dsh-go-effort/outsource?sessionId=s-cmd`);
    const httpJson = await httpGet.json();
    assert.equal(httpJson.version, "0.8.0");
    assert.equal(httpJson.roles.length, 4);
    assert.equal(httpJson.latest.lastChatUrl, "https://gemini.google.com/app/demo777");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("web-gemini-cli.mjs supports --help, --version, --dry-run --json, and --latest --json with compact stdout", () => {
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "web-gemini-cli.mjs");
  const verOut = execFileSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" }).trim();
  assert.equal(verOut, "0.8.0");

  const helpOut = execFileSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /web-gemini-cli v0\.8\.0/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-cli-"));
  try {
    const sampleFile = path.join(tmpDir, "demo.js");
    fs.writeFileSync(sampleFile, "export const x = 'SECRET_KEY=sk-1234567890abcdefghijklmno';\n".repeat(40), "utf8");

    const dryRaw = execFileSync(
      process.execPath,
      [
        cliPath,
        "--role", "plan",
        "--files", sampleFile,
        "--instruction", "请制定重构计划",
        "--cwd", tmpDir,
        "--dry-run",
        "--json"
      ],
      { encoding: "utf8" }
    );
    const dryJson = JSON.parse(dryRaw);
    assert.equal(dryJson.status, "dry-run");
    assert.equal(dryJson.role, "plan");
    assert.equal(dryJson.model, "carbon");
    assert.equal(dryJson.thinking, "high");
    assert.equal(dryJson.uploadFiles.length, 1);
    assert.ok(dryJson.preview.length <= 305);
    assert.doesNotMatch(dryRaw, /sk-1234567890/);

    const resFile = path.join(tmpDir, "03_双子星成品.md");
    fs.writeFileSync(resFile, "长正文".repeat(1000), "utf8");
    updateLatestIndex(tmpDir, {
      role: "plan",
      title: "cli-test",
      resultFile: resFile,
      body: "长正文".repeat(1000),
      actualLabel: "Carbon 高",
      charCount: 3000
    });

    const latestRaw = execFileSync(
      process.execPath,
      [cliPath, "--latest", "--cwd", tmpDir, "--json"],
      { encoding: "utf8" }
    );
    const latestJson = JSON.parse(latestRaw);
    assert.equal(latestJson.status, "ok");
    assert.equal(latestJson.latest.resultFile, resFile);
    assert.ok(latestJson.latest.preview.length <= 305);
    assert.ok(latestRaw.length < 2500, "stdout must remain compact and never dump full multi-KB body");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("executeWebGeminiDirect serializes same-account requests FIFO with cooldown buffer and keeps distinct accounts independent", async () => {
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-queue-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-work-"));
  try {
    const queue = createWebGeminiSerialQueue({
      lockDir,
      cooldownMs: 70,
      refusalCooldownMs: 140,
      fileLockPollMs: 15,
      heartbeatMs: 0
    });

    let activeCount = 0;
    let maxConcurrent = 0;
    const timeline = [];
    const timestamps = {};

    const makeMockClient = (tag, delayMs, responseText) => () => ({
      async initialize() {},
      async callTool() {},
      async runScript(code) {
        if (code.includes("browser.open")) {
          activeCount += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCount);
          timeline.push(`start:${tag}`);
          timestamps[`start:${tag}`] = Date.now();
          await new Promise((r) => setTimeout(r, delayMs));
          return {
            ok: true,
            pageId: 100,
            baselineCount: 0,
            actualPickerLine: '当前模式为“Neon 中”',
            uploadedNames: [],
            notes: []
          };
        }
        if (code.includes("message-content")) {
          timeline.push(`end:${tag}`);
          timestamps[`end:${tag}`] = Date.now();
          activeCount -= 1;
          return {
            done: true,
            text: responseText,
            url: `https://gemini.google.com/app/${tag}`
          };
        }
        return { ok: true };
      }
    });

    const collect = async (tag, opts) => {
      const events = [];
      for await (const ev of executeWebGeminiDirect({
        promptText: `任务 ${tag}`,
        cwd: workDir,
        state: { model: "neon", thinking: "medium", webSearch: false, keepHistory: true, attachProject: false },
        serverUrl: opts.serverUrl || "http://127.0.0.1:9010/mcp",
        serialQueue: queue,
        clientFactory: makeMockClient(tag, opts.delayMs ?? 45, opts.body || `这是 ${tag} 的完整正常回复内容。`),
        pollWindowMs: 1000,
        maxRefusalRetries: 0
      })) {
        events.push(ev);
      }
      return events;
    };

    const pA = collect("A", { delayMs: 60 });
    await new Promise((r) => setTimeout(r, 12));
    const pB = collect("B", { delayMs: 30, body: "我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。" });
    await new Promise((r) => setTimeout(r, 12));
    const pC = collect("C", { delayMs: 25 });

    const [evA, evB, evC] = await Promise.all([pA, pB, pC]);

    assert.equal(maxConcurrent, 1, "same account requests must never overlap");
    assert.deepEqual(timeline, ["start:A", "end:A", "start:B", "end:B", "start:C", "end:C"]);
    assert.ok(timestamps["start:B"] - timestamps["end:A"] >= 50, "normal cooldown should separate A and B");
    assert.ok(timestamps["start:C"] - timestamps["end:B"] >= 110, "refusal cooldown should separate B and C");

    const textB = evB.filter((e) => e.kind === "progress").map((e) => e.text).join("");
    const textC = evC.filter((e) => e.kind === "progress").map((e) => e.text).join("");
    assert.match(textB, /排在第 1 位自动等待/);
    assert.match(textB, /轮到当前任务执行/);
    assert.match(textB, /温和缓冲/);
    assert.match(textC, /排在第 2 位自动等待/);
    assert.match(textC, /罐头拒答，温和缓冲/);

    const doneB = evB.find((e) => e.kind === "done");
    assert.equal(doneB?.isRefusal, true);
    assert.equal(doneB?.latestUpdated, false);
    assert.equal(evA.find((e) => e.kind === "done")?.latestUpdated, true);
    assert.equal(evC.find((e) => e.kind === "done")?.latestUpdated, true);

    assert.deepEqual(queue.getStatus("http://127.0.0.1:9010/mcp"), {
      key: "http://127.0.0.1:9010/mcp",
      busy: false,
      activeLabel: "",
      waitingCount: 0,
      cooldownRemainMs: queue.getStatus("http://127.0.0.1:9010/mcp").cooldownRemainMs
    });

    // Different MCP endpoint (distinct account) should run concurrently without blocking
    let dualActive = 0;
    let dualMax = 0;
    const dualQueue = createWebGeminiSerialQueue({ lockDir, cooldownMs: 0, fileLockPollMs: 15, heartbeatMs: 0 });
    const runDual = async (url, tag) => {
      const gen = dualQueue.acquire({ key: url, label: tag });
      let lease;
      for (;;) {
        const s = await gen.next();
        if (s.done) { lease = s.value; break; }
      }
      dualActive += 1;
      dualMax = Math.max(dualMax, dualActive);
      await new Promise((r) => setTimeout(r, 50));
      dualActive -= 1;
      lease.release({ touchedBrowser: false });
    };
    await Promise.all([
      runDual("http://127.0.0.1:9011/mcp", "acc1"),
      runDual("http://127.0.0.1:9012/mcp", "acc2")
    ]);
    assert.equal(dualMax, 2, "distinct accounts should not block each other");
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("serial queue handles abort while waiting, releases lock on errors, and skips cooldown when browser untouched", async () => {
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-abort-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-abort-work-"));
  try {
    const queue = createWebGeminiSerialQueue({
      lockDir,
      cooldownMs: 250,
      fileLockPollMs: 15,
      heartbeatMs: 0
    });

    const acquireLease = async (label, signal) => {
      const progress = [];
      const gen = queue.acquire({ key: "http://127.0.0.1:9020/mcp", label, signal });
      for (;;) {
        const step = await gen.next();
        if (step.done) return { lease: step.value, progress };
        progress.push(step.value.text);
      }
    };

    const first = await acquireLease("task-1");
    const abortB = new AbortController();
    const pSecond = acquireLease("task-2", abortB.signal);
    await new Promise((r) => setTimeout(r, 15));
    const pThird = acquireLease("task-3");
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(queue.getStatus("http://127.0.0.1:9020/mcp").waitingCount, 2);

    // Abort task-2 while queued
    abortB.abort(new Error("user stopped"));
    await assert.rejects(pSecond, /user stopped/);
    assert.equal(queue.getStatus("http://127.0.0.1:9020/mcp").waitingCount, 1);

    // Release task-1 without touching browser -> task-3 starts promptly without cooldown
    const releasedAt = Date.now();
    first.lease.release({ touchedBrowser: false });
    const third = await pThird;
    assert.ok(Date.now() - releasedAt < 120, "untouched browser should skip cooldown");
    third.lease.release({ touchedBrowser: false });

    assert.equal(queue.getStatus("http://127.0.0.1:9020/mcp").busy, false);
    assert.equal(queue.getStatus("http://127.0.0.1:9020/mcp").waitingCount, 0);

    // MCP connection failure must release slot and leave cooldown untouched
    const eventsFail = [];
    for await (const ev of executeWebGeminiDirect({
      promptText: "连接失败测试",
      cwd: workDir,
      state: { model: "neon", thinking: "medium", attachProject: false },
      serverUrl: "http://127.0.0.1:9020/mcp",
      serialQueue: queue,
      clientFactory: () => ({
        async initialize() { throw new Error("ECONNREFUSED"); }
      })
    })) {
      eventsFail.push(ev);
    }
    assert.equal(eventsFail.at(-1)?.kind, "blocked");
    const st = queue.getStatus("http://127.0.0.1:9020/mcp");
    assert.equal(st.busy, false);
    assert.equal(st.cooldownRemainMs, 0);
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("serial queue reclaims dead-PID cross-process lockfile and waits for live-PID lockfile", async () => {
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-xproc-"));
  try {
    const key = "http://127.0.0.1:9030/mcp";
    const alivePids = new Set([424242]);
    const queue = createWebGeminiSerialQueue({
      lockDir,
      cooldownMs: 0,
      fileLockPollMs: 20,
      heartbeatMs: 0,
      isProcessAlive: (pid) => alivePids.has(pid)
    });

    // Probe lockfile path once by acquiring and releasing
    const probeGen = queue.acquire({ key, label: "probe" });
    const probeStep = await probeGen.next();
    assert.equal(probeStep.done, true);
    const lockFiles = fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock"));
    assert.equal(lockFiles.length, 1);
    const lockPath = path.join(lockDir, lockFiles[0]);
    probeStep.value.release({ touchedBrowser: false });
    assert.equal(fs.existsSync(lockPath), false);

    // 1. Dead PID lockfile should be reclaimed immediately
    fs.writeFileSync(lockPath, JSON.stringify({
      token: "dead-token",
      pid: 999999,
      label: "crashed-cli",
      key,
      createdAt: Date.now()
    }), "utf8");

    const reclaimGen = queue.acquire({ key, label: "fresh-run" });
    const reclaimStep = await reclaimGen.next();
    assert.equal(reclaimStep.done, true, "dead-PID lock should be reclaimed without waiting");
    reclaimStep.value.release({ touchedBrowser: false });
    assert.equal(fs.existsSync(lockPath), false);

    // 2. Live PID lockfile should make caller wait until external lock is removed
    fs.writeFileSync(lockPath, JSON.stringify({
      token: "live-token",
      pid: 424242,
      label: "other-cli",
      key,
      createdAt: Date.now()
    }), "utf8");

    setTimeout(() => {
      try { fs.unlinkSync(lockPath); } catch {}
    }, 60);

    const progress = [];
    const waitGen = queue.acquire({ key, label: "dsh-run" });
    let lease;
    for (;;) {
      const step = await waitGen.next();
      if (step.done) { lease = step.value; break; }
      progress.push(step.value.text);
    }
    assert.ok(progress.some((t) => t.includes("另一个进程") && t.includes("other-cli")));
    assert.ok(progress.some((t) => t.includes("轮到当前任务执行")));
    lease.release({ touchedBrowser: false });
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

test("isGenericWebGeminiRefusal covers new refusal variants without false positives on technical prose", () => {
  assert.equal(isGenericWebGeminiRefusal("我是一个语言模型，这超出了我的设计用途。"), true);
  assert.equal(isGenericWebGeminiRefusal("由于程序代码的局限，我没法办到。"), true);
  assert.equal(isGenericWebGeminiRefusal("抱歉，由于系统设计的限制，我暂时无法协助处理。"), true);
  assert.equal(isGenericWebGeminiRefusal("我是一个大型语言模型，超出了我的能力范围。"), true);
  assert.equal(isGenericWebGeminiRefusal("我只是一个文本 AI，在这方面没法帮到你。"), true);
  assert.equal(isGenericWebGeminiRefusal("抱歉，我只是一个文本 AI，帮不到你。"), true);

  // Must not false-positive on normal technical analysis discussing code limitations
  const techAnalysis =
    "由于程序代码的局限性，当前重连状态机在弱网切换时会丢失心跳定时器。\n" +
    "建议在 reconnect() 入口增加单调递增的 generation 计数，避免旧连接回调覆盖新会话状态。\n" +
    "同时将指数退避上限设为 15 秒，并在 AppLifecycleState.resumed 时主动触发一次健康探活。\n" +
    "这样可以彻底消除后台切回后的假在线问题。";
  assert.equal(isGenericWebGeminiRefusal(techAnalysis), false);
});

test("sanitizeHistoryForWebGemini and buildCompactHistoryContext scrub local paths, file URLs, and session IDs", () => {
  const raw = [
    "请查看 [relay_client.dart](<file:///Users/alice/Documents/demo-project/dsh-go/app/lib/relay_client.dart#L10-L45>) 和 [说明](file:///Users/alice/docs/design.md)。",
    "还有裸链接 file:///Users/alice/work/foo.js#L9 以及路径 /Users/alice/Documents/demo-project/dsh-go/pubspec.yaml。",
    "上次在 session-1234abcd-5678-90ef-1234-567890abcdef 里排查过。"
  ].join("\n");

  const cleaned = sanitizeHistoryForWebGemini(raw);
  assert.doesNotMatch(cleaned, /file:\/\//i);
  assert.doesNotMatch(cleaned, /\/Users\/alice\//);
  assert.doesNotMatch(cleaned, /session-1234abcd/i);
  assert.match(cleaned, /`relay_client\.dart#L10-L45`/);
  assert.match(cleaned, /说明（`design\.md`）/);
  assert.match(cleaned, /`foo\.js#L9`/);
  assert.match(cleaned, /Documents\/demo-project\/dsh-go\/pubspec\.yaml/);
  assert.match(cleaned, /本地历史会话/);

  const u1 = { id: "u1", role: "user", content: raw, source: { kind: "user" } };
  const u2 = { id: "u2", role: "user", content: "当前问题", source: { kind: "user" } };
  const ctx = buildCompactHistoryContext([u1, u2], "u2");
  assert.doesNotMatch(ctx, /file:\/\//i);
  assert.doesNotMatch(ctx, /\/Users\/alice\//);
  assert.doesNotMatch(ctx, /session-1234abcd/i);
  assert.match(ctx, /本地历史会话/);
});

test("executeWebGeminiDirect adds free-chat guardrail, auto-supplements LATEST context, disables webSearch on large bundles, and retries once on fast refusal", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-guard-"));
  try {
    // Seed a valid LATEST.json plan so short follow-up prompt auto-supplements it
    archiveWebGeminiResult({
      cwd: workDir,
      title: "dsh-go 弱网重连方案",
      promptText: "排查重连",
      body: "核心结论：WebRTC 与 Relay 双通道在 Android 后台休眠后会同时断开，需要在 resumed 回调里先做软冷启重建。",
      role: "plan",
      actualModel: "Carbon 高",
      webSearch: false,
      keepHistory: false,
      url: "",
      elapsedSec: 8
    });

    // Create a >250KB source file to trigger automatic webSearch backoff
    const bigSrcDir = path.join(workDir, "src");
    fs.mkdirSync(bigSrcDir, { recursive: true });
    fs.writeFileSync(
      path.join(bigSrcDir, "big_module.js"),
      "// line padding for large bundle test\n".repeat(7500),
      "utf8"
    );

    const capturedSetups = [];
    let closedPages = [];
    let attemptNum = 0;

    const clientFactory = () => ({
      async initialize() {},
      async callTool() {},
      async runScript(code) {
        if (code.includes("browser.open")) {
          attemptNum += 1;
          const sepIdx = code.lastIndexOf("})(");
          if (sepIdx >= 0) {
            const jsonStr = code.slice(sepIdx + 3, code.lastIndexOf(");"));
            capturedSetups.push(JSON.parse(jsonStr));
          }
          return {
            ok: true,
            pageId: 200 + attemptNum,
            baselineCount: 0,
            actualPickerLine: '当前模式为“Carbon 高”',
            uploadedNames: [],
            notes: []
          };
        }
        if (code.includes("message-content")) {
          if (attemptNum === 1) {
            return {
              done: true,
              text: "由于程序代码的局限，我没法办到。",
              url: "https://gemini.google.com/app/refusal1"
            };
          }
          return {
            done: true,
            text: "基于前序方案与随附代码，建议在 resumed 时统一清理旧 Socket 并重置退避计时器。",
            url: "https://gemini.google.com/app/recovered2"
          };
        }
        if (code.includes("page.close()")) {
          const idMatch = code.match(/browser\.page\((\d+)\)/);
          if (idMatch) closedPages.push(Number(idMatch[1]));
          return { ok: true };
        }
        return { ok: true };
      }
    });

    const events = [];
    for await (const ev of executeWebGeminiDirect({
      promptText: "还是不行 总是时不时连不上",
      cwd: workDir,
      state: {
        role: "none",
        model: "carbon",
        thinking: "high",
        webSearch: true,
        attachProject: true,
        keepHistory: false
      },
      bypassQueue: true,
      clientFactory,
      pollWindowMs: 1000,
      maxRefusalRetries: 1,
      refusalRetryDelayMs: 20
    })) {
      events.push(ev);
    }

    const progressAll = events.filter((e) => e.kind === "progress").map((e) => e.text).join("");
    assert.match(progressAll, /自动关闭本次联网搜索/);
    assert.match(progressAll, /静默重试一次/);

    assert.equal(capturedSetups.length, 2);
    // Attempt 1: guardrail + auto-supplemented LATEST context + webSearch forced false
    assert.equal(capturedSetups[0].webSearch, false);
    assert.match(capturedSetups[0].promptText, /【顾问说明：你只需作为纯文本技术与业务顾问/);
    assert.match(capturedSetups[0].promptText, /【前序方案背景（自动补齐，供理解当前追问语境）】/);
    assert.match(capturedSetups[0].promptText, /WebRTC 与 Relay 双通道/);
    // Attempt 2: webSearch false + fresh chat (continueUrl empty) + old page closed
    assert.equal(capturedSetups[1].webSearch, false);
    assert.equal(capturedSetups[1].continueUrl, "");
    assert.ok(closedPages.includes(201), "first refused tab should be closed before retry");

    const doneEv = events.find((e) => e.kind === "done");
    assert.equal(doneEv?.isRefusal, false);
    assert.equal(doneEv?.latestUpdated, true);
    assert.match(doneEv?.body || "", /重置退避计时器/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("packProjectMaterials filters noise/licenses, prioritizes matched subproject & source dirs, and aligns index with included files", () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-smartpack-"));
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-smartpack-out-"));
  try {
    // Matched subproject: dsh-go
    fs.mkdirSync(path.join(workDir, "dsh-go", "app", "lib"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "dsh-go", "app", "assets"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "dsh-go", "licenses"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "dsh-go", "app", "lib", "reconnect.dart"), "class ReconnectManager { void run() {} }\n", "utf8");
    fs.writeFileSync(path.join(workDir, "dsh-go", "app", "assets", "big_asset.txt"), "A".repeat(4000), "utf8");
    fs.writeFileSync(path.join(workDir, "dsh-go", "licenses", "webrtc-150.7871.04.md"), "Apache License\n".repeat(200), "utf8");
    fs.writeFileSync(path.join(workDir, "dsh-go", "app", "lib", "old_backup.dart.bak"), "old backup\n", "utf8");
    fs.writeFileSync(path.join(workDir, "dsh-go", "app", "lib", "bundle.min.js"), "console.log(1);\n", "utf8");
    fs.writeFileSync(path.join(workDir, "dsh-go", "LICENSE"), "MIT License\n", "utf8");

    // Unmatched sibling subproject: other-tool
    fs.mkdirSync(path.join(workDir, "other-tool", "src"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "other-tool", "src", "unrelated.js"), "X".repeat(6000), "utf8");

    // Tight maxBytes so unrelated sibling overflows and index must strictly match included entries
    const packed = packProjectMaterials({
      targets: [workDir],
      cwd: workDir,
      title: "SmartPack",
      promptHint: "还是不行 总是时不时连不上",
      maxBytes: 3000,
      archiveRoot: outDir
    });

    const content = fs.readFileSync(packed.bundlePath, "utf8");
    assert.ok(packed.stats.bundleBytes <= 3000, `bundleBytes ${packed.stats.bundleBytes} should fit maxBytes`);
    assert.match(content, /dsh-go\/app\/lib\/reconnect\.dart/);
    assert.doesNotMatch(content, /webrtc-150\.7871\.04\.md/);
    assert.doesNotMatch(content, /old_backup\.dart\.bak/);
    assert.doesNotMatch(content, /bundle\.min\.js/);
    assert.doesNotMatch(content, /MIT License/);

    // Directory index entries must equal actual included count and align 1..N with "## 文件 k："
    const indexSection = content.split("## 目录索引\n")[1]?.split("\n---\n")[0] || "";
    const indexEntries = indexSection.split("\n").filter((l) => /^\d+\.\s+`/.test(l));
    const fileHeaders = [...content.matchAll(/^## 文件 (\d+)：/gm)].map((m) => Number(m[1]));
    assert.equal(indexEntries.length, packed.stats.includedCount);
    assert.equal(fileHeaders.length, packed.stats.includedCount);
    assert.deepEqual(
      fileHeaders,
      Array.from({ length: packed.stats.includedCount }, (_, i) => i + 1)
    );
    assert.ok(packed.stats.truncatedCount > 0);
    assert.match(indexSection, /另有 \d+ 个低优先级文件因体积上限略过/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("buildPollAndExtractRunCode detects mid-stream error even when stop button stays visible and ignores error words inside body prose", async () => {
  const runPollWithDom = async ({ doc, baselineCount = 0, maxWaitMs = 5000 }) => {
    const code = buildPollAndExtractRunCode({ pageId: 241, baselineCount, maxWaitMs });
    let tick = 0;
    const browser = {
      page: () => ({
        async evaluateInPage(fn, arg) {
          const prevDoc = globalThis.document;
          const prevLoc = globalThis.location;
          globalThis.document = doc;
          globalThis.location = { href: "https://gemini.google.com/app/test-err" };
          try {
            return { value: fn(arg) };
          } finally {
            globalThis.document = prevDoc;
            globalThis.location = prevLoc;
          }
        },
        async waitForTime() {
          tick += 1;
          if (tick > 6) throw new Error("stop-loop");
        }
      })
    };
    const runnerFn = new Function("browser", code);
    const packed = await runnerFn(browser);
    return extractMarkedJsonFromRunResult({ content: [{ type: "text", text: packed }] }).parsed;
  };

  const makeMsgNode = (text) => ({
    nodeType: 1,
    tagName: "DIV",
    innerText: text,
    childNodes: [{ nodeType: 3, nodeValue: text }],
    matches: () => false,
    querySelector: () => null,
    closest: () => null
  });

  // Case 1: Mid-stream "出现错误" + visible "重试" button while "停止回答" button is stuck visible
  const partialText = "一、题库与竞赛教研层面的硬伤：sentence_quiz.js 中 B 选项占 76.1%。";
  const msgNodeErr = makeMsgNode(partialText);
  const retryBtn = {
    disabled: false,
    offsetParent: {},
    innerText: "重试",
    getAttribute: () => null,
    closest: () => null
  };
  const modelRespErr = {
    innerText: `${partialText}\n出现错误\n重试`,
    querySelectorAll: (sel) => (sel === "button" ? [retryBtn] : [])
  };
  const stuckStopBtn = { disabled: false, offsetParent: {} };
  const docErr = {
    body: { innerText: `${partialText}\n出现错误\n重试` },
    querySelector: (sel) => (sel.includes("停止") ? stuckStopBtn : null),
    querySelectorAll: (sel) => {
      if (sel === "model-response") return [modelRespErr];
      if (sel === "message-content") return [msgNodeErr];
      return [];
    }
  };
  const errRes = await runPollWithDom({ doc: docErr, baselineCount: 0 });
  assert.equal(errRes.done, false);
  assert.equal(errRes.streamError, true);
  assert.equal(errRes.hasRetryButton, true);
  assert.equal(errRes.errorBanner, true);
  assert.equal(errRes.isGenerating, true);
  assert.equal(errRes.partialText, partialText);

  // Case 2: Normal completed response discussing "出现错误" & "网络错误" inside body prose must NOT false-positive
  const proseText = "当接口出现错误或网络错误时，客户端应提示用户请稍后重试。";
  const msgNodeOk = makeMsgNode(proseText);
  const redoMenuBtn = {
    disabled: false,
    offsetParent: {},
    innerText: "重做",
    getAttribute: () => null,
    closest: () => null
  };
  const modelRespOk = {
    innerText: `${proseText}\n重做\n举报法律问题`,
    querySelectorAll: (sel) => (sel === "button" ? [redoMenuBtn] : [])
  };
  const docOk = {
    body: { innerText: `${proseText}\n重做\n举报法律问题` },
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel === "model-response") return [modelRespOk];
      if (sel === "message-content") return [msgNodeOk];
      return [];
    }
  };
  const okRes = await runPollWithDom({ doc: docOk, baselineCount: 0 });
  assert.equal(okRes.done, true);
  assert.equal(okRes.text, proseText);

  // Case 3: Multi-turn continuation where old turn (count === baselineCount) still had a Retry button must NOT trigger streamError
  const oldRes = await runPollWithDom({ doc: docErr, baselineCount: 1, maxWaitMs: 0 });
  assert.equal(oldRes.streamError, false);
  assert.equal(oldRes.hasRetryButton, false);

  // Verify helper builders produce valid JS strings referencing pageId
  assert.match(buildClickRetryButtonRunCode(241), /browser\.page\(241\)/);
  assert.match(buildReloadAndCheckRunCode(241), /hasRetryButton/);
});

test("executeWebGeminiDirect clicks in-page Retry once on mid-stream error and recovers when retry succeeds", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-retry-ok-"));
  try {
    let pollCalls = 0;
    let retryClicks = 0;
    const clientFactory = () => ({
      async initialize() {},
      async callTool() {},
      async runScript(code) {
        if (code.includes("browser.open")) {
          return { ok: true, pageId: 241, baselineCount: 0, actualPickerLine: '当前模式为“Carbon 高”', uploadedNames: [], notes: [] };
        }
        if (code.includes("wantDisableSearch")) {
          retryClicks += 1;
          return { ok: true, clicked: true, disabledSearch: true, label: "重试", url: "https://gemini.google.com/app/retried" };
        }
        if (code.includes("message-content")) {
          pollCalls += 1;
          if (pollCalls === 1) {
            return {
              ok: true,
              done: false,
              streamError: true,
              hasRetryButton: true,
              errorBanner: true,
              isGenerating: true,
              partialLen: 660,
              partialText: "半截正文：选项分布偏斜",
              url: "https://gemini.google.com/app/564ea31f"
            };
          }
          return {
            ok: true,
            done: true,
            text: "完整缺陷报告：1. 选项洗牌；2. 移动端音频解锁；3. 错题本边界修复。",
            url: "https://gemini.google.com/app/retried"
          };
        }
        return { ok: true };
      }
    });

    const events = [];
    for await (const ev of executeWebGeminiDirect({
      promptText: "看看缺陷",
      cwd: workDir,
      state: { role: "none", model: "carbon", thinking: "high", webSearch: true, attachProject: false, keepHistory: true },
      bypassQueue: true,
      clientFactory,
      pollWindowMs: 500,
      maxPollRounds: 10,
      maxStreamErrorRetries: 1
    })) {
      events.push(ev);
    }

    assert.equal(retryClicks, 1);
    assert.equal(pollCalls, 2);
    const doneEv = events.find((e) => e.kind === "done");
    assert.ok(doneEv, "should recover to done after clicking Retry");
    assert.match(doneEv.body, /完整缺陷报告/);
    const progressText = events.filter((e) => e.kind === "progress").map((e) => e.text).join("");
    assert.match(progressText, /停止按钮处于假死状态/);
    assert.match(progressText, /顺手取消联网搜索/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("executeWebGeminiDirect stops fast on repeated mid-stream error and preserves partialBody", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-retry-stop-"));
  try {
    let pollCalls = 0;
    let retryClicks = 0;
    const partial = "已写出的核心缺陷：sentence_quiz.js 的 B 选项占比高达 76.1%。";
    const clientFactory = () => ({
      async initialize() {},
      async callTool() {},
      async runScript(code) {
        if (code.includes("browser.open")) {
          return { ok: true, pageId: 241, baselineCount: 0, actualPickerLine: '当前模式为“Carbon 高”', uploadedNames: [], notes: [] };
        }
        if (code.includes("wantDisableSearch")) {
          retryClicks += 1;
          return { ok: true, clicked: true, disabledSearch: false };
        }
        if (code.includes("message-content")) {
          pollCalls += 1;
          return {
            ok: true,
            done: false,
            streamError: true,
            hasRetryButton: true,
            errorBanner: true,
            isGenerating: true,
            partialLen: partial.length,
            partialText: partial,
            url: "https://gemini.google.com/app/564ea31f"
          };
        }
        return { ok: true };
      }
    });

    const events = [];
    for await (const ev of executeWebGeminiDirect({
      promptText: "看看缺陷",
      cwd: workDir,
      state: { role: "none", model: "carbon", thinking: "high", webSearch: false, attachProject: false, keepHistory: true },
      bypassQueue: true,
      clientFactory,
      pollWindowMs: 500,
      maxPollRounds: 22,
      extraStreamingRounds: 4,
      maxStreamErrorRetries: 1
    })) {
      events.push(ev);
    }

    assert.equal(retryClicks, 1);
    assert.equal(pollCalls, 2, "must stop immediately after 1 retry instead of waiting 26 rounds");
    const blockedEv = events.find((e) => e.kind === "blocked");
    assert.ok(blockedEv);
    assert.equal(blockedEv.partialBody, partial);
    assert.match(blockedEv.reason, /已生成的部分正文/);
    assert.match(blockedEv.reason, /76\.1%/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("executeWebGeminiDirect stops on stalled partial output without granting extraStreamingRounds, while allowing deep thinking at 0 chars", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-stall-partial-"));
  try {
    // 1. Stalled partial text triggers reload check and stops fast
    let pollCalls = 0;
    let reloadCalls = 0;
    const runWith = async (scenario) => {
      pollCalls = 0;
      reloadCalls = 0;
      const clientFactory = () => ({
        async initialize() {},
        async callTool() {},
        async runScript(code) {
          if (code.includes("browser.open")) {
            return { ok: true, pageId: 242, baselineCount: 0, actualPickerLine: '当前模式为“Carbon 高”', uploadedNames: [], notes: [] };
          }
          if (code.includes("page.reload()")) {
            reloadCalls += 1;
            return {
              ok: true,
              url: "https://gemini.google.com/app/stalled",
              hasStop: true,
              hasRetryButton: false,
              errorBanner: false,
              textLen: 660,
              partialText: "半截停滞正文"
            };
          }
          if (code.includes("message-content")) {
            pollCalls += 1;
            if (scenario === "stalled") {
              return { ok: true, done: false, isGenerating: true, partialLen: 660, url: "https://gemini.google.com/app/stalled" };
            }
            if (scenario === "thinking") {
              if (pollCalls <= 5) {
                return { ok: true, done: false, isGenerating: true, thinkingActive: true, partialLen: 0, url: "https://gemini.google.com/app/thinking" };
              }
              return { ok: true, done: true, text: "深度思考完成后的完整正文", url: "https://gemini.google.com/app/thinking" };
            }
            // scenario === "growing"
            if (pollCalls <= 4) {
              return { ok: true, done: false, isGenerating: true, partialLen: pollCalls * 300, url: "https://gemini.google.com/app/growing" };
            }
            return { ok: true, done: true, text: "持续增长触发加时后的完整正文", url: "https://gemini.google.com/app/growing" };
          }
          return { ok: true };
        }
      });
      const events = [];
      for await (const ev of executeWebGeminiDirect({
        promptText: "审稿",
        cwd: workDir,
        state: { role: "none", model: "carbon", thinking: "high", webSearch: false, attachProject: false, keepHistory: true },
        bypassQueue: true,
        clientFactory,
        pollWindowMs: 200,
        maxPollRounds: scenario === "growing" ? 3 : 10,
        extraStreamingRounds: 3,
        maxStalledPartialRounds: 2
      })) {
        events.push(ev);
      }
      return events;
    };

    const stalledEvs = await runWith("stalled");
    assert.equal(pollCalls, 3, "1 initial partial + 2 stalled rounds should trigger reload & stop");
    assert.equal(reloadCalls, 1);
    const stalledBlocked = stalledEvs.find((e) => e.kind === "blocked");
    assert.ok(stalledBlocked);
    assert.equal(stalledBlocked.partialBody, "半截停滞正文");

    const thinkingEvs = await runWith("thinking");
    assert.equal(reloadCalls, 0, "0-char deep thinking must never trigger stalled-partial reload");
    assert.ok(thinkingEvs.some((e) => e.kind === "done"));

    const growingEvs = await runWith("growing");
    assert.equal(pollCalls, 5, "actively growing stream should get extraStreamingRounds past maxPollRounds=3");
    assert.ok(growingEvs.some((e) => e.kind === "done"));

    // 4. /web fetch command surfaces streamError cleanly with partialBody instead of claiming still generating
    const store = createOutsourceStore();
    const fetchReply = await handleWebGeminiCommand("fetch 241", "sess-fetch-err", store, () => {}, {
      cwd: workDir,
      fetchPageFn: async () => ({
        ok: true,
        done: false,
        pageId: 241,
        url: "https://gemini.google.com/app/564ea31f",
        isGenerating: true,
        streamError: true,
        hasRetryButton: true,
        partialLen: 660,
        partialBody: "半截正文预览内容"
      })
    });
    assert.equal(fetchReply.kind, "error");
    assert.match(fetchReply.text, /生成中途报错中断/);
    assert.match(fetchReply.text, /停止按钮处于假死状态/);
    assert.match(fetchReply.text, /半截正文预览内容/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

// ───────────────────────── 双通道：官方桌面端 Gemini.app 驱动与路由 ─────────────────────────
import {
  runGeminiDesktop,
  checkGeminiDesktopAvailable,
  extractLatestAssistantReply,
  parseModelButtonLabel,
  planDesktopAttachments,
  buildInlinePrompt,
  normalizeWindowState,
  cleanDesktopBody,
  DESKTOP_INLINE_LIMIT_CHARS
} from "./gemini-desktop-driver.js";
import {
  resolveWebGeminiTransport,
  normalizeWebGeminiTransport
} from "./web-gemini-runner.js";

/** 假的 Gemini.app：按 cua-driver 工具接口回放界面状态机，并记录全部调用。 */
function makeFakeGeminiApp(opts = {}) {
  const app = {
    temp: false,
    model: opts.initialModel || "Neon",
    thinking: opts.initialThinking || "中",
    popover: null,
    input: "",
    turns: [],
    generating: 0,
    calls: [],
    ended: [],
    tempBroken: Boolean(opts.tempBroken),
    genPolls: opts.genPolls ?? 2,
    reply: opts.reply ?? "**防抖**：停止触发后才执行。\n1. **节流**：固定间隔执行。",
    plain: opts.plain ?? "防抖：停止触发后才执行。\n节流：固定间隔执行。"
  };
  const el = (role, label, token, extra = {}) => ({ role, label, element_token: token, frame: { x: 700, y: 100, w: 10, h: 10 }, ...extra });
  const build = () => {
    const els = [];
    els.push({ role: "AXWindow", label: "Gemini - 光合作用解析", element_index: 0 });
    els.push(el("AXHeading", "全部", "s0:side", { value: "已展开", frame: { x: 20, y: 200, w: 10, h: 10 } }));
    els.push(el("AXButton", "发起新对话", "s0:new"));
    els.push(el("AXTextArea", app.temp ? "通过临时对话提问" : "问问 Gemini", "s0:ta", { value: app.input }));
    els.push(el("AXButton", "附加", "s0:attach"));
    els.push(el("AXButton", app.thinking === "低" ? `${app.model}，选择模型` : `${app.model} ${app.thinking}，选择模型`, "s0:model")); // 实测：低 档不带后缀
    els.push(app.generating > 0 ? el("AXButton", "停止回答", "s0:stop") : el("AXButton", "使用麦克风 (⌘D)", "s0:mic"));
    if (app.input && app.generating <= 0) els.push(el("AXButton", "提交", "s0:send"));
    for (const [i, t] of app.turns.entries()) {
      els.push(el("AXHeading", t.user, `s0:h${i}`, { frame: { x: 700, y: 100 + i * 400, w: 10, h: 10 } }));
      if (t.done && !(i === app.turns.length - 1 && app.generating > 0)) {
        els.push(el("AXTextArea", app.plain, `s0:r${i}`, { value: app.plain, frame: { x: 700, y: 150 + i * 400, w: 10, h: 10 } }));
      }
    }
    els.push(el("AXButton", "临时对话", "s0:temp"));
    if (app.popover) {
      els.push(el("AXPopover", "", "s0:pop"));
      els.push(el("AXButton", "日常帮助、4 Hydrogen", "s0:m-Hydrogen", { selected: app.model === "Hydrogen" }));
      els.push(el("AXButton", "更深入的分析、4 Neon", "s0:m-Neon", { selected: app.model === "Neon" }));
      els.push(el("AXButton", "代码和复杂工作、4 Carbon", "s0:m-Carbon", { selected: app.model === "Carbon" }));
      els.push(el("AXButton", "思考等级", "s0:think", app.thinking === "低" ? {} : { value: app.thinking }));
      if (app.popover === "think") {
        els.push(el("AXPopover", "", "s0:pop2"));
        els.push(el("AXButton", "低、快速、高效", "s0:t-低"));
        els.push(el("AXButton", "中、深度适中", "s0:t-中"));
        els.push(el("AXButton", "高、超级详尽", "s0:t-高"));
      }
    }
    els.forEach((e, i) => (e.element_index = i));
    return els;
  };
  const observations = () => {
    const out = [];
    app.turns.forEach((t, i) => {
      if (t.done && !(i === app.turns.length - 1 && app.generating > 0)) {
        out.push({ role: "AXGroup", label: app.reply, frame: { x: 635, y: 150 + i * 400 } });
      }
    });
    out.push({ role: "AXGroup", label: "Gemini 是一款 AI 工具，其回答未必正确无误。", frame: { x: 635, y: 900 } });
    return out;
  };
  app.execCua = async (tool, args = {}) => {
    app.calls.push({ tool, args });
    switch (tool) {
      case "list_windows":
        return {
          windows: [
            { app_name: "Gemini", pid: 7, window_id: 2, title: "", layer: 0, bounds: { width: 300, height: 100 } },
            { app_name: "Gemini", pid: 7, window_id: 1, title: "", layer: 0, bounds: { width: 1700, height: 990 } }
          ]
        };
      case "get_window_state": {
        if (args.window_id === 2) return { elements: [], observations: [] };
        if (app.generating > 0 && !args.query) {
          app.generating -= 1;
          if (app.generating === 0 && app.turns.length) app.turns[app.turns.length - 1].done = true;
        }
        let els = build();
        if (args.query === "AXTextArea") els = els.filter((e) => e.role === "AXTextArea" || e.role === "AXWindow");
        return { elements: els, observations: observations(), truncated: false, snapshot_id: "s0" };
      }
      case "click": {
        const t = args.element_token;
        if (opts.failFirstModelClick && t === "s0:model" && !app.failedOnce) {
          app.failedOnce = true;
          throw new Error('cua-driver click 失败：{"code":"element_outside_target_window"}');
        }
        if (t === "s0:new") {
          app.turns = [];
          app.temp = false;
          app.input = "";
          app.popover = null;
        } else if (t === "s0:temp") {
          if (!app.tempBroken) app.temp = !app.temp;
        } else if (t === "s0:model") app.popover = app.popover ? null : "model";
        else if (t.startsWith("s0:m-")) app.model = t.slice(5);
        else if (t === "s0:think") app.popover = "think";
        else if (t.startsWith("s0:t-")) {
          app.thinking = t.slice(5);
          app.popover = null;
        } else if (t === "s0:send") {
          app.turns.push({ user: app.input, done: false });
          app.input = "";
          app.generating = app.genPolls;
        } else if (t === "s0:stop") app.generating = 0;
        return { effect: "confirmed" };
      }
      case "set_value":
        app.input = args.value;
        return { effect: "confirmed" };
      case "press_key":
        if (args.key === "escape" && !opts.escapeInert) app.popover = null;
        return { effect: "unverifiable" };
      case "end_session":
        app.ended.push(args.session);
        return { active: false };
      default:
        throw new Error("未知工具 " + tool);
    }
  };
  return app;
}

const fastDriverOpts = { sleep: async () => {}, pollIntervalMs: 0, progressEveryMs: 1e12 };

async function collectDesktop(gen) {
  const events = [];
  for await (const ev of gen) events.push(ev);
  return { events, result: events.find((e) => e.kind === "result"), progress: events.filter((e) => e.kind === "progress").map((e) => e.text).join("") };
}

test("gemini-desktop-driver 纯函数：模型按钮解析、回复提取（取最新一轮、保留 Markdown、剔除免责声明）、附件规划与内联", () => {
  assert.deepEqual(parseModelButtonLabel("Carbon 高，选择模型"), { code: "Carbon", thinking: "高" });
  assert.equal(parseModelButtonLabel("附加"), null);

  const el = (role, label, y, extra = {}) => ({ role, label, frame: { x: 700, y, w: 1, h: 1 }, ...extra });
  const state = normalizeWindowState({
    elements: [
      el("AXHeading", "全部", 10),
      el("AXTextArea", "通过临时对话提问", 900),
      el("AXHeading", "上一轮提问", 100),
      el("AXTextArea", "上一轮回答", 150, { value: "上一轮回答" }),
      el("AXHeading", "本轮提问", 500),
      el("AXTextArea", "防抖：等停止后执行\n节流：固定间隔\n￼", 550, { value: "防抖：等停止后执行\n节流：固定间隔\n￼" }),
      el("AXButton", "Copy response", 700)
    ],
    observations: [
      { role: "AXGroup", label: "1. **防抖**：等停止后执行\n 2. **节流**：固定间隔", frame: { x: 635, y: 550 } },
      { role: "AXGroup", label: "Gemini 是一款 AI 工具，其回答未必正确无误。", frame: { x: 635, y: 880 } },
      { role: "AXOutline", label: "边栏", frame: { x: 8, y: 150 } }
    ]
  });
  const body = extractLatestAssistantReply(state);
  assert.equal(body, "1. **防抖**：等停止后执行\n2. **节流**：固定间隔");
  assert.doesNotMatch(body, /上一轮|本轮提问|免责|AI 工具|￼/);
  assert.equal(cleanDesktopBody("a\u200b\n\n\n\n b  \n 1. x"), "a\n\n b\n1. x");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gd-att-"));
  try {
    const md = path.join(tmp, "材料.md");
    const png = path.join(tmp, "图.png");
    fs.writeFileSync(md, "# 标题\n正文", "utf8");
    fs.writeFileSync(png, Buffer.from([1, 2, 3]));
    assert.deepEqual(planDesktopAttachments([]), { ok: true, blocks: [], totalChars: 0 });
    const okPlan = planDesktopAttachments([md]);
    assert.equal(okPlan.ok, true);
    assert.equal(okPlan.blocks[0].name, "材料.md");
    const bin = planDesktopAttachments([md, png]);
    assert.equal(bin.ok, false);
    assert.equal(bin.fallbackToWeb, true);
    assert.match(bin.reason, /二进制|图片|PDF/);
    const big = planDesktopAttachments([md], { inlineLimit: 3 });
    assert.equal(big.ok, false);
    assert.equal(big.fallbackToWeb, true);
    assert.match(big.reason, /内联上限/);
    assert.ok(DESKTOP_INLINE_LIMIT_CHARS >= 10_000);
    const inline = buildInlinePrompt("请总结", okPlan.blocks);
    assert.match(inline, /请总结/);
    assert.match(inline, /=== 随附材料：材料\.md ===[\s\S]*正文[\s\S]*=== 材料结束：材料\.md ===/);
    assert.match(inline, /已直接内联/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("gemini-desktop-driver 可用性检测：排除空壳迷你窗选主窗口；非 macOS / 无窗口 / 不可达均如实说明", async () => {
  const app = makeFakeGeminiApp();
  const ok = await checkGeminiDesktopAvailable({ execCua: app.execCua, platform: "darwin" });
  assert.equal(ok.available, true);
  assert.equal(ok.windowId, 1, "必须选有输入框的主窗口，而不是 elements=0 的迷你窗");
  assert.equal(ok.title, "Gemini - 光合作用解析");

  const notMac = await checkGeminiDesktopAvailable({ execCua: app.execCua, platform: "linux" });
  assert.equal(notMac.available, false);
  assert.match(notMac.reason, /macOS/);

  const none = await checkGeminiDesktopAvailable({ execCua: async () => ({ windows: [] }), platform: "darwin" });
  assert.equal(none.available, false);
  assert.match(none.reason, /未发现 Gemini\.app/);

  const down = await checkGeminiDesktopAvailable({
    execCua: async () => {
      throw new Error("socket 连接被拒绝");
    },
    platform: "darwin"
  });
  assert.equal(down.available, false);
  assert.match(down.reason, /cua-driver 不可达/);
});

test("runGeminiDesktop 全流程：新对话→强校验临时对话→切 Carbon 高→写入并回读→发送→轮询→提取最新回复→清理会话，全程后台", async () => {
  const app = makeFakeGeminiApp();
  const { result, progress } = await collectDesktop(
    runGeminiDesktop({ promptText: "用3点简述防抖与节流", model: "carbon", thinking: "high", keepHistory: false, execCua: app.execCua, platform: "darwin", ...fastDriverOpts })
  );
  assert.equal(result.ok, true);
  assert.equal(result.body, app.reply);
  assert.equal(result.actualLabel, "4 Carbon 高");
  assert.equal(result.tempVerified, true);
  assert.match(progress, /临时对话/);
  assert.equal(app.temp, true);
  assert.equal(app.model, "Carbon");
  assert.equal(app.thinking, "高");
  assert.equal(app.popover, null, "不得残留弹出菜单");
  const sendIdx = app.calls.findIndex((c) => c.tool === "click" && c.args.element_token === "s0:send");
  const tempIdx = app.calls.findIndex((c) => c.tool === "click" && c.args.element_token === "s0:temp");
  assert.ok(tempIdx >= 0 && tempIdx < sendIdx, "必须先进入临时对话再发送");
  assert.equal(app.turns[0].user, "用3点简述防抖与节流");
  // 纯后台铁律
  for (const c of app.calls) {
    const a = c.args;
    assert.ok(!("foreground_fallback" in a) && !("bring_to_front" in a), `${c.tool} 不得抢前台`);
    if (c.tool === "click") assert.equal(a.delivery_mode, "background");
    assert.notEqual(a.delivery_mode, "foreground");
  }
  // 会话清理：所有调用同一专属 session，并 end_session
  const sessions = new Set(app.calls.filter((c) => c.tool !== "list_windows" || c.args.session).map((c) => c.args.session).filter(Boolean));
  assert.equal(app.ended.length, 1);
  assert.ok(sessions.has(app.ended[0]));
  assert.match(app.ended[0], /^dsh-gd-/);
});

test("runGeminiDesktop 临时对话无法确认时绝不发送；keepHistory=true 不点临时对话", async () => {
  const broken = makeFakeGeminiApp({ tempBroken: true });
  const r1 = await collectDesktop(runGeminiDesktop({ promptText: "你好", keepHistory: false, execCua: broken.execCua, platform: "darwin", ...fastDriverOpts }));
  assert.equal(r1.result.ok, false);
  assert.equal(r1.result.fallbackToWeb, true);
  assert.match(r1.result.reason, /无法确认已进入「临时对话」/);
  assert.ok(!broken.calls.some((c) => c.tool === "set_value"), "未确认临时对话前不得写入输入框");
  assert.equal(broken.turns.length, 0);
  assert.equal(broken.ended.length, 1, "失败路径也要 end_session");

  const keep = makeFakeGeminiApp();
  const r2 = await collectDesktop(runGeminiDesktop({ promptText: "你好", keepHistory: true, model: "neon", thinking: "medium", execCua: keep.execCua, platform: "darwin", ...fastDriverOpts }));
  assert.equal(r2.result.ok, true);
  assert.equal(r2.result.tempVerified, false);
  assert.ok(!keep.calls.some((c) => c.tool === "click" && c.args.element_token === "s0:temp"));
  assert.equal(keep.temp, false);
});

test("runGeminiDesktop 收起弹出层：Esc 无效时改点模型按钮收起；思考等级「低」回读无后缀也算成功", async () => {
  const app = makeFakeGeminiApp({ escapeInert: true, initialModel: "Carbon", initialThinking: "高" });
  app.popover = "model"; // 模拟上次残留
  const origExec = app.execCua;
  app.execCua = async (tool, args) => {
    const res = await origExec(tool, args);
    return res;
  };
  const r = await collectDesktop(runGeminiDesktop({ promptText: "你好", model: "neon", thinking: "low", execCua: app.execCua, platform: "darwin", ...fastDriverOpts }));
  assert.equal(r.result.ok, true);
  assert.equal(app.popover, null, "不得残留弹出菜单");
  assert.equal(app.model, "Neon");
  assert.equal(app.thinking, "低");
});

test("runGeminiDesktop 点击偶发被拒（element_outside_target_window）时重读快照重试", async () => {
  const app = makeFakeGeminiApp({ failFirstModelClick: true });
  const r = await collectDesktop(runGeminiDesktop({ promptText: "你好", model: "carbon", thinking: "high", execCua: app.execCua, platform: "darwin", ...fastDriverOpts }));
  assert.equal(app.failedOnce, true);
  assert.equal(r.result.ok, true);
  assert.equal(app.model, "Carbon");
});

test("runGeminiDesktop 写入输入框偶发被拒（element_outside_target_window）时重读快照重新定位并重试成功", async () => {
  const app = makeFakeGeminiApp({ initialModel: "Carbon", initialThinking: "中" });
  let setValueAttempts = 0;
  let stateCallsDuringRetry = 0;
  const wrapped = async (tool, args, opts) => {
    if (tool === "set_value") {
      setValueAttempts += 1;
      if (setValueAttempts === 1) {
        throw new Error('cua-driver set_value 失败：{"code":"element_outside_target_window","effect":"refused"}');
      }
      if (setValueAttempts === 2) {
        return { code: "element_outside_target_window", effect: "refused" };
      }
    }
    if (tool === "get_window_state" && setValueAttempts > 0 && setValueAttempts < 3) {
      stateCallsDuringRetry += 1;
    }
    return app.execCua(tool, args, opts);
  };
  const r = await collectDesktop(
    runGeminiDesktop({ promptText: "第22批正式提问", model: "carbon", thinking: "medium", execCua: wrapped, platform: "darwin", ...fastDriverOpts })
  );
  assert.equal(r.result.ok, true);
  assert.equal(setValueAttempts, 3);
  assert.ok(stateCallsDuringRetry >= 2, "每次 set_value 被拒后都应重读最新窗口快照");
});

test("runGeminiDesktop 读取窗口状态偶发瞬时失败时自动重试恢复", async () => {
  const app = makeFakeGeminiApp({ initialModel: "Neon", initialThinking: "低" });
  let stateCalls = 0;
  const wrapped = async (tool, args, opts) => {
    if (tool === "get_window_state") {
      stateCalls += 1;
      if (stateCalls === 3) {
        throw new Error("cua-driver get_window_state 瞬时超时");
      }
    }
    return app.execCua(tool, args, opts);
  };
  const r = await collectDesktop(
    runGeminiDesktop({ promptText: "你好", model: "neon", thinking: "low", execCua: wrapped, platform: "darwin", ...fastDriverOpts })
  );
  assert.equal(r.result.ok, true);
  assert.ok(stateCalls >= 4);
});

test("runGeminiDesktop 输入框静默截断（前200字相同但总长度不足98%）时拒绝发送并建议回退", async () => {
  const longPrompt = "A".repeat(400) + "TAIL";
  const app = makeFakeGeminiApp();
  const wrapped = async (tool, args, opts) => {
    if (tool === "set_value") {
      return app.execCua(tool, { ...args, value: String(args.value || "").slice(0, 250) }, opts);
    }
    return app.execCua(tool, args, opts);
  };
  const r = await collectDesktop(runGeminiDesktop({ promptText: longPrompt, model: "neon", thinking: "low", execCua: wrapped, platform: "darwin", ...fastDriverOpts }));
  assert.equal(r.result.ok, false);
  assert.equal(r.result.fallbackToWeb, true);
  assert.match(r.result.reason, /回读与写入内容不一致/);
});

test("runGeminiDesktop 模型已匹配时不乱点选择器；auto 模型不设思考等级", async () => {
  const app = makeFakeGeminiApp({ initialModel: "Neon", initialThinking: "中" });
  const r = await collectDesktop(runGeminiDesktop({ promptText: "你好", model: "neon", thinking: "medium", execCua: app.execCua, platform: "darwin", ...fastDriverOpts }));
  assert.equal(r.result.ok, true);
  assert.ok(!app.calls.some((c) => c.tool === "click" && c.args.element_token === "s0:model"));
  assert.equal(r.result.actualLabel, "4 Neon 中");
});

test("runGeminiDesktop 附件：空则纯文本；小 md 内联且标注；二进制 / 超限直接 fallbackToWeb 且不碰界面", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gd-run-att-"));
  try {
    const md = path.join(tmp, "小材料.md");
    const png = path.join(tmp, "截图.png");
    fs.writeFileSync(md, "# 小材料\n关键内容ABC", "utf8");
    fs.writeFileSync(png, Buffer.from([137, 80, 78, 71]));

    const a1 = makeFakeGeminiApp();
    const r1 = await collectDesktop(runGeminiDesktop({ promptText: "总结附件", uploadFiles: [md], execCua: a1.execCua, platform: "darwin", ...fastDriverOpts }));
    assert.equal(r1.result.ok, true);
    assert.equal(r1.result.inlineAttachments, 1);
    assert.match(a1.turns[0].user, /总结附件/);
    assert.match(a1.turns[0].user, /=== 随附材料：小材料\.md ===[\s\S]*关键内容ABC/);
    assert.match(r1.progress, /内联/);

    const a2 = makeFakeGeminiApp();
    const r2 = await collectDesktop(runGeminiDesktop({ promptText: "看图", uploadFiles: [png], execCua: a2.execCua, platform: "darwin", ...fastDriverOpts }));
    assert.equal(r2.result.ok, false);
    assert.equal(r2.result.fallbackToWeb, true);
    assert.match(r2.result.reason, /二进制|图片/);
    assert.equal(a2.calls.filter((c) => c.tool !== "end_session").length, 0, "不应触碰界面");

    const a3 = makeFakeGeminiApp();
    const r3 = await collectDesktop(runGeminiDesktop({ promptText: "总结", uploadFiles: [md], inlineLimit: 5, execCua: a3.execCua, platform: "darwin", ...fastDriverOpts }));
    assert.equal(r3.result.fallbackToWeb, true);
    assert.match(r3.result.reason, /超过桌面端输入框可靠内联上限/);
    assert.equal(a3.turns.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runGeminiDesktop 取消（AbortSignal）时：后台点停止回答、收起菜单并 end_session", async () => {
  const app = makeFakeGeminiApp({ genPolls: 1000 });
  const ac = new AbortController();
  let polls = 0;
  const sleep = async () => {
    polls += 1;
    if (polls >= 3) ac.abort(new Error("用户取消"));
    if (ac.signal.aborted) throw ac.signal.reason;
  };
  await assert.rejects(
    collectDesktop(runGeminiDesktop({ promptText: "长任务", signal: ac.signal, execCua: app.execCua, platform: "darwin", sleep, pollIntervalMs: 0 })),
    /用户取消/
  );
  assert.equal(app.generating, 0, "应已点击停止回答");
  assert.equal(app.popover, null);
  assert.equal(app.ended.length, 1);
});

test("runGeminiDesktop 轮询超时：本轮已提交则不回退（避免重复提问），并保留半截正文", async () => {
  const app = makeFakeGeminiApp({ genPolls: 1000 });
  let t = 0;
  const r = await collectDesktop(
    runGeminiDesktop({ promptText: "慢", execCua: app.execCua, platform: "darwin", ...fastDriverOpts, maxWaitMs: 1000, now: () => (t += 400) })
  );
  assert.equal(r.result.ok, false);
  assert.equal(r.result.fallbackToWeb, false);
  assert.match(r.result.reason, /未自动回退/);
  assert.equal(app.ended.length, 1);
});

test("resolveWebGeminiTransport 优先级：显式参数 / state.transport > 环境变量 > auto", () => {
  assert.equal(resolveWebGeminiTransport({ env: {} }), "auto");
  assert.equal(resolveWebGeminiTransport({ env: { DSH_GEMINI_TRANSPORT: "desktop" } }), "desktop");
  assert.equal(resolveWebGeminiTransport({ state: { transport: "web" }, env: { DSH_GEMINI_TRANSPORT: "desktop" } }), "web");
  assert.equal(resolveWebGeminiTransport({ transport: "auto", state: { transport: "web" }, env: { DSH_GEMINI_TRANSPORT: "desktop" } }), "auto");
  assert.equal(resolveWebGeminiTransport({ env: { DSH_GEMINI_TRANSPORT: "乱写" } }), "auto");
  assert.equal(normalizeWebGeminiTransport("桌面端"), "desktop");
  assert.equal(normalizeWebGeminiTransport("网页版"), "web");
  assert.equal(normalizeWebGeminiTransport("x"), "");
});

function makeWebFactory(bodyText, counter = { n: 0 }) {
  return () => {
    counter.n += 1;
    return {
      async initialize() {},
      async callTool() {},
      async runScript(code) {
        if (code.includes("browser.open")) return { ok: true, pageId: 9, baselineCount: 0, actualPickerLine: "当前模式为“Neon 中”", uploadedNames: [], notes: [] };
        if (code.includes("message-content")) return { ok: true, done: true, text: bodyText, url: "https://gemini.google.com/app/web1" };
        return { ok: true };
      }
    };
  };
}

function makeDesktopRunner(result, seen = []) {
  return async function* (args) {
    seen.push(args);
    yield { kind: "progress", text: "桌面端进度\n" };
    yield { kind: "result", ...result };
  };
}

async function runDirect(params) {
  const events = [];
  for await (const ev of executeWebGeminiDirect({
    promptText: "测试问题",
    state: { role: "none", model: "neon", thinking: "medium", webSearch: false, keepHistory: false },
    bypassQueue: true,
    pollWindowMs: 500,
    maxPollRounds: 3,
    ...params
  })) {
    events.push(ev);
  }
  return {
    events,
    done: events.find((e) => e.kind === "done"),
    blocked: events.find((e) => e.kind === "blocked"),
    progress: events.filter((e) => e.kind === "progress").map((e) => e.text).join("")
  };
}

test("executeWebGeminiDirect transport=auto：桌面端可用时优先走桌面端，归档与 LATEST 记录 channel=desktop", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-auto-desktop-"));
  try {
    const webCount = { n: 0 };
    const seen = [];
    const r = await runDirect({
      cwd: workDir,
      transport: "auto",
      desktopChecker: async () => ({ available: true, pid: 1, windowId: 1 }),
      desktopRunner: makeDesktopRunner({ ok: true, body: "桌面端正文：防抖等停止后执行。", actualLabel: "4 Carbon 高", thinkingLabel: "高" }, seen),
      clientFactory: makeWebFactory("网页端正文", webCount),
      state: { role: "none", model: "carbon", thinking: "high", webSearch: true, keepHistory: false }
    });
    assert.ok(r.done, "应完成");
    assert.equal(r.done.channel, "desktop");
    assert.equal(r.done.actualLabel, "4 Carbon 高");
    assert.match(r.done.body, /桌面端正文/);
    assert.equal(webCount.n, 0, "不应创建网页客户端");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].model, "carbon");
    assert.equal(seen[0].thinking, "high");
    assert.equal(seen[0].keepHistory, false);
    assert.match(r.progress, /官方桌面端/);
    assert.match(r.progress, /没有联网搜索开关/);
    const md = fs.readFileSync(r.done.resultFile, "utf8");
    assert.match(md, /执行通道：官方桌面端 Gemini\.app/);
    assert.match(md, /桌面端正文/);
    assert.equal(readLatestIndex(workDir).latest.channel, "desktop");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("executeWebGeminiDirect transport=auto：桌面端不可用 / 附件超限 / 罐头拒答 → 平滑回退网页版并说明原因", async () => {
  const cases = [
    {
      name: "不可用",
      checker: async () => ({ available: false, reason: "未发现 Gemini.app 窗口" }),
      runner: null,
      expect: /未发现 Gemini\.app 窗口/
    },
    {
      name: "附件超限",
      checker: async () => ({ available: true }),
      runner: makeDesktopRunner({ ok: false, fallbackToWeb: true, reason: "随附材料约 338K 字符，超过桌面端输入框可靠内联上限" }),
      expect: /超过桌面端输入框可靠内联上限/
    },
    {
      name: "桌面端罐头拒答",
      checker: async () => ({ available: true }),
      runner: makeDesktopRunner({ ok: true, body: "我只是一个语言模型，理解不了这个问题。", actualLabel: "4 Neon 中" }),
      expect: /罐头拒答/
    }
  ];
  for (const c of cases) {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-auto-fallback-"));
    try {
      const webCount = { n: 0 };
      const r = await runDirect({
        cwd: workDir,
        transport: "auto",
        desktopChecker: c.checker,
        ...(c.runner ? { desktopRunner: c.runner } : { desktopRunner: () => { throw new Error("不应调用"); } }),
        clientFactory: makeWebFactory("网页端完整正文", webCount)
      });
      assert.ok(r.done, `${c.name} 应回退并完成`);
      assert.equal(r.done.channel, "web", c.name);
      assert.equal(webCount.n, 1, c.name);
      assert.match(r.progress, c.expect, c.name);
      assert.match(r.progress, /自动回退到专属浏览器网页版/, c.name);
      assert.match(r.done.fallbackReason, c.expect, c.name);
      assert.match(fs.readFileSync(r.done.resultFile, "utf8"), /执行通道：专属浏览器网页版/, c.name);
      assert.equal(readLatestIndex(workDir).latest.channel, "web", c.name);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
});

test("executeWebGeminiDirect transport=desktop：仅桌面端、不回退；web：绝不探测桌面端；桌面端已提交后异常不回退", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-desktop-only-"));
  try {
    const webCount = { n: 0 };
    const d = await runDirect({
      cwd: workDir,
      transport: "desktop",
      desktopChecker: async () => ({ available: false, reason: "cua-driver 不可达" }),
      clientFactory: makeWebFactory("不该出现", webCount)
    });
    assert.equal(d.done, undefined);
    assert.ok(d.blocked);
    assert.match(d.blocked.reason, /仅桌面端/);
    assert.match(d.blocked.reason, /cua-driver 不可达/);
    assert.equal(webCount.n, 0);

    let checkerCalls = 0;
    const w = await runDirect({
      cwd: workDir,
      transport: "web",
      desktopChecker: async () => {
        checkerCalls += 1;
        return { available: true };
      },
      desktopRunner: () => { throw new Error("不应调用"); },
      clientFactory: makeWebFactory("网页端正文", webCount)
    });
    assert.equal(checkerCalls, 0);
    assert.equal(w.done.channel, "web");
    assert.equal(webCount.n, 1);

    const webCount2 = { n: 0 };
    const hard = await runDirect({
      cwd: workDir,
      transport: "auto",
      desktopChecker: async () => ({ available: true }),
      desktopRunner: makeDesktopRunner({ ok: false, fallbackToWeb: false, reason: "桌面端中途异常（本轮已提交）" }),
      clientFactory: makeWebFactory("不该出现", webCount2)
    });
    assert.ok(hard.blocked);
    assert.match(hard.blocked.reason, /本轮已提交/);
    assert.equal(webCount2.n, 0, "已提交的轮次不得再发给网页端造成重复提问");

    const envPinned = await runDirect({
      cwd: workDir,
      env: { DSH_GEMINI_TRANSPORT: "web" },
      desktopChecker: async () => { checkerCalls += 1; return { available: true }; },
      clientFactory: makeWebFactory("环境变量钉死网页", webCount)
    });
    assert.equal(envPinned.done.channel, "web");
    assert.equal(checkerCalls, 0);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("executeWebGeminiDirect continueUrl：auto 走网页端并提示，desktop 明确 blocked；桌面端内联附件走 desktopRunner 的 uploadFiles", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-continue-"));
  try {
    const url = "https://gemini.google.com/app/abc123";
    let checkerCalls = 0;
    const webCount = { n: 0 };
    const a = await runDirect({
      cwd: workDir,
      transport: "auto",
      continueUrl: url,
      desktopChecker: async () => { checkerCalls += 1; return { available: true }; },
      clientFactory: makeWebFactory("续聊正文", webCount)
    });
    assert.equal(checkerCalls, 0);
    assert.equal(a.done.channel, "web");
    assert.match(a.progress, /官方桌面端无法按链接精确定位续聊/);

    const d = await runDirect({
      cwd: workDir,
      transport: "desktop",
      continueUrl: url,
      desktopChecker: async () => ({ available: true }),
      clientFactory: makeWebFactory("不该出现", webCount)
    });
    assert.ok(d.blocked);
    assert.match(d.blocked.reason, /续聊链接/);

    const f = path.join(workDir, "资料.md");
    fs.writeFileSync(f, "# 资料\n内容", "utf8");
    const seen = [];
    const withFile = await runDirect({
      cwd: workDir,
      transport: "desktop",
      files: [f],
      desktopChecker: async () => ({ available: true }),
      desktopRunner: makeDesktopRunner({ ok: true, body: "基于资料的回答", actualLabel: "4 Neon 中" }, seen)
    });
    assert.equal(withFile.done.channel, "desktop");
    assert.ok(seen[0].uploadFiles.length >= 1);
    assert.ok(!/已随附上传本地脱敏文件/.test(seen[0].promptText), "桌面端不得声称已上传文件");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("网页端：4 Neon 菜单匹配不依赖“新”字；罐头拒答句式补齐", () => {
  const code = buildSetupAndSendRunCode({ model: "neon", thinking: "medium", webSearch: false, keepHistory: false, continueUrl: "", uploadFiles: [], promptText: "hi" });
  assert.match(code, /isRoleWith\("menuitemradio", "Neon"\)/);
  assert.match(code, /isRoleWith\("menuitemradio", "Carbon"\)/);
  assert.match(code, /isRoleWith\("menuitemradio", "Hydrogen"\)/);
  assert.doesNotMatch(code, /新\s*Neon|4\s*新/);
  for (const s of [
    "我只是一个语言模型，不具备这方面的信息或能力",
    "请恕我爱莫能助，我只是一个语言模型",
    "我只是一个语言模型，理解不了这个问题",
    "我只是一个语言模型，无法提供这方面的帮助",
    "我只会生成文本，你提出的问题超出了我的程序逻辑范畴",
    "由于程序代码的局限，我没法办到"
  ]) {
    assert.equal(isGenericWebGeminiRefusal(s), true, s);
    assert.equal(isGenericWebGeminiRefusal(s + "。"), true, s + "。");
  }
  assert.equal(isGenericWebGeminiRefusal("我只是一个语言模型，下面给出完整方案：第一步……"), false);
});

test("web-gemini-cli.mjs --transport：合法值解析进 dry-run 链路，非法值明确报错，--help 含说明", () => {
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "web-gemini-cli.mjs");
  const helpOut = execFileSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /--transport <通道>/);
  assert.match(helpOut, /DSH_GEMINI_TRANSPORT/);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-cli-transport-"));
  try {
    for (const arg of [["--transport", "desktop"], ["--transport=auto"], ["--transport", "web"]]) {
      const out = execFileSync(process.execPath, [cliPath, ...arg, "--instruction", "你好", "--cwd", tmpDir, "--dry-run", "--json"], { encoding: "utf8" });
      assert.equal(JSON.parse(out).status, "dry-run");
    }
    let err = null;
    try {
      execFileSync(process.execPath, [cliPath, "--transport", "乱来", "--instruction", "你好", "--cwd", tmpDir, "--dry-run"], { encoding: "utf8", stdio: "pipe" });
    } catch (e) {
      err = e;
    }
    assert.ok(err, "非法 --transport 应非零退出");
    assert.match(String(err.stderr), /不支持的 --transport 值/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ───────────────────── 桌面端分批投喂 / 零依赖文档提取 / 网页端 Hydrogen 兜底 ─────────────────────
import {
  buildDesktopPromptBatches,
  extractPdfText as driverExtractPdfText,
  extractStructuredDocumentText as driverExtractStructured,
  DESKTOP_BATCH_LIMIT_CHARS
} from "./gemini-desktop-driver.js";
import { extractXlsxText, extractPptxText, extractPdfText, extractStructuredDocumentText } from "./web-gemini-runner.js";

function makeZipFile(entries, outPath) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-zip-stage-"));
  try {
    for (const [rel, content] of Object.entries(entries)) {
      const p = path.join(stage, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content, "utf8");
    }
    execFileSync("zip", ["-q", "-r", "-X", outPath, "."], { cwd: stage });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function makeXlsx(outPath) {
  makeZipFile(
    {
      "xl/workbook.xml": '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="销售表" sheetId="1" r:id="rId1"/><sheet name="空表" sheetId="2" r:id="rId2"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels": '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="x" Target="worksheets/sheet2.xml"/></Relationships>',
      "xl/sharedStrings.xml": "<sst><si><t>产品</t></si><si><t>数量 &amp; 单价</t></si><si><r><t>苹</t></r><r><t>果</t></r></si></sst>",
      "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>42</v></c><c r="C2" t="inlineStr"><is><t>备注X</t></is></c></row><row r="3"/></sheetData></worksheet>',
      "xl/worksheets/sheet2.xml": "<worksheet><sheetData/></worksheet>"
    },
    outPath
  );
}

function makePptx(outPath) {
  const slide = (t) => `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  makeZipFile(
    {
      "ppt/slides/slide1.xml": slide("第一页标题 &amp; 要点"),
      "ppt/slides/slide2.xml": slide("第二页内容"),
      "ppt/slides/slide10.xml": slide("第十页收尾"),
      "ppt/notesSlides/notesSlide1.xml": '<p:notes><a:p><a:r><a:t>讲稿备注</a:t></a:r></a:p><a:p><a:fld type="slidenum"><a:t>1</a:t></a:fld></a:p></p:notes>'
    },
    outPath
  );
}

function makeMiniPdf(text) {
  const content = text ? `BT /F1 18 Tf 50 700 Td (${text}) Tj ET` : "";
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ];
  let out = "%PDF-1.4\n";
  const offs = [];
  objs.forEach((o, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const PDF_TEXT = "The quick brown fox jumps over the lazy dog while writing a real text layer for extraction";

test("buildDesktopPromptBatches：小材料单轮直发与旧版一致；大材料切成多批且每批不超限、最后一批带正式问题", () => {
  assert.equal(DESKTOP_BATCH_LIMIT_CHARS, 28_000);
  assert.equal(buildDesktopPromptBatches("问题", []).length, 1);
  assert.equal(buildDesktopPromptBatches("问题", [])[0], "问题");
  const small = [{ name: "a.md", text: "短" }];
  assert.deepEqual(buildDesktopPromptBatches("问题", small), [buildInlinePrompt("问题", small)]);

  const text = Array.from({ length: 100 }, (_, i) => `行${String(i).padStart(3, "0")}：${"材".repeat(16)}`).join("\n");
  const blocks = [{ name: "大.md", text }];
  const batches = buildDesktopPromptBatches("请总结", blocks, { batchLimit: 800 });
  assert.ok(batches.length >= 3, `应分 ≥3 批，实际 ${batches.length}`);
  const n = batches.length;
  batches.forEach((b) => assert.ok(b.length <= 800, `单批超限：${b.length}`));
  assert.match(batches[0], new RegExp(`第 1/${n} 批.*已收妥 1/${n}`));
  assert.match(batches[n - 1], new RegExp(`第 ${n}/${n} 批`));
  assert.match(batches[n - 1], /【正式问题】\n请总结$/);
  for (let i = 0; i < n - 1; i++) assert.doesNotMatch(batches[i], /【正式问题】/);
  const joined = batches.join("\n");
  for (let i = 0; i < 100; i++) assert.ok(joined.includes(`行${String(i).padStart(3, "0")}：`), `缺行 ${i}`);
});

test("runGeminiDesktop 同会话分批投喂：材料逐批提交并确认收妥，最后一批带正式问题，只取最后一轮回复，全程后台", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gd-batch-"));
  try {
    const f = path.join(tmp, "大材料.md");
    fs.writeFileSync(f, Array.from({ length: 100 }, (_, i) => `行${String(i).padStart(3, "0")}：${"料".repeat(12)}`).join("\n"), "utf8");
    const app = makeFakeGeminiApp();
    const { result, progress } = await collectDesktop(
      runGeminiDesktop({
        promptText: "请总结材料",
        model: "neon",
        thinking: "medium",
        keepHistory: false,
        uploadFiles: [f],
        batchLimit: 800,
        inlineLimit: 10_000,
        execCua: app.execCua,
        platform: "darwin",
        ...fastDriverOpts
      })
    );
    assert.equal(result.ok, true, result.reason);
    assert.ok(result.batchCount >= 3, `batchCount=${result.batchCount}`);
    assert.equal(result.body, app.reply);
    assert.equal(result.tempVerified, true);
    assert.match(progress, new RegExp(`切分为 ${result.batchCount} 批`));
    const sets = app.calls.filter((c) => c.tool === "set_value").map((c) => c.args.value);
    assert.equal(sets.length, result.batchCount);
    sets.forEach((s) => assert.ok(s.length <= 800));
    assert.match(sets[0], /分批投喂（第 1\//);
    assert.match(sets[sets.length - 1], /【正式问题】\n请总结材料$/);
    assert.equal(app.calls.filter((c) => c.tool === "click" && c.args.element_token === "s0:send").length, result.batchCount);
    assert.equal(app.turns.length, result.batchCount, "必须在同一会话内逐批提交");
    for (const c of app.calls.filter((x) => x.tool === "click")) assert.equal(c.args.delivery_mode, "background");
    assert.ok(!JSON.stringify(app.calls).match(/foreground|bring_to_front/));

    // 单批仍保持旧文案
    const app2 = makeFakeGeminiApp();
    const one = await collectDesktop(
      runGeminiDesktop({ promptText: "问", uploadFiles: [f], inlineLimit: 100_000, execCua: app2.execCua, platform: "darwin", ...fastDriverOpts })
    );
    assert.equal(one.result.ok, true);
    assert.equal(one.result.batchCount, 1);
    assert.match(one.progress, /内联/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractXlsxText / extractPptxText：真实最小 ZIP+XML 离线提取（工作表名、单元格、实体解码、幻灯片按数字序与备注）", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doc-ex-"));
  try {
    const xlsx = path.join(tmp, "表.xlsx");
    const pptx = path.join(tmp, "稿.pptx");
    makeXlsx(xlsx);
    makePptx(pptx);
    const xt = extractXlsxText(xlsx);
    assert.match(xt, /### 工作表：销售表/);
    assert.match(xt, /产品 \| 数量 & 单价/);
    assert.match(xt, /苹果 \| 42 \| 备注X/);
    assert.doesNotMatch(xt, /空表/);
    const pt = extractPptxText(pptx);
    assert.match(pt, /### 第 1 页\n第一页标题 & 要点\n> 备注：讲稿备注/);
    assert.ok(pt.indexOf("### 第 2 页") > pt.indexOf("### 第 1 页"));
    assert.ok(pt.indexOf("### 第 10 页") > pt.indexOf("### 第 2 页"));
    assert.doesNotMatch(pt, /备注：讲稿备注 1/);
    const sx = extractStructuredDocumentText(xlsx);
    assert.equal(sx.ok, true);
    assert.equal(sx.kind, "excel");
    assert.equal(driverExtractStructured(pptx).kind, "ppt");
    // 不支持 / 失败路径不抛异常
    assert.equal(extractStructuredDocumentText(path.join(tmp, "图.png")).ok, false);
    assert.equal(extractStructuredDocumentText(path.join(tmp, "旧.xls")).ok, false);
    assert.equal(extractXlsxText(path.join(tmp, "不存在.xlsx")), "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractPdfText 扫描件护栏（注入 JXA 结果）：无文字层判 scanned，绝不把空白当成功；路径走环境变量不拼进脚本", () => {
  let seen = null;
  const mk = (payload) => (cmd, args, opts) => {
    seen = { cmd, args, opts };
    return JSON.stringify(payload);
  };
  const scanned = extractPdfText("/tmp/带'引号\"的 路径.pdf", { platform: "darwin", execFileSyncFn: mk({ ok: true, pageCount: 3, pages: ["", " \n", "x"] }) });
  assert.equal(scanned.ok, false);
  assert.equal(scanned.scanned, true);
  assert.equal(scanned.text, "");
  assert.equal(seen.cmd, "/usr/bin/osascript");
  assert.equal(seen.opts.env.PDF_PATH, "/tmp/带'引号\"的 路径.pdf");
  assert.ok(!seen.args.join("\n").includes("带'引号"), "路径不得出现在脚本参数中");

  const good = extractPdfText("/x.pdf", { platform: "darwin", execFileSyncFn: mk({ ok: true, pageCount: 2, pages: ["第一页的有效正文内容".repeat(4), ""] }) });
  assert.equal(good.ok, true);
  assert.match(good.text, /--- 第 1\/2 页 ---\n第一页/);
  assert.doesNotMatch(good.text, /第 2\/2 页/);
  assert.equal(extractPdfText("/x.pdf", { platform: "darwin", execFileSyncFn: mk({ ok: false, pageCount: 0, pages: [] }) }).scanned, false);
  assert.equal(extractPdfText("/x.pdf", { platform: "linux" }).ok, false);
  assert.equal(extractPdfText("/x.pdf", { platform: "darwin", execFileSyncFn: () => { throw new Error("boom"); } }).ok, false);
  assert.equal(driverExtractPdfText === extractPdfText, true);
});

test("extractPdfText 真实 PDFKit：文字版提取成功，无字页判定为扫描件", { skip: process.platform !== "darwin" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pdf-real-"));
  try {
    const textPdf = path.join(tmp, "文字版.pdf");
    const blankPdf = path.join(tmp, "空白.pdf");
    fs.writeFileSync(textPdf, makeMiniPdf(PDF_TEXT));
    fs.writeFileSync(blankPdf, makeMiniPdf(""));
    const r = extractPdfText(textPdf);
    assert.equal(r.ok, true, r.reason);
    assert.match(r.text, /quick brown fox/);
    assert.match(r.text, /--- 第 1\/1 页 ---/);
    const b = extractPdfText(blankPdf);
    assert.equal(b.ok, false);
    assert.equal(b.scanned, true);
    assert.equal(b.text, "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("packProjectMaterials × planDesktopAttachments：xlsx/pptx/文字版 pdf 提取脱敏进材料包，扫描件拦截并回退网页版", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pack-office-"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pack-office-out-"));
  try {
    const docs = path.join(work, "docs");
    fs.mkdirSync(docs, { recursive: true });
    makeXlsx(path.join(docs, "表.xlsx"));
    makePptx(path.join(docs, "稿.pptx"));
    fs.writeFileSync(path.join(docs, "文字版.pdf"), makeMiniPdf(PDF_TEXT));
    fs.writeFileSync(path.join(docs, "扫描.pdf"), makeMiniPdf(""));
    const isMac = process.platform === "darwin";

    const packed = packProjectMaterials({ targets: [docs], cwd: work, title: "办公文档", archiveRoot: out });
    const bundle = fs.readFileSync(packed.bundlePath, "utf8");
    assert.match(bundle, /（Excel 表格提取）/);
    assert.match(bundle, /（PPT 讲稿提取）/);
    assert.match(bundle, /苹果 \| 42/);
    assert.deepEqual(packed.uploadFiles, [packed.bundlePath], "已提取的办公文档不应再进入 directFiles");
    if (isMac) {
      assert.match(bundle, /（PDF 正文提取）/);
      assert.match(bundle, /quick brown fox/);
      assert.ok(packed.stats.skippedCount >= 1, "目录里的扫描件应记入 skipped");
    }

    // 显式单文件扫描件：保留原件直传兜底
    if (isMac) {
      const single = packProjectMaterials({ targets: [path.join(docs, "扫描.pdf")], cwd: work, title: "扫描", archiveRoot: out });
      assert.equal(single.bundlePath, null);
      assert.deepEqual(single.uploadFiles, [fs.realpathSync(path.join(docs, "扫描.pdf"))]);
    }

    // 桌面端规划：可提取 → 内联块；扫描件 → fallbackToWeb
    const ok = planDesktopAttachments([path.join(docs, "表.xlsx")]);
    assert.equal(ok.ok, true);
    assert.match(ok.blocks[0].name, /表\.xlsx（提取正文）/);
    assert.match(ok.blocks[0].text, /苹果/);
    const scanned = planDesktopAttachments([path.join(docs, "扫描.pdf")], { extractDoc: () => ({ ok: false, scanned: true, reason: "疑似纯图片扫描件 PDF（无有效文字层）" }) });
    assert.equal(scanned.ok, false);
    assert.equal(scanned.fallbackToWeb, true);
    assert.match(scanned.reason, /扫描件/);
    const failed = planDesktopAttachments([path.join(docs, "旧.pdf")], { extractDoc: () => ({ ok: false, scanned: false, reason: "x" }) });
    assert.match(failed.reason, /二进制|图片|PDF/);
    const tooBig = planDesktopAttachments([path.join(docs, "表.xlsx")], { inlineLimit: 5 });
    assert.match(tooBig.reason, /超过桌面端输入框可靠内联上限/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("executeWebGeminiDirect auto 因桌面端不可用回退网页版后，Carbon 连续罐头秒拒 → 自动降级 Helium 高兜底成功；显式 web 不触发", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wg-helium-"));
  try {
    const mkFactory = (setups, closed) => {
      let attemptNum = 0;
      return () => ({
        async initialize() {},
        async callTool() {},
        async runScript(code) {
          if (code.includes("browser.open")) {
            attemptNum += 1;
            const sepIdx = code.lastIndexOf("})(");
            setups.push(JSON.parse(code.slice(sepIdx + 3, code.lastIndexOf(");"))));
            return { ok: true, pageId: 300 + attemptNum, baselineCount: 0, actualPickerLine: setups[setups.length - 1].model === "helium" ? "当前模式为“Helium 高”" : "当前模式为“Carbon 高”", uploadedNames: [], notes: [] };
          }
          if (code.includes("message-content")) {
            return attemptNum >= 3
              ? { done: true, text: "这是 Helium 给出的完整分析：先拆解问题，再给出方案。", url: "https://gemini.google.com/app/helium" }
              : { done: true, text: "我只是一个语言模型，不具备这方面的信息或能力", url: "https://gemini.google.com/app/ref" };
          }
          if (code.includes("page.close()")) {
            const m = code.match(/browser\.page\((\d+)\)/);
            if (m) closed.push(Number(m[1]));
          }
          return { ok: true };
        }
      });
    };

    const setups = [];
    const closed = [];
    const r = await runDirect({
      cwd: workDir,
      transport: "auto",
      desktopChecker: async () => ({ available: false, reason: "附件是扫描件，桌面端无法处理" }),
      desktopRunner: () => { throw new Error("不应调用"); },
      clientFactory: mkFactory(setups, closed),
      state: { role: "none", model: "carbon", thinking: "high", webSearch: false, keepHistory: false },
      maxRefusalRetries: 1,
      refusalRetryDelayMs: 5
    });
    assert.ok(r.done, "应完成");
    assert.equal(setups.length, 3);
    assert.equal(setups[0].model, "carbon");
    assert.equal(setups[2].model, "helium");
    assert.equal(setups[2].thinking, "high");
    assert.equal(setups[2].webSearch, false);
    assert.match(setups[2].promptText, /【顾问说明/);
    assert.match(r.progress, /自动降级为网页端可用档位「Helium · 思考 高」/);
    assert.equal(r.done.isRefusal, false);
    assert.match(r.done.body, /Helium 给出的完整分析/);
    assert.match(r.done.actualLabel, /Helium/);
    assert.ok(closed.includes(302), "被拒答的临时标签页应关闭");

    // 显式 transport=web：沿用原有行为，不降级
    const setupsWeb = [];
    const rWeb = await runDirect({
      cwd: workDir,
      transport: "web",
      clientFactory: mkFactory(setupsWeb, []),
      state: { role: "none", model: "carbon", thinking: "high", webSearch: false, keepHistory: false },
      maxRefusalRetries: 1,
      refusalRetryDelayMs: 5
    });
    assert.equal(setupsWeb.length, 2);
    assert.ok(setupsWeb.every((s) => s.model === "carbon"));
    assert.doesNotMatch(rWeb.progress, /Helium/);
    assert.equal(rWeb.done.isRefusal, true);

    // allowWebHydrogenFallback=false 同样关闭（向下兼容旧参数名）
    const setupsOff = [];
    await runDirect({
      cwd: workDir,
      transport: "auto",
      allowWebHydrogenFallback: false,
      desktopChecker: async () => ({ available: false, reason: "不可用" }),
      clientFactory: mkFactory(setupsOff, []),
      state: { role: "none", model: "neon", thinking: "high", webSearch: false, keepHistory: false },
      maxRefusalRetries: 0,
      refusalRetryDelayMs: 5
    });
    assert.equal(setupsOff.length, 1);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("createOutsourceStore 与 /web-gemini 指令：transport 透传与状态展示（desktop / transport=web / transport auto）", async () => {
  const store = createOutsourceStore();
  const updated = store.update("s1", { enabled: true, transport: "desktop" });
  assert.equal(updated.transport, "desktop");
  assert.equal(store.consumeForTurn("s1").transport, "desktop");
  assert.throws(() => store.update("s1", { transport: "火星" }), /不支持的通道/);
  assert.equal(store.update("s1", { transport: "" }).transport, "");

  const store2 = createOutsourceStore({ probeFn: async () => ({ connected: true }) });
  const r1 = await handleWebGeminiCommand("desktop carbon high", "s2", store2);
  assert.equal(r1.kind, "success");
  assert.equal(store2.getRaw("s2").transport, "desktop");
  assert.equal(store2.getRaw("s2").enabled, true);
  assert.match(r1.text, /仅官方桌面端 Gemini\.app（不回退）/);
  const r2 = await handleWebGeminiCommand("transport=web", "s2", store2);
  assert.equal(store2.getRaw("s2").transport, "web");
  assert.match(r2.text, /仅专属浏览器网页版/);
  const r3 = await handleWebGeminiCommand("transport auto", "s2", store2);
  assert.equal(store2.getRaw("s2").transport, "auto");
  assert.match(r3.text, /官方桌面端 Gemini\.app 优先/);
  const bad = await handleWebGeminiCommand("transport=火星", "s2", store2);
  assert.equal(bad.kind, "error");
  assert.match(bad.text, /不支持的通道/);
  assert.match(r3.text, /\[wg:v=6;enabled=1;model=carbon;thinking=high;search=0;once=1;keep=0;proj=0;conn=1\]/);
});

test("findPopoverButton 仅在 AXPopover 子树内匹配，绝不误点侧栏含模型名的历史记录", async () => {
  const { findPopoverButton } = await import("./gemini-desktop-driver.js");
  const sidebarHistory = {
    element_index: 80,
    parent_index: 79,
    role: "AXButton",
    label: "助手：已切换直通 Gemini 网页免费池（4 Carbon · 思考 高）",
    element_token: "s0:80"
  };
  // 未弹出 AXPopover 时必须返回 null，绝不误命中侧栏历史记录
  assert.equal(findPopoverButton([sidebarHistory], (l) => l.includes("Carbon")), null);
  // 弹出 AXPopover 时只命中弹出层子按钮
  const els = [
    sidebarHistory,
    { element_index: 300, parent_index: 0, role: "AXPopover", label: "" },
    { element_index: 301, parent_index: 300, role: "AXGroup", label: "" },
    { element_index: 302, parent_index: 301, role: "AXButton", label: "代码和复杂工作、4 Carbon", element_token: "s0:302" }
  ];
  const hit = findPopoverButton(els, (l) => l.includes("Carbon"));
  assert.equal(hit?.element_token, "s0:302");
});

test("extractLatestAssistantReply 精准消重 Markdown 标题、含 <br> 表格、\\uFFFC 占位符碎片与代码语言芯片", async () => {
  const { extractLatestAssistantReply } = await import("./gemini-desktop-driver.js");
  const fullMd = [
    "## 1. 目标与范围",
    "本规划面向**双子星**体系。",
    "| 阶段 | 指标 |",
    "|---|---|",
    "| Phase 1 | 1. 耗时 ≤ 3 秒；<br>2. 泄露数 = 0。 |",
    "## 2. 验收命令",
    "```bash",
    "echo ok",
    "```"
  ].join("\n");
  const state = {
    els: [
      { role: "AXTextArea", label: "通过临时对话提问" },
      { role: "AXHeading", label: "请给出规划", frame: { x: 600, y: 100 } },
      // 纯文本标题碎片（无 ##）
      { role: "AXTextArea", value: "1. 目标与范围\n本规划面向双子星体系。", frame: { x: 635, y: 120 } },
      // 纯文本表格碎片（换行拼接）
      { role: "AXTextArea", value: "阶段\n指标\nPhase 1\n1. 耗时 ≤ 3 秒；\n2. 泄露数 = 0。", frame: { x: 525, y: 200 } },
      // 含 \uFFFC 占位符的纯文本碎片
      { role: "AXTextArea", value: "2. 验收命令\n\ufffc", frame: { x: 635, y: 350 } }
    ],
    obs: [
      { role: "AXGroup", value: fullMd, frame: { x: 525, y: 120 } },
      { role: "AXStaticText", value: "Bash", frame: { x: 667, y: 360 } }
    ]
  };
  const out = extractLatestAssistantReply(state);
  assert.equal(out, fullMd);
});

test("packProjectMaterials 按 maxChars 裁剪低优先级参考法规目录以保官方桌面端直通", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "wg-cap-work-"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "wg-cap-out-"));
  try {
    const refDir = path.join(work, "03_引用法规与标准原文汇编");
    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(path.join(work, "核心评审报告.md"), "# 核心报告\n" + "核心业务成果内容。".repeat(200), "utf8");
    fs.writeFileSync(path.join(refDir, "公开法规全文.txt"), "公开法规条文内容。".repeat(600), "utf8");
    const packed = packProjectMaterials({
      targets: [work],
      cwd: work,
      title: "裁剪测试",
      promptHint: "审核本工作区工作成果",
      maxChars: 3500,
      archiveRoot: out
    });
    assert.equal(packed.stats.cappedForDesktop, true);
    assert.ok(packed.stats.bundleChars <= 3600, `bundleChars=${packed.stats.bundleChars}`);
    assert.ok(packed.stats.includedTopFiles.some((f) => f.includes("核心评审报告.md")));
    assert.equal(packed.stats.truncatedCount, 1);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("createRotatingLogger 超出上限时自动截断轮转，防止 runtime.log 爆盘", async () => {
  const { createRotatingLogger } = await import("./src/common/logger.js");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dge-log-rotate-"));
  const logFile = path.join(tmpDir, "runtime.log");
  try {
    fs.writeFileSync(logFile, "x".repeat(4096) + "\n", "utf8");
    const log = createRotatingLogger(logFile, { maxBytes: 1024, keepBytes: 512 });
    const st1 = fs.statSync(logFile);
    assert.ok(st1.size < 1024, `expected rotated size < 1024, got ${st1.size}`);
    assert.equal(fs.existsSync(`${logFile}.1`), true);
    for (let i = 0; i < 40; i++) {
      log(`entry-${i}`, { payload: "A".repeat(80) });
    }
    const st2 = fs.statSync(logFile);
    assert.ok(st2.size < 1600, `expected bounded size after writes, got ${st2.size}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readAgyPoolQuotaSummary 的 refreshKey 在 1 分钟倒计时推移时保持稳定，仅百分比或跨 15 分钟桶时刷新", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dge-quota-key-"));
  const poolFile = path.join(tmpDir, "pool.json");
  try {
    const baseNow = Date.parse("2026-12-08T04:00:00.000Z");
    const pool = {
      activeAccountIds: { google: "acc-1" },
      accounts: [{
        id: "acc-1",
        enabled: true,
        quotas: {
          google: {
            remainingFraction: 0.78,
            resetTime: "2026-12-08T04:55:00.000Z",
            weeklyFraction: 0.77,
            weeklyResetTime: "2026-12-12T23:30:00.000Z"
          }
        }
      }]
    };
    fs.writeFileSync(poolFile, JSON.stringify(pool), "utf8");
    const s1 = readAgyPoolQuotaSummary(poolFile, baseNow);
    const s2 = readAgyPoolQuotaSummary(poolFile, baseNow + 60_000);
    assert.notEqual(s1.compactTag, s2.compactTag);
    assert.equal(s1.refreshKey, s2.refreshKey, "1 分钟推移不应触发适配器重载");

    pool.accounts[0].quotas.google.remainingFraction = 0.75;
    fs.writeFileSync(poolFile, JSON.stringify(pool), "utf8");
    const s3 = readAgyPoolQuotaSummary(poolFile, baseNow + 60_000);
    assert.notEqual(s2.refreshKey, s3.refreshKey, "剩余百分比变化必须触发刷新");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("apply() 不再越界注册 /title 或抢跑 auto-title（仅允许 hostOps 实时断点追踪 session/event）", () => {
  const registered = [];
  let titleMutated = false;
  const sessionEventHandlers = [];
  const llm = {
    listProviders: () => ["antigravity"],
    listModels: async () => [],
    registerAdapter: () => () => {}
  };
  const ctx = {
    llm,
    commands: {
      register: (def) => {
        registered.push(def.name);
        return () => {};
      },
      list: () => []
    },
    on: (ev, fn) => {
      if (ev === "session/event" && typeof fn === "function") sessionEventHandlers.push(fn);
      return () => {};
    },
    effect: () => {}
  };
  apply(ctx, { enabled: true, showQuotaInGroupName: false });
  assert.equal(registered.includes("title"), false, "不应越界注册 /title");
  // 触发 session/event 时仅做 hostOps 断点追踪，绝不改写会话标题
  const fakeSession = {
    header: { id: "s-title-guard", title: "原标题" },
    setTitle: () => { titleMutated = true; }
  };
  for (const fn of sessionEventHandlers) {
    fn(fakeSession, { type: "turn/end" });
  }
  assert.equal(titleMutated, false, "绝不应越界触发 auto-title 改名");
});

test("computeSafeStreamDelta 与 computeFinalStreamTail 绝不劈断未闭合代码块与表格，且无缝去重收尾", async () => {
  const { computeSafeStreamDelta, computeFinalStreamTail } = await import("./web-gemini-runner.js");

  const snap1 = "## 第一节\n这是一段已经写完的完整说明。\n\n```js\nfunction demo() {\n  return 1;";
  const r1 = computeSafeStreamDelta("", snap1);
  assert.ok(r1.delta.includes("这是一段已经写完的完整说明"), "已闭合段落应立刻流式推送");
  assert.ok(!r1.delta.includes("function demo"), "未闭合代码块绝不能提前吐出");

  const snap2 = `${snap1}\n}\n\`\`\`\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |`;
  const r2 = computeSafeStreamDelta(r1.emitted, snap2);
  assert.ok(r2.delta.includes("function demo()"), "闭合后的代码块应立即流式放出");
  assert.ok(!r2.delta.includes("| 列A |"), "末尾未收尾的表格暂缓吐出");

  const finalMd = `${snap2}\n\n## 总结\n全部完成。`;
  const tail = computeFinalStreamTail(r2.emitted, finalMd);
  assert.equal(r2.emitted + tail, finalMd, "最终拼接必须与完整成品完全一致、零重复零丢失");

  // 即使原生复制版在前面加了链接或粗体修饰，按锚点收尾也不重复输出前文
  const upgradedFinal = finalMd.replace("完整说明", "**完整说明**");
  const tail2 = computeFinalStreamTail(r2.emitted, upgradedFinal);
  assert.ok(tail2.includes("## 总结"), "应补齐后续未输出内容");
  assert.ok(!tail2.includes("## 第一节"), "绝不重复打印已经流出的前文");

  // 流式过程中若前文某处被 Gemini 前端动态重排（加粗/改空格），仍能通过尾部锚点继续流式吐字，绝不卡成闷机子
  const reRenderedSnap = `${r2.emitted.replace("完整说明", "**完整说明**")}\n\n## 第三节\n这里继续实时流式吐出的新段落内容。\n\n尾行缓冲`;
  const r3 = computeSafeStreamDelta(r2.emitted, reRenderedSnap);
  assert.ok(r3.delta.includes("## 第三节"), "前文重排后必须继续流式吐出新段落");
  assert.ok(!r3.delta.includes("## 第一节"), "绝不重复吐出前文");
});

test("doesPickerLineMatchTarget 精准校验网页模式选择器中英文回读", async () => {
  const { doesPickerLineMatchTarget } = await import("./web-gemini-runner.js");
  assert.equal(doesPickerLineMatchTarget('- button "打开模式选择器，当前模式为“Carbon 高”" [ref=e5]', "carbon", "high"), true);
  assert.equal(doesPickerLineMatchTarget('- button "打开模式选择器，当前模式为“Neon 中”" [ref=e5]', "carbon", "high"), false);
  assert.equal(doesPickerLineMatchTarget('- button "打开模式选择器，当前模式为“Neon”" [ref=e5]', "neon", "low"), true);
  assert.equal(doesPickerLineMatchTarget('- button "打开模式选择器，当前模式为“Neon 高”" [ref=e5]', "neon", "low"), false);
  assert.equal(doesPickerLineMatchTarget('- button "打开模式选择器，当前模式为“自动”" [ref=e5]', "auto", "medium"), true);
});

test("evaluateOutputQuality 确定性质量门禁准确区分 PASS / WARN / INCOMPLETE / REFUSAL", async () => {
  const { evaluateOutputQuality } = await import("./web-gemini-runner.js");
  const passPlan = evaluateOutputQuality(
    "## 1. 目标与范围\n重构核心引擎并提升流式体验。\n## 2. 涉及文件清单\n- `src/a.js`\n## 3. 核心改动设计\n按段流式输出并加入回读校验机制。\n## 4. 验收测试命令\n运行 `node --test` 验证全部回归项通过。",
    { role: "plan", includedFiles: ["src/a.js"] }
  );
  assert.equal(passPlan.status, "PASS");

  const brokenFence = evaluateOutputQuality("## 方案\n```python\ndef broken():\n  pass", { role: "plan" });
  assert.equal(brokenFence.status, "INCOMPLETE");
  assert.equal(brokenFence.unclosedFence, true);

  const missingVerdict = evaluateOutputQuality("整体写得不错，但有几处建议改进，建议补充空值检查和错误处理分支以免线上崩溃，同时注意锁清理与异常重试。", { role: "review" });
  assert.equal(missingVerdict.status, "WARN");
  assert.ok(missingVerdict.missingSections.includes("VERDICT 明确判定"));

  const refusal = evaluateOutputQuality("我是一个文本 AI，这超出了我的能力范围。", { role: "plan" });
  assert.equal(refusal.status, "REFUSAL");
});

test("streamDirectWebGeminiTurn 支持真增量流式输出，先出 delta 再无缝补齐尾段与脚标", async () => {
  const { streamDirectWebGeminiTurn } = await import("./outsource.js");
  const chunks = [];
  const fakeRunner = async function* () {
    yield { kind: "progress", text: "🔌 正在连接…\n" };
    yield { kind: "delta", text: "## 第一段\n这是先出来的正文。\n\n" };
    yield { kind: "delta", text: "## 第二段\n这是第二段正文。\n\n" };
    yield {
      kind: "done",
      body: "## 第一段\n这是先出来的正文。\n\n## 第二段\n这是第二段正文。\n\n## 收尾\n完成。",
      role: "plan",
      verdict: "UNKNOWN",
      actualLabel: "4 Carbon 高",
      channel: "web",
      extractMethod: "native-copy",
      qualityReport: { status: "PASS", warnings: [] },
      elapsedSec: 12,
      resultFile: "/tmp/demo_03.md"
    };
  };
  const ticket = {
    sessionId: "s-stream",
    userText: "测试流式",
    cwd: "/tmp",
    consumed: { role: "plan", model: "carbon", thinking: "high" }
  };
  for await (const ch of streamDirectWebGeminiTurn(ticket, {}, { executeRunner: fakeRunner })) {
    chunks.push(ch);
  }
  const textDeltas = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  assert.equal(textDeltas.split("## 第一段").length - 1, 1, "第一段绝不能重复出现");
  assert.equal(textDeltas.split("## 第二段").length - 1, 1, "第二段绝不能重复出现");
  assert.ok(textDeltas.includes("## 收尾\n完成。"), "应补齐最后收尾段");
  assert.ok(textDeltas.includes("官方原版 Markdown"), "脚标应展示原生 Markdown 抓取标记");
});

test("packProjectMaterials 关键词加权置顶核心文件、生成 L0 骨架且不泄露本机 /Users 路径", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "wg-skel-work-"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "wg-skel-out-"));
  try {
    fs.mkdirSync(path.join(work, "docs"), { recursive: true });
    for (let i = 1; i <= 10; i++) {
      fs.writeFileSync(path.join(work, "docs", `note_${i}.md`), `普通文档内容 ${i}\n`.repeat(30), "utf8");
    }
    fs.writeFileSync(path.join(work, "docs", "billing_engine.js"), "export function calcBilling() { return 42; }\n", "utf8");

    const packed = packProjectMaterials({
      targets: [work],
      cwd: work,
      title: "骨架加权测试",
      promptHint: "重点排查 billing_engine 计费问题",
      archiveRoot: out
    });
    assert.equal(packed.stats.hasSkeleton, true);
    assert.equal(packed.stats.includedTopFiles[0], "docs/billing_engine.js", "命中提问关键词的文件应被自动顶到最前");
    const bundleText = fs.readFileSync(packed.bundlePath, "utf8");
    assert.match(bundleText, /## L0 项目文件全貌骨架/);
    assert.doesNotMatch(bundleText, /\/Users\//, "材料包头部不应泄露本机绝对路径");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("/web doctor 一键体检与 HTTP API 支持 transport 写入及双通道健康状态", async () => {
  const store = createOutsourceStore({
    probeFn: async (host, port) => ({ connected: true, host, port, checkedAt: Date.now() }),
    desktopProbeFn: async () => ({ available: true, reason: "Gemini.app 正在运行", checkedAt: Date.now() })
  });
  const docRes = await handleWebGeminiCommand("doctor", "s-doc", store, () => {}, {
    diagnoseFn: async () => ({
      ok: true,
      desktop: { available: true, title: "Gemini", reason: "就绪" },
      web: { available: true, mcpUrl: "http://127.0.0.1:9010/mcp", latencyMs: 12, geminiTabCount: 1, reason: "正常" },
      queue: { busy: false, cooldownRemainMs: 0 },
      latest: null,
      recommendations: ["双通道全部健康"]
    })
  });
  assert.equal(docRes.kind, "success");
  assert.match(docRes.text, /双通道健康体检/);
  assert.match(docRes.text, /延迟 12ms/);

  const server = http.createServer((req, res) => {
    void handleOutsourceHttpRequest(req, res, store, () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const postRes = await fetch(`http://127.0.0.1:${port}/api/dsh-go-effort/outsource`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-doc", enabled: true, transport: "web", role: "plan" })
    });
    const payload = await postRes.json();
    assert.equal(payload.state.transport, "web");
    assert.equal(payload.state.role, "plan");
    assert.equal(payload.desktop.available, true);
    assert.equal(payload.browser.connected, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("buildPollAndExtractRunCode 含原生复制捕获钩子、超链接、有序列表与表格转义逻辑", () => {
  const code = buildPollAndExtractRunCode({ pageId: 7, baselineCount: 1, streamChunkMs: 3500 });
  assert.match(code, /tryNativeCopyMarkdown/);
  assert.match(code, /navigator\.clipboard/);
  assert.match(code, /extractMethod/);
  assert.match(code, /tag === "a"/);
  assert.match(code, /tag === "ol"/);
  assert.match(code, /replace\(\/\\\|\/g/);
});

test("续聊原网页时若该链接已传过材料包则跳过重复全仓打包，且 Carbon 连续拒答可自动脱离老链接并降级 Helium 兜底", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "wg-cont-refusal-"));
  try {
    fs.writeFileSync(path.join(work, "app.js"), "export const v = 1;\n", "utf8");
    const prevBundle = path.join(work, "01_prev.md");
    fs.writeFileSync(prevBundle, "# prev", "utf8");
    const prevResult = path.join(work, "03_prev.md");
    fs.writeFileSync(prevResult, "# prev result", "utf8");
    updateLatestIndex(work, {
      role: "none",
      title: "历史对话",
      resultFile: prevResult,
      bundleFile: prevBundle,
      url: "https://gemini.google.com/app/oldchat999",
      actualLabel: "Carbon 高",
      charCount: 100
    });

    const submittedScripts = [];
    let pollCalls = 0;
    const fakeClientFactory = () => ({
      async initialize() {},
      async callTool() { return {}; },
      async runScript(code) {
        if (code.includes("browser.open")) {
          submittedScripts.push(code);
          const isH = code.includes('"model":"helium"');
          return {
            ok: true,
            pageId: 100 + submittedScripts.length,
            baselineCount: 0,
            actualPickerLine: isH ? '- button "打开模式选择器，当前模式为“Helium 高”"' : '- button "打开模式选择器，当前模式为“Carbon 高”"',
            modelVerified: true,
            uploadedNames: [],
            notes: []
          };
        }
        if (code.includes("page.close()")) return { ok: true, closed: true };
        pollCalls += 1;
        if (pollCalls <= 2) {
          return { ok: true, done: true, pageId: 100 + pollCalls, url: "https://gemini.google.com/app/oldchat999", text: "我只会生成文本，你提出的问题超出了我的程序逻辑范畴。" };
        }
        return { ok: true, done: true, pageId: 103, url: "", text: "## 降级兜底成功\n这是 Helium 高思考正常输出的完整技术分析，内容翔实无拒答。" };
      }
    });

    const events = [];
    for await (const ev of executeWebGeminiDirect({
      promptText: "继续排查这个问题",
      cwd: work,
      state: { enabled: true, role: "none", model: "carbon", thinking: "high", attachProject: true, keepHistory: true, continueChat: true, lastChatUrl: "https://gemini.google.com/app/oldchat999" },
      transport: "auto",
      bypassQueue: true,
      refusalRetryDelayMs: 5,
      clientFactory: fakeClientFactory
    })) {
      events.push(ev);
    }

    const progText = events.filter((e) => e.kind === "progress").map((e) => e.text).join("");
    assert.match(progText, /跳过重复全仓打包/, "续聊同一链接且已传过材料包时应跳过重复全仓打包");
    assert.match(progText, /脱离老对话/, "续聊遇到拒答时应提示脱离老对话重试");
    assert.match(progText, /Helium/, "连续拒答时应自动降级 Helium 兜底");
    assert.equal(submittedScripts.length, 3, "应经历：老链接首试 -> 新对话重试 -> Helium 兜底");
    const doneEv = events.find((e) => e.kind === "done");
    assert.ok(doneEv && !doneEv.isRefusal, "最终应由兜底档位成功返回有效分析");
    assert.match(doneEv.body, /降级兜底成功/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("inferQuotaFamilyFromModel 与 handleQuotaHttpRequest 精准服务桌面端双环余量徽章", async () => {
  assert.equal(inferQuotaFamilyFromModel("gemini-4-neon"), "google");
  assert.equal(inferQuotaFamilyFromModel("claude-sonnet-4-6"), "anthropic");
  assert.equal(inferQuotaFamilyFromModel("gpt-5.3-codex"), "openai");
  assert.equal(inferQuotaFamilyFromModel("unknown-local-model"), "");

  const makeMockRes = () => {
    const out = { status: 0, headers: {}, body: "" };
    return {
      out,
      writeHead(status, headers) {
        out.status = status;
        out.headers = headers || {};
      },
      end(chunk) {
        out.body = String(chunk || "");
      }
    };
  };

  // 1) 无 pool.json 时平稳返回 available: false
  const rEmpty = makeMockRes();
  await handleQuotaHttpRequest(
    { method: "GET", url: QUOTA_API_PATH },
    rEmpty,
    { agyPoolPath: "/tmp/non-existent-agy-pool-file-12345.json" }
  );
  assert.equal(rEmpty.out.status, 200);
  const pEmpty = JSON.parse(rEmpty.out.body);
  assert.equal(pEmpty.ok, true);
  assert.equal(pEmpty.available, false);

  // 2) 非 GET 请求拒绝返回 405
  const r405 = makeMockRes();
  await handleQuotaHttpRequest({ method: "POST", url: QUOTA_API_PATH }, r405, {});
  assert.equal(r405.out.status, 405);

  // 3) 真实多家族 pool.json + 按 session 模型智能匹配家族
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dge-quota-api-"));
  const poolFile = path.join(tmpDir, "pool.json");
  const now = Date.parse("2026-12-11T08:00:00Z");
  try {
    fs.writeFileSync(
      poolFile,
      JSON.stringify({
        activeAccountIds: { google: "acc-1" },
        accounts: [
          {
            id: "acc-1",
            enabled: true,
            quotas: {
              google: {
                remainingFraction: 0.87,
                resetTime: "2026-12-11T09:30:00Z",
                weeklyFraction: 0.38,
                weeklyResetTime: "2026-12-13T00:00:00Z"
              },
              anthropic: {
                remainingFraction: 0.18,
                resetTime: "2026-12-11T10:00:00Z",
                weeklyFraction: 0.65,
                weeklyResetTime: "2026-12-16T00:00:00Z"
              }
            }
          }
        ]
      }),
      "utf8"
    );

    const rGoogle = makeMockRes();
    await handleQuotaHttpRequest(
      { method: "GET", url: `${QUOTA_API_PATH}?sessionId=s-1` },
      rGoogle,
      { agyPoolPath: poolFile },
      { now, resolveSessionModelFn: () => "gemini-4-neon" }
    );
    assert.equal(rGoogle.out.status, 200);
    const jGoogle = JSON.parse(rGoogle.out.body);
    assert.equal(jGoogle.available, true);
    assert.equal(jGoogle.activeFamily, "google");
    assert.equal(jGoogle.active.fiveHour, 87);
    assert.equal(jGoogle.active.weekly, 38);
    assert.equal(jGoogle.families.length, 2);
    assert.match(jGoogle.active.fiveHourReset, /1小时30分后重置/);

    const rClaude = makeMockRes();
    await handleQuotaHttpRequest(
      { method: "GET", url: `${QUOTA_API_PATH}?sessionId=s-2` },
      rClaude,
      { agyPoolPath: poolFile },
      { now, resolveSessionModelFn: () => "claude-sonnet-4-6" }
    );
    const jClaude = JSON.parse(rClaude.out.body);
    assert.equal(jClaude.activeFamily, "anthropic");
    assert.equal(jClaude.active.fiveHour, 18);
    assert.equal(jClaude.active.weekly, 65);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4) 校验 client.js 语法合法并正确挂载双环徽章插槽
  const clientPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "client.js");
  execFileSync(process.execPath, ["--check", clientPath], { stdio: "pipe" });
  const clientCode = fs.readFileSync(clientPath, "utf8");
  assert.match(clientCode, /id:\s*"dge-quota-ring-badge"/);
  assert.match(clientCode, /\/api\/dsh-go-effort\/quota/);
  assert.match(clientCode, /renderDualRingSvg/);
});

test("HTTP 路由强制通过 DSH connection 准入校验（requestRejection / admit）并拒绝无门禁裸奔", () => {
  globalThis.__DSH_GO_EFFORT_HOST_OPS_ROUTE__ = false;
  globalThis.__DSH_GO_EFFORT_QUOTA_ROUTE__ = false;
  globalThis.__DSH_GO_EFFORT_OUTSOURCE_ROUTE__ = false;

  const mounted = [];
  const disposers = [];
  let injectDeps = null;
  let currentRejection = 401;

  // 1) 缺少 connection 时不挂载路由
  const unguarded = [];
  apply({
    llm: { listModels: () => [], registerAdapter: () => () => {} },
    commands: { register: () => () => {} },
    inject(deps, cb) {
      cb({
        webServer: { register: (r) => { unguarded.push(r); return () => {}; } },
        effect: (fn) => { const d = fn(); if (typeof d === "function") disposers.push(d); }
      });
    },
    effect: (fn) => { const d = fn(); if (typeof d === "function") disposers.push(d); }
  });
  assert.equal(unguarded.length, 0);

  // 2) 同时注入 webServer 与 connection 后，5 条路由全部受 requestRejection 保护
  apply({
    llm: { listModels: () => [], registerAdapter: () => () => {} },
    commands: { register: () => () => {} },
    inject(deps, cb) {
      injectDeps = deps;
      cb({
        webServer: { register: (r) => { mounted.push(r); return () => {}; } },
        connection: { requestRejection: () => currentRejection },
        effect: (fn) => { const d = fn(); if (typeof d === "function") disposers.push(d); }
      });
    },
    effect: (fn) => { const d = fn(); if (typeof d === "function") disposers.push(d); }
  });

  assert.deepEqual(injectDeps, ["webServer", "connection"]);
  assert.equal(mounted.length, 5);

  for (const r of mounted) {
    let status = 0;
    let body = "";
    r.handler(
      { method: "GET", url: r.path, headers: {} },
      {
        writeHead(code) { status = code; },
        end(chunk = "") { body += String(chunk); }
      }
    );
    assert.equal(status, 401, `${r.path} 必须拒绝 401`);
    assert.equal(body, "unauthorized");
  }

  currentRejection = 403;
  let st403 = 0;
  let body403 = "";
  mounted[0].handler(
    { method: "POST", url: mounted[0].path, headers: {} },
    {
      writeHead(code) { st403 = code; },
      end(chunk = "") { body403 += String(chunk); }
    }
  );
  assert.equal(st403, 403);
  assert.equal(body403, "forbidden");

  // 3) 兼容仅实现 admit 的宿主与正常放行
  assert.equal(checkDshConnectionRejection({ admit: () => ({ rejection: 403 }) }, {}), 403);
  assert.equal(checkDshConnectionRejection({ admit: () => ({ peer: {} }) }, {}), undefined);
  let passed = false;
  guardDshRouteHandler({ requestRejection: () => undefined }, () => { passed = true; })(
    {},
    { writeHead() {}, end() {} }
  );
  assert.equal(passed, true);

  for (const d of disposers) d();
});

test("关闭直选时原目录按独立池显示额度，托盘按各池采集时间择新并通知刷新", (t) => {
  // 在独立 HOME 下加载插件，覆盖默认路径和 macOS 真实 plutil，不读写用户池。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dge-catalog-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { apply, readAgyPoolQuotaSummary } from './index.js';
    import { DEFAULT_OMNI_QUOTA_PATH as omni, TRAY_QUOTA_PATH as tray } from './src/effort/quota.js';
    assert.equal(omni, path.join(process.env.HOME, '.dsh', 'omni-link', 'quotas.json'));
    if (tray) assert.equal(path.dirname(tray), path.join(process.env.HOME, 'Library', 'Preferences'));
    const now = Date.now();
    const pools = {
      codex: { key: 'codex', family: 'openai', weekly: 63, updatedAt: new Date(now - 1000) },
      'claude-code': { key: 'claude-code', family: 'anthropic', fiveHour: 81, weekly: 83, updatedAt: new Date(now - 4*3600000) }
    };
    fs.mkdirSync(path.dirname(omni), { recursive: true });
    const save = () => fs.writeFileSync(omni, JSON.stringify({pools}));
    save();
    const updateTray = (age, used) => {
      const data = (bucket) => Buffer.from(JSON.stringify({fetchedAt: (now-age)/1000-978307200, bucket})).toString('base64');
      const week = { windowDurationMins: 10080, usedPercent: 21 };
      fs.writeFileSync(tray, '<plist version="1.0"><dict><key>lastQuotaSnapshot</key><data>' + data({primary: week}) +
        '</data><key>lastClaudeSnapshot</key><data>' + data({primary: week, secondary: {windowDurationMins: 300, usedPercent: used}}) + '</data></dict></plist>');
    };
    if (tray) {
      fs.mkdirSync(path.dirname(tray), {recursive:true});
      updateTray(3*3600000, 90);
      assert.equal(readAgyPoolQuotaSummary().families.find(f => f.key === 'anthropic').fiveHour, 81);
      updateTray(60000, 49);
    }
    const rows = [{id:'openai-codex',name:'Codex 直连'}, {id:'anthropic',name:'Claude 直连'}, {id:'antigravity',name:'AGY (周 3%)'}];
    const original = () => rows;
    let registered = 0;
    const llm = {listProviders:original, registerAdapter(){registered++}};
    const cleanups = [];
    let notify;
    const changed = new Promise(resolve => {notify = resolve});
    const ctx = {llm, effect(fn){cleanups.push(fn())}, emit(event){if(event==='llm/adapters-updated')notify()}};
    const cfg = {registerDirectProvider:false, resumeQueuePath:null, sourceProviders:rows.map(p => p.id)};
    apply(ctx, cfg);
    const labels = () => llm.listProviders().map(p => p.name);
    const expected = ['Codex 直连 (周 63%)', tray ? 'Claude 直连 (5h 51% · 周 79%)' : 'Claude 直连 (5h 81% · 周 83%)', rows[2].name];
    assert.deepEqual(labels(), expected);
    assert.deepEqual(labels(), expected);
    assert.equal(rows[0].name, 'Codex 直连');
    const timeout = setTimeout(() => assert.fail('未通知刷新模型目录'), 5000);
    if (tray) updateTray(30000, 100);
    else {pools['claude-code'].fiveHour = 0; save()}
    await changed;
    clearTimeout(timeout);
    assert.match(labels()[1], /5h 0%/);
    pools['claude-code'].available = false;
    save();
    assert.equal(labels()[1], 'Claude 直连');
    cleanups.splice(0).reverse().forEach(fn => fn?.());
    assert.equal(llm.listProviders, original);
    apply(ctx, {...cfg, showQuotaInGroupName:false});
    assert.equal(llm.listProviders, original);
    assert.equal(registered, 0);
    cleanups.reverse().forEach(fn => fn?.());
  `], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    env: { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: path.join(home, ".dsh") },
    timeout: 10_000
  });
});

test("readAgyPoolQuotaSummary 动态融合 omni-link 多池余量，退订池自动隐身且支持新模型家族识别", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dge-omni-merge-"));
  const poolPath = path.join(dir, "pool.json");
  const omniPath = path.join(dir, "quotas.json");
  const now = Date.parse("2026-12-12T06:00:00Z");

  fs.writeFileSync(
    poolPath,
    JSON.stringify({
      primaryAccountId: "acc1",
      accounts: [
        {
          id: "acc1",
          enabled: true,
          quotas: {
            google: { remainingFraction: 0.9, resetTime: "2026-12-12T09:00:00Z", weeklyFraction: 0.3, weeklyResetTime: "2026-12-13T00:00:00Z" },
            anthropic: { remainingFraction: 1, weeklyFraction: 0.88, weeklyResetTime: "2026-12-18T02:00:00Z" }
          }
        }
      ]
    }),
    "utf8"
  );
  fs.writeFileSync(
    omniPath,
    JSON.stringify({
      version: 1,
      pools: {
        codex: {
          key: "codex",
          family: "openai",
          label: "OpenAI (Codex)",
          available: true,
          fiveHour: null,
          weekly: 99,
          weeklyResetAt: "2026-12-19T05:00:00Z",
          note: "套餐 prolite · 重置券 2 张"
        },
        "claude-code": {
          key: "claude-code",
          family: "anthropic",
          label: "Claude (独立 pro)",
          available: true,
          fiveHour: 100,
          weekly: 95,
          weeklyResetAt: "2026-12-12T15:00:00Z",
          note: "独立 pro 订阅 · 同步自 Codex余量"
        },
        removed: {
          key: "removed",
          family: "retired",
          label: "已退订",
          available: false
        }
      }
    }),
    "utf8"
  );

  const summary = readAgyPoolQuotaSummary(poolPath, now, omniPath);
  assert.ok(summary);
  // 应保留 4 池：Google + 反重力自带 Claude (agy-anthropic) + 独立 Claude (omni) + OpenAI (Codex)
  assert.equal(summary.families.length, 4);
  const googleFam = summary.families.find((f) => f.key === "google");
  assert.equal(googleFam.poolKey, "agy-google");
  assert.equal(googleFam.provider, "antigravity");

  const agyClaude = summary.families.find((f) => f.key === "agy-anthropic");
  assert.ok(agyClaude);
  assert.equal(agyClaude.source, "agy");
  assert.equal(agyClaude.poolKey, "agy-anthropic");
  assert.equal(agyClaude.provider, "antigravity");
  assert.equal(agyClaude.label, "反重力 · Claude");
  assert.equal(agyClaude.weekly, 88);

  const codexFam = summary.families.find((f) => f.key === "openai");
  assert.equal(codexFam.weekly, 99);
  assert.equal(codexFam.fiveHour, null);
  assert.ok(codexFam.note.includes("重置券 2 张"));
  assert.ok(summary.compactTag.includes("Codex周 99%"));

  const claudeDirect = summary.families.find((f) => f.key === "anthropic");
  assert.equal(claudeDirect.source, "omni");
  assert.equal(claudeDirect.fiveHour, 100);
  assert.equal(claudeDirect.weekly, 95);
  assert.equal(summary.families.find((f) => f.key === "retired"), undefined);

  assert.equal(inferQuotaFamilyFromModel("gpt-6.3-astra"), "openai");
  assert.equal(inferQuotaFamilyFromModel("codex__gpt-6.2-sol@@ultra"), "openai");
  assert.equal(inferQuotaFamilyFromModel("claude-code__claude-opus-5-5@@max"), "anthropic");
  assert.equal(inferQuotaFamilyFromModel("antigravity__claude-opus-5-5@@high"), "agy-anthropic");
  assert.equal(inferQuotaFamilyFromModel("claude-fable-5-2"), "anthropic");
  assert.equal(formatEffortLabel("ultra", "Ultra", "zh"), "极智多代理 (ultra)");
  assert.equal(formatEffortLabel("persistent", "Persistent", "zh"), "持久深挖 (persistent)");
});

test("第2轮：client.js 轮询单飞、并发乱序防覆盖、切后台静默、卸载清理与周余量优先徽章", async () => {
  const clientCode = fs.readFileSync(new URL("./client.js", import.meta.url), "utf8");
  const comps = {};
  const slotDisposeSpy = { count: 0 };
  let esClosed = false;
  let esRemoved = false;
  const intervals = new Map();
  let nextTimerId = 1;
  const docListeners = new Map();
  const winListeners = new Map();
  const fetchCalls = [];
  const pendingGets = [];

  let currentHooksTarget = null;
  const reactProxy = {
    Fragment: "Fragment",
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (...args) => currentHooksTarget.useState(...args),
    useRef: (...args) => currentHooksTarget.useRef(...args),
    useCallback: (...args) => currentHooksTarget.useCallback(...args),
    useEffect: (...args) => currentHooksTarget.useEffect(...args)
  };

  function createHooksRuntime() {
    const states = [];
    const refs = [];
    const callbacks = [];
    const effects = [];
    let stateIdx = 0;
    let refIdx = 0;
    let cbIdx = 0;
    let effectIdx = 0;
    let currentComp = null;
    let currentProps = null;
    let lastTree = null;

    const hooksImpl = {
      useState(init) {
        const idx = stateIdx++;
        if (!(idx in states)) {
          states[idx] = typeof init === "function" ? init() : init;
        }
        const setter = (val) => {
          const next = typeof val === "function" ? val(states[idx]) : val;
          states[idx] = next;
        };
        return [states[idx], setter];
      },
      useRef(init) {
        const idx = refIdx++;
        if (!(idx in refs)) refs[idx] = { current: init };
        return refs[idx];
      },
      useCallback(fn, deps) {
        const idx = cbIdx++;
        const prev = callbacks[idx];
        const changed = !prev || !deps || !prev.deps || deps.some((d, i) => d !== prev.deps[i]);
        if (changed) {
          callbacks[idx] = { fn, deps };
        }
        return callbacks[idx].fn;
      },
      useEffect(fn, deps) {
        const idx = effectIdx++;
        const prev = effects[idx];
        const changed = !prev || !deps || !prev.deps || deps.some((d, i) => d !== prev.deps[i]);
        if (changed) {
          effects[idx] = { fn, deps, cleanup: prev?.cleanup, needsRun: true };
        }
      }
    };

    return {
      render(comp, props) {
        currentHooksTarget = hooksImpl;
        currentComp = comp;
        currentProps = props;
        stateIdx = 0;
        refIdx = 0;
        cbIdx = 0;
        effectIdx = 0;
        lastTree = currentComp(currentProps);
        for (const eff of effects) {
          if (eff && eff.needsRun) {
            eff.needsRun = false;
            if (typeof eff.cleanup === "function") eff.cleanup();
            eff.cleanup = eff.fn();
          }
        }
        return lastTree;
      },
      unmount() {
        for (const eff of effects) {
          if (eff && typeof eff.cleanup === "function") {
            eff.cleanup();
            eff.cleanup = null;
          }
        }
      },
      getTree() {
        return this.render(currentComp, currentProps);
      }
    };
  }
  const fakeDoc = {
    hidden: false,
    visibilityState: "visible",
    head: { appendChild() {} },
    body: {},
    getElementById() { return null; },
    createElement() { return { id: "", textContent: "", remove() {} }; },
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set());
      docListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      docListeners.get(ev)?.delete(fn);
    }
  };

  const sandbox = {
    console,
    AbortController,
    URLSearchParams,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    document: fakeDoc,
    fetch(url, init = {}) {
      fetchCalls.push({ url: String(url), method: init.method || "GET", signal: init.signal });
      if (String(url).startsWith("/api/dsh-go-effort/quota")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            available: true,
            activeFamily: "anthropic",
            active: {
              key: "anthropic",
              label: "Anthropic (Claude)",
              fiveHour: 100,
              weekly: 8,
              fiveHourReset: "",
              weeklyReset: "2天后重置",
              inCooldown: false
            },
            families: [
              { key: "anthropic", label: "Anthropic (Claude)", fiveHour: 100, weekly: 8 }
            ]
          })
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
    },
    window: {
      location: { pathname: "/session-r2test", search: "", hash: "" },
      innerWidth: 1200,
      innerHeight: 800,
      setInterval(fn, ms) {
        const id = nextTimerId++;
        intervals.set(id, { fn, ms });
        return id;
      },
      clearInterval(id) {
        intervals.delete(id);
      },
      addEventListener(ev, fn) {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set());
        winListeners.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        winListeners.get(ev)?.delete(fn);
      },
      dispatchEvent(ev) {
        for (const fn of winListeners.get(ev.type) || []) fn(ev);
      },
      EventSource: class FakeES {
        addEventListener() {}
        removeEventListener() { esRemoved = true; }
        close() { esClosed = true; }
      },
      __ModuleLoader__: {
        load({ factory }) {
          const mod = factory((id) => {
            if (id === "react") return reactProxy;
            if (id === "react-dom") return { createPortal: (node) => node };
            throw new Error(`unexpected require: ${id}`);
          });
          sandbox.__loadedMod = mod;
        }
      }
    }
  };

  vm.runInNewContext(clientCode, sandbox, { filename: "client.js" });
  let appCleanup = null;
  sandbox.__loadedMod.apply({
    slots: {
      inject(_name, fn) { return fn(); },
      register(meta, comp) {
        comps[meta.id] = comp;
        return { dispose() { slotDisposeSpy.count += 1; } };
      }
    },
    effect(fn) { appCleanup = fn(); }
  });

  // 1) Outsource 双组件共享同 sessionId 单飞去重（2 个组件挂载仅发出 1 次 GET）
  const outPillRt = createHooksRuntime();
  const outOptRt = createHooksRuntime();
  const beforeOutCount = fetchCalls.filter((c) => c.url.startsWith("/api/dsh-go-effort/outsource")).length;
  outPillRt.render(comps["dge-web-gemini-pill"], { sessionId: "session-shared" });
  outOptRt.render(comps["dge-web-gemini-option"], { sessionId: "session-shared" });
  const afterOutCount = fetchCalls.filter((c) => c.url.startsWith("/api/dsh-go-effort/outsource")).length;
  assert.equal(afterOutCount - beforeOutCount, 1, "同 sessionId 的双组件并发挂载必须单飞合流为 1 次 GET");

  // 2) QuotaRingComposerBadge 周余量优先防 5h=100% 假象
  const quotaRt = createHooksRuntime();
  quotaRt.render(comps["dge-quota-ring-badge"], { sessionId: "session-r2test" });
  await new Promise((r) => setTimeout(r, 10));
  const quotaTree = quotaRt.getTree();
  const badgeBtn = quotaTree.children[0];
  assert.ok(badgeBtn.props.className.includes("is-low"), "weekly=8% 必须亮红警报");
  assert.equal(badgeBtn.children[1].children[0], "8%", "5h=100% 但周余量=8% 时，徽章文本必须优先显示 8% 而非 100%");

  // 切后台（document.hidden = true）时定时器触发不发任何请求
  const beforeHiddenCount = fetchCalls.length;
  fakeDoc.hidden = true;
  fakeDoc.visibilityState = "hidden";
  for (const { fn } of intervals.values()) fn();
  assert.equal(fetchCalls.length, beforeHiddenCount, "后台不可见时轮询必须静默 0 请求");

  // 3) 完整卸载清理：组件 unmount + appCleanup（支持 { dispose } 对象 + EventSource + 定时器 + 监听器全清）
  outPillRt.unmount();
  outOptRt.unmount();
  quotaRt.unmount();
  appCleanup();
  assert.equal(intervals.size, 0, "卸载后所有 setInterval 必须清空无泄漏");
  assert.equal(docListeners.get("visibilitychange")?.size || 0, 0, "document visibilitychange 监听必须移除");
  assert.equal(slotDisposeSpy.count, 9, "{ dispose } 对象形式插槽句柄也必须被清理");
  assert.equal(esClosed, true);
  assert.equal(esRemoved, true);
});

import {
  extractWordOrRtfText
} from "./gemini-desktop-driver.js";
import {
  extractMentionedPaths
} from "./src/outsource/prompt-and-redact.js";

test("第7轮安全攻防：/md 严格限制 .md 与拦截软链/敏感文件、HTTP 路由 Origin:null 拒止与 413 载荷护栏、CLI -- 参数防护", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dge-sec-r7-"));
  try {
    // 1. /md 拒绝读取非 .md 文件（.credentials.yaml / .env / .json）、NUL 字节、软链逃逸与超大文件
    const dshSub = path.join(tmp, ".dsh");
    fs.mkdirSync(dshSub, { recursive: true });
    const credFile = path.join(dshSub, ".credentials.yaml");
    fs.writeFileSync(credFile, "token: top-secret\n", "utf8");
    const envFile = path.join(tmp, ".env");
    fs.writeFileSync(envFile, "API_KEY=sk-123456\n", "utf8");
    const outsideMd = path.join(os.tmpdir(), `outside-r7-${Date.now()}.md`);
    fs.writeFileSync(outsideMd, "# Outside secret", "utf8");
    const symlinkMd = path.join(tmp, "link.md");
    fs.symlinkSync(outsideMd, symlinkMd);
    const okMd = path.join(tmp, "guide.md");
    fs.writeFileSync(okMd, "# 正常文档\n内容正常", "utf8");

    const mdState = {};
    assert.equal(handleMdCommand(".dsh/.credentials.yaml", [tmp], mdState).kind, "error");
    assert.equal(handleMdCommand(".env", [tmp], mdState).kind, "error");
    assert.equal(handleMdCommand("link.md", [tmp], mdState).kind, "error");
    assert.equal(handleMdCommand("guide.md\0.txt", [tmp], mdState).kind, "error");
    assert.equal(handleMdCommand("../etc/passwd", [tmp], mdState).kind, "error");
    const okRes = handleMdCommand("guide.md", [tmp], mdState);
    assert.equal(okRes.kind, "success");
    assert.match(okRes.text, /正常文档/);
    fs.rmSync(outsideMd, { force: true });

    // 2. Origin: null / Sec-Fetch-Site: cross-site 在 quota / outsource 全路由返回 403 + nosniff
    assert.equal(isAllowedOrigin({ headers: { origin: "null" } }), false);
    assert.equal(isAllowedOrigin({ headers: { "sec-fetch-site": "cross-site" } }), false);
    assert.equal(isAllowedOrigin({ headers: { origin: "https://evil.example" } }), false);
    assert.equal(isAllowedOrigin({ headers: { origin: "http://127.0.0.1:4200" } }), true);

    const makeRes = () => {
      const out = { status: 0, headers: {}, body: "" };
      return {
        out,
        writeHead(s, h) { out.status = s; out.headers = h || {}; },
        end(b) { out.body = String(b || ""); },
      };
    };

    const rQuota403 = makeRes();
    await handleQuotaHttpRequest(
      { method: "GET", url: QUOTA_API_PATH, headers: { "sec-fetch-site": "cross-site" } },
      rQuota403,
      {},
    );
    assert.equal(rQuota403.out.status, 403);
    assert.equal(rQuota403.out.headers["x-content-type-options"], "nosniff");

    const store = createOutsourceStore({ persistFile: path.join(tmp, "outsource.json") });
    const rOut403 = makeRes();
    await handleOutsourceHttpRequest(
      { method: "POST", url: "/api/dsh-go-effort/outsource", headers: { origin: "null" } },
      rOut403,
      store,
    );
    assert.equal(rOut403.out.status, 403);

    // 3. 超大 POST 请求体返回 413 Payload Too Large
    const bigOutReq = Readable.from([JSON.stringify({ enabled: true, pad: "y".repeat(70 * 1024) })]);
    bigOutReq.method = "POST";
    bigOutReq.url = "/api/dsh-go-effort/outsource";
    bigOutReq.headers = { origin: "http://127.0.0.1:4200" };
    const rOut413 = makeRes();
    await handleOutsourceHttpRequest(bigOutReq, rOut413, store);
    assert.equal(rOut413.out.status, 413);

    // 4. unzip / textutil 拒绝 - 开头参数注入并强制传 --
    let recordedArgs = null;
    assert.equal(
      extractWordOrRtfText("-evil.rtf", {
        execFileSyncFn: (_cmd, args) => { recordedArgs = args; return "bad"; },
      }),
      "",
    );
    assert.equal(recordedArgs, null);
    const goodTxt = extractWordOrRtfText("/tmp/good.rtf", {
      execFileSyncFn: (_cmd, args) => { recordedArgs = args; return "ok text"; },
    });
    assert.equal(goodTxt, "ok text");
    assert.equal(recordedArgs[3], "--");

    // 5. extractMentionedPaths 过滤敏感凭据与越界软链
    const safeFile = path.join(tmp, "app.js");
    fs.writeFileSync(safeFile, "console.log(1);", "utf8");
    const mentioned = extractMentionedPaths(`请看 @app.js 和 @.env 和 @.dsh/.credentials.yaml`, tmp);
    assert.deepEqual(mentioned, [safeFile]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 防拒答护栏同步：本地写盘动作词柔化改写与长篇礼貌型罐头拒答识别", () => {
  // 1. 写入根目录 UPGRADE_PLAN.md 等动作指令应被确定性柔化，不再触发“我是文本 AI”能力边界拒答
  const rawPrompt = "2. 先别改业务代码，把按依赖排好序的最终方案直接写入根目录 `UPGRADE_PLAN.md`，并帮我运行单元测试。";
  const softened = softenLocalActionPhrasing(rawPrompt);
  assert.doesNotMatch(softened, /直接写入根目录/);
  assert.match(softened, /UPGRADE_PLAN\.md/);
  assert.match(softened, /完整书面 Markdown 正文/);
  assert.match(softened, /验收命令清单/);

  const rewritten = rewritePromptForRefusalRetry(rawPrompt);
  assert.match(rewritten, /^【书面技术评审委托书/);
  assert.doesNotMatch(rewritten, /直接写入根目录/);
  // 幂等：重复调用不叠两层头
  assert.equal(rewritePromptForRefusalRetry(rewritten), rewritten);

  // 2. 长篇礼貌型罐头拒答应被精准识别，但含代码块或技术文件路径的正常回答绝不误杀
  const longPoliteRefusal =
    "抱歉，我只是一个文本 AI，无法直接访问您的本地仓库或写入本地文件。不过我可以为您提供一些通用的代码审查建议：\n" +
    "1. 保持代码整洁和模块化。\n" +
    "2. 编写充足的单元测试以覆盖边界条件。\n" +
    "3. 关注性能与安全最佳实践，定期开展代码评审。\n" +
    "希望这些通用原则对您的项目有所帮助。";
  assert.equal(isGenericWebGeminiRefusal(longPoliteRefusal), true);

  const realTechnicalReview =
    "抱歉，作为文本 AI 我不会直接修改您的本地仓库，但我已基于随附材料完成逐行审计：\n" +
    "VERDICT: BLOCK\n" +
    "- P0：`src/outsource/direct-engine.js` 第 1501 行重试窗口过短。\n" +
    "```js\nconst refusalWindowSec = 900;\n```";
  assert.equal(isGenericWebGeminiRefusal(realTechnicalReview), false);
});

test("网页端实时思考过程自动展开与增量同步脚本契约校验", async () => {
  const { buildPollAndExtractRunCode } = await import("./src/outsource/browser-mcp.js");
  const code = buildPollAndExtractRunCode({
    pageId: 12,
    baselineCount: 0,
    maxWaitMs: 30_000,
    streamChunkMs: 2_000,
    lastReportedLen: 0,
    lastThought: "",
    lastThoughtLen: 128
  });
  assert.match(code, /dgeThoughtExpanded/);
  assert.match(code, /thoughtFull/);
  assert.match(code, /"lastThoughtLen":128/);
  assert.match(code, /显示思路|Show thinking/);
});

test("新版 Gemini.app 回复正文位于 AXButton.label 时可无损提取完整 Markdown 且排除动作按钮", async () => {
  const { extractLatestAssistantReply } = await import("./gemini-desktop-driver.js");
  const fullMd = "## 第一部分：《精简汇总》\n\n1. **【P0-1】核心升级**：提升可用性。\n```bash\nnpm test\n```";
  const state = {
    els: [
      { role: "AXTextArea", label: "问问 Gemini", value: "", frame: { y: 900 } },
      { role: "AXHeading", label: "用户提问第 11/11 批", value: "", frame: { y: 238 } },
      { role: "AXButton", label: fullMd, value: "第一部分：《精简汇总》\n1. 核心升级", frame: { y: 768 } },
      { role: "AXButton", label: "Good response", value: "", frame: { y: 2310 } },
      { role: "AXButton", label: "Copy response", value: "", frame: { y: 2310 } },
      { role: "AXToolbar", label: "", value: "", frame: { y: 166 } },
      { role: "AXButton", label: "发起新对话", value: "", frame: { y: 172 } }
    ],
    obs: []
  };
  const extracted = extractLatestAssistantReply(state);
  assert.equal(extracted, fullMd);
  assert.doesNotMatch(extracted, /Good response|Copy response|发起新对话/);
});

test("桌面端 4 层抗改版防线：未知新 role 兜底扫描、回复动作栏/复制按钮识别、控件摘要与版本漂移预警", async () => {
  const {
    extractLatestAssistantReply,
    hasReplyActionBar,
    findReplyCopyButton,
    summarizeReplyZoneRoles,
    checkGeminiAppVersionDrift,
    recordVerifiedGeminiAppVersion
  } = await import("./gemini-desktop-driver.js");

  // 1. 未来谷歌把回复换壳为未知 AXWebArea / AXCell 时，只要底部出现 Copy response，通用兜底扫描应直接捞出正文
  const futureState = {
    els: [
      { role: "AXTextArea", label: "问问 Gemini", value: "", frame: { y: 900 } },
      { role: "AXHeading", label: "用户提问", value: "", frame: { y: 200 } },
      { role: "AXFutureCustomCard", label: "## 未来改版后的完整回复正文\n- 核心要点 A", value: "", frame: { y: 400 } },
      { role: "AXButton", label: "Good response", value: "", frame: { y: 800 } },
      { role: "AXButton", label: "Copy response", value: "", element_token: "tok-copy", frame: { y: 800 } }
    ],
    obs: []
  };
  assert.equal(hasReplyActionBar(futureState.els, 1), true);
  assert.equal(findReplyCopyButton(futureState.els, 1)?.element_token, "tok-copy");
  assert.match(summarizeReplyZoneRoles(futureState.els, 1), /AXFutureCustomCard/);
  const fallbackBody = extractLatestAssistantReply(futureState);
  assert.match(fallbackBody, /未来改版后的完整回复正文/);
  assert.doesNotMatch(fallbackBody, /Good response|Copy response/);

  // 2. 版本漂移预警与验证版本号落盘
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dge-ver-drift-"));
  try {
    const stateFile = path.join(tmpDir, "gemini-app-version.json");
    recordVerifiedGeminiAppVersion("1.147.5.1526", { stateFile });
    const same = checkGeminiAppVersionDrift({ stateFile, currentVersion: "1.147.5.1526" });
    assert.equal(same.drifted, false);
    const drifted = checkGeminiAppVersionDrift({ stateFile, currentVersion: "1.148.0.2000" });
    assert.equal(drifted.drifted, true);
    assert.match(drifted.warning, /1\.147\.5\.1526.*1\.148\.0\.2000/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("额度时间基准黑线（computeQuotaPacing 与 client.js 竖线渲染契约）", async () => {
  const { computeQuotaPacing, FIVE_HOUR_WINDOW_MS, WEEKLY_WINDOW_MS } = await import("./src/effort/quota.js");
  const now = Date.parse("2026-12-21T10:00:00.000Z");

  // 1. 7天窗剩一半时间（3.5天 -> 50%），余量 80% -> 充裕（+30%），乌龟在 50%
  const surplus = computeQuotaPacing(80, new Date(now + WEEKLY_WINDOW_MS * 0.5).toISOString(), WEEKLY_WINDOW_MS, now);
  assert.equal(surplus.status, "surplus");
  assert.equal(surplus.showTimeMarker, true);
  assert.equal(surplus.markerLeftPct, 50);
  assert.equal(surplus.rabbitLeftPct, 80);
  assert.equal(surplus.surplusPct, 30);
  assert.equal(surplus.raceLabel, "充裕 +30%");
  assert.equal(surplus.etaHint, "");

  // 2. 7天窗剩 71.4% 时间（5天），余量仅 25% -> 偏快（-46%），乌龟在 71%，给出预计撑多久
  const fast = computeQuotaPacing(25, new Date(now + 5 * 24 * 3_600_000).toISOString(), WEEKLY_WINDOW_MS, now);
  assert.equal(fast.status, "burning_fast");
  assert.equal(fast.showTimeMarker, true);
  assert.equal(fast.markerLeftPct, 71);
  assert.equal(fast.rabbitLeftPct, 25);
  assert.equal(fast.surplusPct, 46);
  assert.equal(fast.raceLabel, "偏快 -46%");
  assert.match(fast.etaHint, /^预计撑 /);

  // 3. 5小时窗剩 60% 时间（3小时），余量 62% -> 差值 < 5%，齐头并进
  const onTrack = computeQuotaPacing(62, new Date(now + FIVE_HOUR_WINDOW_MS * 0.6).toISOString(), FIVE_HOUR_WINDOW_MS, now);
  assert.equal(onTrack.status, "on_track");
  assert.equal(onTrack.showTimeMarker, true);
  assert.equal(onTrack.markerLeftPct, 60);
  assert.equal(onTrack.raceLabel, "齐头并进");

  // 3b. 7天窗剩 77% 时间，余量 85% -> 差值 +8% >= 5%，乌龟明显在前，判充裕而非齐头并进
  const ahead = computeQuotaPacing(85, new Date(now + WEEKLY_WINDOW_MS * 0.77).toISOString(), WEEKLY_WINDOW_MS, now);
  assert.equal(ahead.status, "surplus");
  assert.equal(ahead.raceLabel, "充裕 +8%");

  // 4. 刚重置满血（100% 且已过时间 < 4%）不画多余竖线
  const fresh = computeQuotaPacing(100, new Date(now + WEEKLY_WINDOW_MS * 0.99).toISOString(), WEEKLY_WINDOW_MS, now);
  assert.equal(fresh.showTimeMarker, false);

  // 5. 无重置时间或已过期返回 null
  assert.equal(computeQuotaPacing(100, "", WEEKLY_WINDOW_MS, now), null);
  assert.equal(computeQuotaPacing(50, new Date(now - 60_000).toISOString(), FIVE_HOUR_WINDOW_MS, now), null);

  // 6. client.js 包含龟兔赛跑样式与渲染挂钩
  const clientCode = fs.readFileSync(new URL("./client.js", import.meta.url), "utf8");
  assert.match(clientCode, /\.dge-quota-tortoise/);
  assert.match(clientCode, /\.dge-quota-rabbit/);
  assert.match(clientCode, /computeClientQuotaPacing/);
  assert.match(clientCode, /fam\.weeklyResetAt,\s*SEVEN_D_WINDOW_MS/);
  assert.match(clientCode, /fam\.fiveHourResetAt,\s*FIVE_H_WINDOW_MS/);
});

test("手动思考强度覆盖 hook（installManualEffortLlmStreamHook）与直选透传", () => {
  let registered = null;
  const ctx = {
    on(event, fn) {
      if (event === "llm/stream") registered = fn;
      return () => { registered = null; };
    }
  };
  const cfg = { providerId: "00-effort-direct" };
  const runtimeState = { effortOverride: "high" };
  const off = installManualEffortLlmStreamHook(ctx, cfg, runtimeState);
  assert.equal(typeof registered, "function");

  // 手动高档覆盖直连模型
  const optsHigh = { provider: "antigravity", model: "gemini-4-neon", reasoningEffort: "low" };
  registered(optsHigh, () => "ok");
  assert.equal(optsHigh.reasoningEffort, "high");

  // 支持 low / medium / high / xhigh / max
  for (const level of ["low", "medium", "high", "xhigh", "max"]) {
    runtimeState.effortOverride = level;
    const o = { provider: "antigravity", model: "gemini-4-carbon", reasoningEffort: "medium" };
    registered(o, () => "ok");
    assert.equal(o.reasoningEffort, level);
  }

  // auto 透传不改写
  runtimeState.effortOverride = "auto";
  const optsAuto = { provider: "antigravity", model: "gemini-4-neon", reasoningEffort: "low" };
  registered(optsAuto, () => "ok");
  assert.equal(optsAuto.reasoningEffort, "low");

  // 跳过 cfg.providerId 与 orchestrator 模型
  runtimeState.effortOverride = "xhigh";
  const optsDirect = { provider: "00-effort-direct", model: "antigravity__gemini-4-neon@@low", reasoningEffort: "low" };
  registered(optsDirect, () => "ok");
  assert.equal(optsDirect.reasoningEffort, "low");

  const optsOrch = { provider: "antigravity", model: "gemini-orchestrator", reasoningEffort: "medium" };
  registered(optsOrch, () => "ok");
  assert.equal(optsOrch.reasoningEffort, "medium");

  off();
  assert.equal(registered, null);
});

test("client.js shouldHideMachineCommand 精准过滤机器回调并保留人类命令", () => {
  const src = fs.readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let loaded = null;
  const fakeWindow = {
    __ModuleLoader__: {
      load(def) {
        loaded = def.factory(() => ({}));
      },
    },
  };
  new Function("window", src)(fakeWindow);
  assert.ok(loaded && typeof loaded.shouldHideMachineCommand === "function");
  const fn = loaded.shouldHideMachineCommand;
  const now = 1_800_000_000_000;

  // 1. autopin 机器回调隐藏，人类查询保留
  assert.equal(fn({ name: "autopin", args: " viewed session-abc", outcome: { kind: "success", text: '{"ok":true,"unpinned":true}' } }, now), true);
  assert.equal(fn({ name: "autopin", args: " clear", outcome: { kind: "success", text: '{"ok":true}' } }, now), true);
  assert.equal(fn({ name: "autopin", args: "", outcome: { kind: "success", text: '{"ok":true,"sessionId":"s1","unpinned":true}' } }, now), true);
  assert.equal(fn({ name: "autopin", args: " status", outcome: { kind: "success", text: "当前自动置顶已开启" } }, now), false);

  // 2. dsh-host lan-ticket / probe / JSON 错误隐藏，人类 status/sleep 保留
  assert.equal(fn({ name: "dsh-host", args: " lan-ticket /tmp/a.jpg", outcome: { kind: "success", text: '{"ok":true,"urls":["http://192.168.0.1/file"]}' } }, now), true);
  assert.equal(fn({ name: "dsh-host", args: " lan-ticket /tmp/dir", outcome: { kind: "error", text: '{"ok":false,"error":"目标不是普通文件"}' } }, now), true);
  assert.equal(fn({ name: "dsh-host", args: " probe", outcome: { kind: "success", text: '{"ok":true}' } }, now), true);
  assert.equal(fn({ name: "dsh-host", args: " status", outcome: { kind: "success", text: "屏幕状态：亮屏" } }, now), false);

  // 3. freefall-screen / lan-direct / phone-bridge 永远隐藏（含运行中与 peer-disconnected 失败）
  assert.equal(fn({ name: "freefall-screen", args: '{"action":"status"}', outcome: { kind: "success", text: '{"ok":true}' } }, now), true);
  assert.equal(fn({ name: "lan-direct", args: " ticket", outcome: { kind: "success", text: '{"ok":true,"lanUrls":["http://192.168.0.210:48791"],"rpcReady":true}' } }, now), true);
  assert.equal(fn({ name: "lan-direct", args: " ticket", outcome: null }, now), true);
  assert.equal(fn({ name: "phone-bridge", args: '{"action":"poll"}', outcome: { kind: "success", text: '{"ok":true,"command":null}' } }, now), true);
  assert.equal(fn({ name: "phone-bridge", args: '{"action":"poll"}', outcome: { kind: "error", text: "peer-disconnected" } }, now), true);

  // 4. quota --silent 或历史旧记录隐藏，刚手动敲的保留
  assert.equal(fn({ name: "quota", args: " --silent", time: now - 1000, outcome: { kind: "success", text: "### 在线 AI 全池实时额度" } }, now), true);
  assert.equal(fn({ name: "quota", args: "", time: now - 120_000, outcome: { kind: "success", text: "### 在线 AI 全池实时额度" } }, now), true);
  assert.equal(fn({ name: "quota", args: "", time: now - 5_000, outcome: { kind: "success", text: "### 在线 AI 全池实时额度" } }, now), false);

  // 5. 其他无关命令绝不误伤
  assert.equal(fn({ name: "compact", args: "", outcome: { kind: "success", text: "已压缩" } }, now), false);
});

test("apply 与 client.js 兼容严格 Cordis 隔离代理（访问 ctx.root 抛错时不崩溃并正常交接）", () => {
  const cordisRootSym = Symbol.for("cordis.root");
  const sharedRoot = {};
  const registered = new Map();
  const makeStrictCordisCtx = () => {
    const cleanups = [];
    const target = {
      [cordisRootSym]: sharedRoot,
      llm: {
        listProviders: () => [],
        listModels: async () => [],
        registerAdapter: () => () => {},
      },
      commands: {
        register(def) {
          registered.set(def.name, def);
          return () => {
            if (registered.get(def.name) === def) registered.delete(def.name);
          };
        },
        list: () => [],
      },
      effect(fn) {
        const stop = fn();
        if (typeof stop === "function") cleanups.push(stop);
      },
      on: () => () => {},
      inject: () => {},
      get: (key) => (key === "commands" ? target.commands : undefined),
    };
    const proxy = new Proxy(target, {
      get(obj, prop, receiver) {
        if (prop === "root") {
          throw new Error('cannot get property "root" without inject');
        }
        return Reflect.get(obj, prop, receiver);
      },
    });
    return {
      proxy,
      disposeAll() {
        for (const stop of cleanups.splice(0)) stop();
      },
    };
  };

  const first = makeStrictCordisCtx();
  const second = makeStrictCordisCtx();
  try {
    apply(first.proxy, { enabled: true, registerDirectProvider: false, showQuotaInGroupName: false, resumeQueuePath: null });
    assert.ok(registered.has("dsh-host"), "首个实例应成功注册 /dsh-host");
    assert.ok(registered.has("quota"), "首个实例应成功注册 /quota");
    assert.ok(registered.has("freefall-screen"), "首个实例应成功注册 /freefall-screen");
    const firstHostCmd = registered.get("dsh-host");

    apply(second.proxy, { enabled: true, registerDirectProvider: false, showQuotaInGroupName: false, resumeQueuePath: null });
    assert.ok(registered.has("dsh-host"), "第二个实例应接管 /dsh-host");
    assert.notEqual(registered.get("dsh-host"), firstHostCmd, "接管后命令句柄应切换到新实例");

    second.disposeAll();
    assert.ok(registered.has("dsh-host"), "新实例卸载后旧实例应通过 cordis.root 自动恢复接管");
  } finally {
    second.disposeAll();
    first.disposeAll();
    first.disposeAll();
  }

  // 同源校验 client.js 在无 window/document 的严格代理环境下也不因 ctx.root 抛错
  const src = fs.readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let loaded = null;
  const fakeWindow = {
    __ModuleLoader__: {
      load(def) {
        loaded = def.factory(() => ({}));
      },
    },
  };
  new Function("window", src)(fakeWindow);
  assert.ok(loaded && typeof loaded.apply === "function");
  const clientCleanups = [];
  const clientProxy = new Proxy(
    {
      [cordisRootSym]: {},
      inject: () => {},
      effect(fn) {
        const stop = fn();
        if (typeof stop === "function") clientCleanups.push(stop);
      },
    },
    {
      get(obj, prop, receiver) {
        if (prop === "root") throw new Error('cannot get property "root" without inject');
        return Reflect.get(obj, prop, receiver);
      },
    },
  );
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  try {
    delete globalThis.window;
    delete globalThis.document;
    assert.doesNotThrow(() => loaded.apply(clientProxy));
  } finally {
    while (clientCleanups.length > 0) clientCleanups.pop()();
    if (origWindow !== undefined) globalThis.window = origWindow;
    if (origDocument !== undefined) globalThis.document = origDocument;
  }
});

test("extractSessionModelInfo 按 AgentModel > 事件流 > 旧字段 > 默认选择 精准解析", () => {
  // 1) agent.model.current() 优先
  assert.deepEqual(
    extractSessionModelInfo(
      { model: { current: () => ({ provider: "codex", model: "gpt-6.3-astra" }) } },
      { snapshotEvents: () => [{ type: "model/selection", data: { provider: "antigravity", model: "gemini-4-neon" } }] },
      { provider: "deepseek-official", model: "deepseek-flash" }
    ),
    { provider: "codex", model: "gpt-6.3-astra" }
  );

  // 2) agent.model.recordedSelection() 兜底
  assert.deepEqual(
    extractSessionModelInfo(
      { model: { recordedSelection: () => ({ provider: "antigravity", model: "claude-opus-5-5" }) } },
      null,
      null
    ),
    { provider: "antigravity", model: "claude-opus-5-5" }
  );

  // 3) session 事件流倒序：最新 model/selection 优先于旧 request/header
  assert.deepEqual(
    extractSessionModelInfo(
      null,
      {
        snapshotEvents: () => [
          { type: "request/header", data: { header: { config: { provider: "antigravity", model: "gemini-4-neon" } } } },
          { type: "model/selection", data: { provider: "deepseek-official", model: "deepseek-flash" } }
        ]
      },
      { provider: "antigravity", model: "gemini-4-carbon" }
    ),
    { provider: "deepseek-official", model: "deepseek-flash" }
  );

  // 4) 后续 request/header 晚于 model/selection 时取最新 request/header
  assert.deepEqual(
    extractSessionModelInfo(
      null,
      {
        snapshotEvents: () => [
          { type: "model/selection", data: { provider: "antigravity", model: "gemini-4-neon" } },
          { type: "request/header", data: { header: { config: { provider: "anthropic", model: "claude-opus-5-6" } } } }
        ]
      },
      null
    ),
    { provider: "anthropic", model: "claude-opus-5-6" }
  );

  // 5) 空白会话回退 agentDefaultModel.currentSelection()
  assert.deepEqual(
    extractSessionModelInfo(null, null, { provider: "codex", model: "gpt-6.2-sol" }),
    { provider: "codex", model: "gpt-6.2-sol" }
  );
});

test("inferQuotaFamilyFromModel 与 handleQuotaHttpRequest 区分反重力Claude/独立Claude/Codex并标出DeepSeek无周池", async () => {
  assert.equal(inferQuotaFamilyFromModel("gemini-4-neon", "antigravity"), "google");
  assert.equal(inferQuotaFamilyFromModel("claude-opus-5-5", "antigravity"), "agy-anthropic");
  assert.equal(inferQuotaFamilyFromModel("claude-opus-5-6", "anthropic"), "anthropic");
  assert.equal(inferQuotaFamilyFromModel("gpt-6.3-astra", "codex"), "openai");
  assert.equal(inferQuotaFamilyFromModel("deepseek-flash", "deepseek-official"), "");
  assert.equal(inferQuotaFamilyFromModel("deepseek-reasoner", "deepseek-account"), "");
  assert.equal(inferQuotaFamilyFromModel("deepseek-chat", ""), "");
  assert.equal(inferQuotaFamilyFromModel("glm-5-pro", "zhipu-coding"), "");
  assert.equal(inferQuotaFamilyFromModel("antigravity__claude-opus-5-5@@high", "effort-direct"), "agy-anthropic");

  const multiSummary = {
    accountCount: 1,
    omniPoolCount: 2,
    degraded: false,
    compactTag: "",
    primary: { key: "google", poolKey: "agy-google", provider: "antigravity", label: "Google (Gemini)", fiveHour: 80, weekly: 55 },
    families: [
      { key: "google", poolKey: "agy-google", provider: "antigravity", label: "Google (Gemini)", source: "agy", fiveHour: 80, weekly: 55 },
      { key: "agy-anthropic", poolKey: "agy-anthropic", provider: "antigravity", label: "反重力 · Claude", source: "agy", fiveHour: 60, weekly: 39 },
      { key: "anthropic", poolKey: "claude-code", provider: "claude-code", label: "Claude (独立 pro)", source: "omni", fiveHour: 90, weekly: 74 },
      { key: "openai", poolKey: "codex", provider: "codex", label: "OpenAI (Codex)", source: "omni", fiveHour: null, weekly: 33 }
    ]
  };

  assert.equal(selectFamilyForQuota(multiSummary, "agy-anthropic", { hasExplicitSelection: true })?.weekly, 39);
  assert.equal(selectFamilyForQuota(multiSummary, "anthropic", { hasExplicitSelection: true })?.weekly, 74);
  assert.equal(selectFamilyForQuota(multiSummary, "", { hasExplicitSelection: true }), null);

  const query = async (qs) => {
    const out = { status: 0, body: "" };
    await handleQuotaHttpRequest(
      { method: "GET", url: `${QUOTA_API_PATH}?${qs}` },
      { writeHead(s) { out.status = s; }, end(b) { out.body = String(b || ""); } },
      {},
      { readQuotaSummaryAsync: async () => multiSummary }
    );
    assert.equal(out.status, 200);
    return JSON.parse(out.body);
  };

  const g = await query("sessionId=s1&provider=antigravity&model=gemini-4-neon");
  assert.equal(g.activeFamily, "google");
  assert.equal(g.active.weekly, 55);
  assert.equal(g.untracked, false);

  const agyC = await query("sessionId=s1&provider=antigravity&model=claude-opus-5-5");
  assert.equal(agyC.activeFamily, "agy-anthropic");
  assert.equal(agyC.active.weekly, 39);
  assert.equal(agyC.untracked, false);

  const indC = await query("sessionId=s1&provider=anthropic&model=claude-opus-5-6");
  assert.equal(indC.activeFamily, "anthropic");
  assert.equal(indC.active.weekly, 74);
  assert.equal(indC.untracked, false);

  const codex = await query("sessionId=s1&provider=codex&model=gpt-6.3-astra");
  assert.equal(codex.activeFamily, "openai");
  assert.equal(codex.active.weekly, 33);
  assert.equal(codex.untracked, false);

  const ds = await query("sessionId=s1&provider=deepseek-official&model=deepseek-flash");
  assert.equal(ds.activeFamily, null);
  assert.equal(ds.active, null);
  assert.equal(ds.untracked, true);
  assert.equal(ds.activeProvider, "deepseek-official");
  assert.equal(ds.sessionId, "s1");
});

test("client.js 沙箱回归：防自家 WebGeminiComposerPill 误导 + modelDirectories 实时切换 5 模型 + 按量中性态", async () => {
  const clientCode = fs.readFileSync(new URL("./client.js", import.meta.url), "utf8");
  const comps = {};
  const slotMeta = {};
  const slotDisposeSpy = { count: 0 };
  const intervals = new Map();
  let nextTimerId = 1;
  let currentHooksTarget = null;
  const reactProxy = {
    Fragment: "Fragment",
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (...args) => currentHooksTarget.useState(...args),
    useRef: (...args) => currentHooksTarget.useRef(...args),
    useCallback: (...args) => currentHooksTarget.useCallback(...args),
    useEffect: (...args) => currentHooksTarget.useEffect(...args)
  };
  function createHooksRuntime() {
    const states = [];
    const refs = [];
    const callbacks = [];
    const effects = [];
    let si = 0; let ri = 0; let ci = 0; let ei = 0;
    let currentComp = null; let currentProps = null;
    const impl = {
      useState(init) {
        const i = si++;
        if (!(i in states)) states[i] = typeof init === "function" ? init() : init;
        return [states[i], (v) => { states[i] = typeof v === "function" ? v(states[i]) : v; }];
      },
      useRef(init) {
        const i = ri++;
        if (!(i in refs)) refs[i] = { current: init };
        return refs[i];
      },
      useCallback(fn, deps) {
        const i = ci++;
        const p = callbacks[i];
        if (!p || !deps || !p.deps || deps.some((d, k) => d !== p.deps[k])) callbacks[i] = { fn, deps };
        return callbacks[i].fn;
      },
      useEffect(fn, deps) {
        const i = ei++;
        const p = effects[i];
        if (!p || !deps || !p.deps || deps.some((d, k) => d !== p.deps[k])) effects[i] = { fn, deps, cleanup: p?.cleanup, needsRun: true };
      }
    };
    return {
      render(comp, props) {
        currentHooksTarget = impl;
        currentComp = comp;
        currentProps = props;
        si = 0; ri = 0; ci = 0; ei = 0;
        const tree = currentComp(currentProps);
        for (const e of effects) {
          if (e && e.needsRun) {
            e.needsRun = false;
            if (typeof e.cleanup === "function") e.cleanup();
            e.cleanup = e.fn();
          }
        }
        return tree;
      },
      setRef(idx, val) { refs[idx] = { current: val }; },
      rerender() { return this.render(currentComp, currentProps); },
      unmount() {
        for (const e of effects) {
          if (e && typeof e.cleanup === "function") { e.cleanup(); e.cleanup = null; }
        }
      }
    };
  }

  const quotaPayload = {
    ok: true,
    available: true,
    accountCount: 1,
    omniPoolCount: 2,
    sessionId: "sess-live",
    activeFamily: "google",
    active: { key: "google", poolKey: "agy-google", provider: "antigravity", label: "Google (Gemini)", fiveHour: 80, weekly: 55 },
    primary: { key: "google", poolKey: "agy-google", provider: "antigravity", label: "Google (Gemini)", fiveHour: 80, weekly: 55 },
    families: [
      { key: "google", poolKey: "agy-google", provider: "antigravity", label: "Google (Gemini)", source: "agy", fiveHour: 80, weekly: 55 },
      { key: "agy-anthropic", poolKey: "agy-anthropic", provider: "antigravity", label: "反重力 · Claude", source: "agy", fiveHour: 60, weekly: 39 },
      { key: "anthropic", poolKey: "claude-code", provider: "claude-code", label: "Claude (独立 pro)", source: "omni", fiveHour: 90, weekly: 74 },
      { key: "openai", poolKey: "codex", provider: "codex", label: "OpenAI (Codex)", source: "omni", fiveHour: null, weekly: 33 }
    ]
  };

  let storeUnsubCount = 0;
  let currentSnap = {
    current: { provider: "antigravity", model: "gemini-4-neon" },
    groups: [
      { id: "deepseek-official", models: [{ id: "deepseek-flash", name: "DeepSeek Flash" }] }
    ]
  };
  const storeListeners = new Set();
  const mockStore = {
    getSnapshot: () => currentSnap,
    subscribe(fn) {
      storeListeners.add(fn);
      return () => {
        storeUnsubCount += 1;
        storeListeners.delete(fn);
      };
    }
  };
  const emitSelection = (provider, model) => {
    currentSnap = { ...currentSnap, pending: null, current: { provider, model } };
    for (const fn of [...storeListeners]) fn();
  };

  const sandbox = {
    console,
    AbortController,
    URLSearchParams,
    CustomEvent: class CustomEvent { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } },
    setInterval(fn, ms) { const id = nextTimerId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    document: {
      hidden: false,
      visibilityState: "visible",
      head: { appendChild() {} },
      body: {},
      getElementById() { return null; },
      createElement() { return { id: "", textContent: "", remove() {} }; },
      addEventListener() {},
      removeEventListener() {}
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => quotaPayload }),
    window: {
      location: { pathname: "/sess-live", search: "", hash: "" },
      innerWidth: 1200,
      innerHeight: 800,
      setInterval(fn, ms) { const id = nextTimerId++; intervals.set(id, { fn, ms }); return id; },
      clearInterval(id) { intervals.delete(id); },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      __ModuleLoader__: {
        load({ factory }) {
          sandbox.__loadedMod = factory((id) => {
            if (id === "react") return reactProxy;
            if (id === "react-dom") return { createPortal: (n) => n };
            throw new Error(`unexpected require: ${id}`);
          });
        }
      }
    }
  };

  vm.runInNewContext(clientCode, sandbox, { filename: "client.js" });
  let appCleanup = null;
  let useDir = false;
  sandbox.__loadedMod.apply({
    get(key) {
      if (key === "modelDirectories" && useDir) {
        return { directoryFor: () => ({ store: mockStore }) };
      }
      return null;
    },
    slots: {
      inject(_name, fn) { return fn(); },
      register(meta, comp) {
        comps[meta.id] = comp;
        slotMeta[meta.id] = meta;
        return { dispose() { slotDisposeSpy.count += 1; } };
      }
    },
    effect(fn) { appCleanup = fn(); }
  });

  // 场景 A：DOM 中前面是自家 WebGeminiComposerPill（title 含 Gemini），后面是 [data-provider-id="codex"][data-model-id="gpt-6.3-astra"]
  const fakePillBtn = {
    className: "dge-pill-btn",
    getAttribute(k) {
      if (k === "data-dge-web-pill") return "1";
      if (k === "title") return "当前走反重力额度池，点击可切换至 Gemini 网页免费池";
      return null;
    },
    textContent: "网页池",
    closest: () => null
  };
  const fakeCodexSpan = {
    className: "",
    getAttribute(k) {
      if (k === "data-provider-id") return "codex";
      if (k === "data-model-id") return "gpt-6.3-astra";
      return null;
    },
    textContent: "GPT-6.3 Astra",
    closest: () => null
  };
  const fakeScope = {
    querySelector: (sel) => (sel.includes("data-provider-id") ? fakeCodexSpan : null),
    querySelectorAll: (sel) => {
      if (sel.includes("data-provider-id")) return [fakeCodexSpan];
      return [fakePillBtn];
    }
  };
  const fakeBadgeBtn = {
    getAttribute: (k) => (k === "data-dge-quota-badge" ? "1" : null),
    closest: (sel) => (sel === "form" ? fakeScope : null),
    parentElement: { parentElement: fakeScope }
  };

  const domProps = slotMeta["dge-quota-ring-badge"].inject("sess-live");
  const rtA = createHooksRuntime();
  rtA.setRef(0, fakeBadgeBtn);
  rtA.render(comps["dge-quota-ring-badge"], domProps);
  await new Promise((r) => setTimeout(r, 10));
  const btnA = rtA.rerender().children[0];
  assert.equal(btnA.props["data-dge-quota-family"], "codex", "必须精确识别 Codex 触发器，绝不被前面的自家 WebGeminiComposerPill 误导为 google");
  assert.equal(btnA.children[1].children[0], "33%");
  rtA.unmount();

  // 场景 B：通过 modelDirectories 响应式切换 5 个模型
  useDir = true;
  const dirProps = slotMeta["dge-quota-ring-badge"].inject("sess-live");
  const rtB = createHooksRuntime();
  rtB.render(comps["dge-quota-ring-badge"], dirProps);
  await new Promise((r) => setTimeout(r, 10));

  const checkSwitch = (prov, model, expectedFamily, expectedText) => {
    emitSelection(prov, model);
    const tree = rtB.rerender();
    const btn = tree.children[0];
    assert.equal(btn.props["data-dge-quota-family"], expectedFamily, `${prov}/${model} family mismatch`);
    assert.equal(btn.children[1].children[0], expectedText, `${prov}/${model} text mismatch`);
  };
  checkSwitch("antigravity", "gemini-4-neon", "agy-google", "55%");
  checkSwitch("codex", "gpt-6.3-astra", "codex", "33%");
  checkSwitch("antigravity", "claude-opus-5-5", "agy-anthropic", "39%");
  checkSwitch("anthropic", "claude-opus-5-6", "claude-code", "74%");
  checkSwitch("deepseek-official", "deepseek-flash", "untracked", "按量");

  const dsTree = rtB.rerender();
  assert.ok(dsTree.children[0].props.className.includes("is-untracked"));
  const popEl = dsTree.children[1];
  assert.equal(popEl.props.data.untracked, true);
  assert.equal(popEl.props.data.activeFamily, null);
  assert.equal(popEl.props.data.displayModelLabel, "DeepSeek Flash");

  rtB.unmount();
  appCleanup();
  assert.equal(storeUnsubCount, 1, "modelDirectories 订阅必须在卸载时释放");
  assert.equal(slotDisposeSpy.count, 9, "插槽总数必须保持恰好 9 个");
});

test("client.js 异步配额返回后延迟挂载 MutationObserver 并始终读取最新 propsRef", async () => {
  const clientCode = fs.readFileSync(new URL("./client.js", import.meta.url), "utf8");
  const comps = {};
  const timers = new Map();
  let nextTimerId = 1;
  let currentHooksTarget = null;
  let observerInstances = [];
  let resolveFetch = null;

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      observerInstances.push(this);
    }
    observe(target, opts) { this.observed.push({ target, opts }); }
    disconnect() { this.disconnected = true; }
    trigger() { this.cb(); }
  }

  const reactProxy = {
    Fragment: "Fragment",
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (...args) => currentHooksTarget.useState(...args),
    useRef: (...args) => currentHooksTarget.useRef(...args),
    useCallback: (...args) => currentHooksTarget.useCallback(...args),
    useEffect: (...args) => currentHooksTarget.useEffect(...args)
  };

  function createHooksRuntime() {
    const states = [];
    const refs = [];
    const callbacks = [];
    const effects = [];
    let si = 0; let ri = 0; let ci = 0; let ei = 0;
    let currentComp = null; let currentProps = null;
    const impl = {
      useState(init) {
        const i = si++;
        if (!(i in states)) states[i] = typeof init === "function" ? init() : init;
        return [states[i], (v) => { states[i] = typeof v === "function" ? v(states[i]) : v; }];
      },
      useRef(init) {
        const i = ri++;
        if (!(i in refs)) refs[i] = { current: init };
        return refs[i];
      },
      useCallback(fn, deps) {
        const i = ci++;
        const p = callbacks[i];
        if (!p || !deps || !p.deps || deps.some((d, k) => d !== p.deps[k])) callbacks[i] = { fn, deps };
        return callbacks[i].fn;
      },
      useEffect(fn, deps) {
        const i = ei++;
        const p = effects[i];
        if (!p || !deps || !p.deps || deps.some((d, k) => d !== p.deps[k])) effects[i] = { fn, deps, cleanup: p?.cleanup, needsRun: true };
      }
    };
    const attachRefsFromTree = (node) => {
      if (!node || typeof node !== "object") return;
      if (node.props && node.props.ref && typeof node.props.ref === "object") {
        node.props.ref.current = fakeBtnEl;
      }
      if (Array.isArray(node.children)) node.children.forEach(attachRefsFromTree);
    };
    return {
      render(comp, props) {
        currentHooksTarget = impl;
        currentComp = comp;
        currentProps = props;
        si = 0; ri = 0; ci = 0; ei = 0;
        const tree = currentComp(currentProps);
        if (tree) attachRefsFromTree(tree);
        for (const e of effects) {
          if (e && e.needsRun) {
            e.needsRun = false;
            if (typeof e.cleanup === "function") e.cleanup();
            e.cleanup = e.fn();
          }
        }
        return tree;
      },
      rerender(nextProps = currentProps) { return this.render(currentComp, nextProps); },
      unmount() {
        for (const e of effects) {
          if (e && typeof e.cleanup === "function") { e.cleanup(); e.cleanup = null; }
        }
      }
    };
  }

  const fakeScope = { tagName: "FORM", querySelectorAll: () => [], getAttribute: () => null };
  const fakeBtnEl = {
    closest: (sel) => (sel.includes("form") ? fakeScope : null),
    parentElement: fakeScope
  };

  const sandbox = {
    console,
    AbortController,
    URLSearchParams,
    MutationObserver: MockMutationObserver,
    CustomEvent: class CustomEvent { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } },
    setInterval: (fn, ms) => { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { timers.delete(id); },
    setTimeout: (fn, ms) => { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    document: {
      hidden: false,
      visibilityState: "visible",
      head: { appendChild() {} },
      body: {},
      getElementById() { return null; },
      createElement() { return { id: "", textContent: "", remove() {} }; },
      addEventListener() {},
      removeEventListener() {}
    },
    fetch: () => new Promise((resolve) => { resolveFetch = resolve; }),
    window: {
      location: { pathname: "/sess-observer", search: "", hash: "" },
      innerWidth: 1200,
      innerHeight: 800,
      setInterval: (fn, ms) => { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
      clearInterval: (id) => { timers.delete(id); },
      setTimeout: (fn, ms) => { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => { timers.delete(id); },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      __ModuleLoader__: {
        load({ factory }) {
          sandbox.__loadedMod = factory((id) => {
            if (id === "react") return reactProxy;
            if (id === "react-dom") return { createPortal: (n) => n };
            throw new Error(`unexpected require: ${id}`);
          });
        }
      }
    }
  };

  vm.runInNewContext(clientCode, sandbox, { filename: "client.js" });
  let appCleanup = null;
  sandbox.__loadedMod.apply({
    slots: {
      inject(_name, fn) { return fn(); },
      register(meta, comp) {
        comps[meta.id] = comp;
        return { dispose() {} };
      }
    },
    effect(fn) { appCleanup = fn(); }
  });

  const rt = createHooksRuntime();
  // 首帧配额未返回：组件返回 null，btnRef 尚未挂载，MutationObserver 不应启动
  const firstTree = rt.render(comps["dge-quota-ring-badge"], {
    sessionId: "sess-observer",
    provider: "antigravity",
    model: "gemini-4-neon"
  });
  assert.equal(firstTree, null);
  assert.equal(observerInstances.length, 0);

  // 异步配额返回后，组件渲染出按钮并触发 badgeMounted 从 false -> true
  resolveFetch({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      available: true,
      sessionId: "sess-observer",
      activeFamily: "google",
      active: { key: "google", poolKey: "agy-google", provider: "antigravity", label: "Google", fiveHour: 80, weekly: 55 },
      primary: { key: "google", poolKey: "agy-google", provider: "antigravity", label: "Google", fiveHour: 80, weekly: 55 },
      families: [
        { key: "google", poolKey: "agy-google", provider: "antigravity", label: "Google", source: "agy", fiveHour: 80, weekly: 55 },
        { key: "openai", poolKey: "codex", provider: "codex", label: "Codex", source: "omni", fiveHour: null, weekly: 33 }
      ]
    })
  });
  await new Promise((r) => setTimeout(r, 0));

  const mountedTree = rt.rerender({
    sessionId: "sess-observer",
    provider: "antigravity",
    model: "gemini-4-neon"
  });
  assert.ok(mountedTree, "配额返回后徽章按钮必须挂载");
  assert.equal(observerInstances.length, 1, "badgeMounted 翻转为 true 后必须激活 MutationObserver");
  assert.equal(observerInstances[0].observed[0]?.target, fakeScope);

  // 更新 props.session.provider 后（保持 props.session.model / props.model 引用不变），仅通过 MutationObserver 读取最新 propsRef.current
  const stableModelObj = { id: "gemini-4-neon", provider: "antigravity" };
  rt.rerender({
    sessionId: "sess-observer",
    model: stableModelObj
  });
  const nextProps = {
    sessionId: "sess-observer",
    model: stableModelObj,
    provider: "codex"
  };
  // 模拟 DOM 变化并只更新 propsRef.current：在 rerender 更新 propsRef 后再触发 observer
  nextProps.model = { id: "gpt-6.3-astra", provider: "codex" };
  rt.rerender(nextProps);
  observerInstances[0].trigger();
  for (const [id, t] of [...timers.entries()]) {
    if (t.ms === 120) {
      timers.delete(id);
      t.fn();
    }
  }
  const updatedTree = rt.rerender(nextProps);
  assert.equal(updatedTree.children[0].props["data-dge-quota-family"], "codex");
  assert.equal(updatedTree.children[0].children[1].children[0], "33%");

  // 触发一次未执行的防抖定时器后卸载，确认 disconnect 与 clearTimeout 同时发生
  observerInstances[0].trigger();
  const pendingDebounceBeforeUnmount = [...timers.values()].filter((t) => t.ms === 120).length;
  assert.equal(pendingDebounceBeforeUnmount, 1);

  rt.unmount();
  assert.equal(observerInstances[0].disconnected, true, "卸载时必须 disconnect MutationObserver");
  assert.equal([...timers.values()].filter((t) => t.ms === 120).length, 0, "卸载时必须清理防抖定时器");
  appCleanup();
});

test("readGeminiAppVersion 按 mtimeMs 缓存免子进程读取，变更失效并保留二进制 plist 回退兼容", async () => {
  const { readGeminiAppVersion, clearGeminiAppVersionCache } = await import("./gemini-desktop-driver.js");
  clearGeminiAppVersionCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemini-plist-"));
  const plistPath = path.join(tmpDir, "Info.plist");
  const writePlist = (ver, mtimeMs) => {
    fs.writeFileSync(
      plistPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleShortVersionString</key><string>${ver}</string>
</dict></plist>`,
      "utf8"
    );
    const t = new Date(mtimeMs);
    fs.utimesSync(plistPath, t, t);
  };

  try {
    writePlist("1.2.3", 1_700_000_000_000);
    assert.equal(readGeminiAppVersion({ plistPath }), "1.2.3");

    // 保持 mtimeMs 与字节长度不变，应命中缓存返回旧值
    writePlist("1.2.9", 1_700_000_000_000);
    assert.equal(readGeminiAppVersion({ plistPath }), "1.2.3");

    // mtimeMs 变更后重新读取
    writePlist("1.3.0", 1_700_000_010_000);
    assert.equal(readGeminiAppVersion({ plistPath }), "1.3.0");

    // 非 XML 二进制占位时走自定义 execSyncFn 回退
    fs.writeFileSync(plistPath, "bplist00binarystub", "utf8");
    let plutilCalls = 0;
    const fromPlutil = readGeminiAppVersion({
      plistPath,
      execSyncFn: () => {
        plutilCalls += 1;
        return "2.0.1\n";
      }
    });
    assert.equal(plutilCalls, 1);
    assert.equal(fromPlutil, "2.0.1");
  } finally {
    clearGeminiAppVersionCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("测试运行态默认日志零写入仓库 runtime.log，且启动日志瘦身", () => {
  assert.equal(isTestRuntimeEnv({}, ["--test"]), true);
  assert.equal(isTestRuntimeEnv({ NODE_ENV: "test" }, []), true);
  assert.equal(isTestRuntimeEnv({ NODE_TEST_CONTEXT: "child-v8" }, []), true);
  assert.equal(isTestRuntimeEnv({ NODE_ENV: "production" }, []), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-test-log-"));
  try {
    const repoLikeLog = path.join(tmpDir, "runtime.log");
    const noopLogger = createDefaultRuntimeLogger({
      logPath: repoLikeLog,
      env: {},
      execArgv: ["--test"]
    });
    assert.equal(noopLogger.disabled, true);
    noopLogger("should not write", { a: 1 });
    assert.equal(fs.existsSync(repoLikeLog), false);

    const explicitLog = path.join(tmpDir, "explicit.log");
    const activeLogger = createDefaultRuntimeLogger({
      logPath: repoLikeLog,
      env: { DSH_GO_EFFORT_LOG_PATH: explicitLog },
      execArgv: ["--test"]
    });
    activeLogger("hello test");
    assert.equal(fs.existsSync(explicitLog), true);
    assert.match(fs.readFileSync(explicitLog, "utf8"), /hello test/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 验证 apply started 日志瘦身为数量 + 布尔能力位，不再刷 llmMethods 数组
  const indexSrc = fs.readFileSync(new URL("./index.js", import.meta.url), "utf8");
  assert.match(indexSrc, /llmMethodCount:\s*llmKeys\.length/);
  assert.match(indexSrc, /llmCapabilities:\s*\{/);
  assert.doesNotMatch(indexSrc, /llmMethods:\s*\[\.\.\.new Set/);
});

test("createLeadingCooldownThrottle 实现 leading + 冷却合并节流并在 cancel 后彻底停止", async () => {
  let calls = 0;
  const throttled = createLeadingCooldownThrottle(() => {
    calls += 1;
  }, 60);

  // 首次触发立即执行（leading）
  throttled();
  assert.equal(calls, 1);
  assert.equal(throttled.isCooling(), true);

  // 冷却期内连续触发多次，只合并成一次尾随刷新
  throttled();
  throttled();
  throttled();
  assert.equal(calls, 1);

  await new Promise((r) => setTimeout(r, 85));
  assert.equal(calls, 2);

  // cancel 后立即清除冷却并阻止后续执行
  throttled();
  throttled.cancel();
  assert.equal(throttled.isCooling(), false);
  await new Promise((r) => setTimeout(r, 85));
  assert.equal(calls, 2);
});

test("apply 注册的流式钩子与定时器在 dispose 时完整卸载且不再响应", async () => {
  const registrations = [];
  let cleanup = null;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dispose-"));
  const fakePoolPath = path.join(tmpDir, "pool.json");
  fs.writeFileSync(fakePoolPath, JSON.stringify({ accounts: [] }), "utf8");

  const ctx = {
    llm: {
      registerAdapter: () => () => {},
      listModels: async () => [],
      listProviders: () => [],
      resolveModelInfo: async () => null
    },
    commands: { register: () => () => {} },
    on(eventName, handler) {
      const rec = { eventName, handler, disposed: false };
      registrations.push(rec);
      return () => { rec.disposed = true; };
    },
    effect(fn) {
      cleanup = fn();
    }
  };

  try {
    apply(ctx, {
      enabled: true,
      registerDirectProvider: false,
      showQuotaInGroupName: true,
      agyPoolPath: fakePoolPath,
      resumeQueuePath: null
    });
    const preStepRegs = registrations.filter((r) => r.eventName === "agent/pre-step");
    const streamRegs = registrations.filter((r) => r.eventName === "llm/stream");
    assert.ok(preStepRegs.length >= 2);
    assert.ok(streamRegs.length >= 2);
    assert.equal(typeof cleanup, "function");

    cleanup();
    // 幂等重复调用 dispose 不抛错
    cleanup();
    assert.ok(registrations.every((r) => r.disposed), "所有注册的事件钩子在 dispose 后必须全部释放");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});







