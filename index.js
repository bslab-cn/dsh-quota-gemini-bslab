import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createRotatingLogger } from "./src/common/logger.js";
import {
  DEFAULT_AGY_POOL_PATH,
  DEFAULT_OMNI_QUOTA_PATH,
  TRAY_QUOTA_PATH,
  createQuotaStateBus,
  readAgyPoolQuotaSummary,
  readAgyPoolQuotaSummaryAsync,
  formatQuotaMarkdown
} from "./src/effort/quota.js";
import {
  VALID_EFFORTS,
  isLlmAdapterLoaded,
  encodeEffortModelId,
  decodeEffortModelId,
  formatEffortLabel,
  extractEfforts,
  safeResolveModelInfo,
  resolveTargetSourceProviders,
  createEffortDirectAdapter
} from "./src/effort/adapter.js";
import {
  collectMarkdownFiles,
  handleMdCommand
} from "./src/commands/md-reader.js";
import {
  OUTSOURCE_API_PATH,
  WEB_GEMINI_MODELS,
  WEB_GEMINI_THINKING_LEVELS,
  WEB_GEMINI_ROLES,
  createOutsourceStore,
  createDirectTurnQueue,
  formatOutsourceShortBadge,
  normalizeWebGeminiModel,
  normalizeWebGeminiThinking,
  normalizeWebGeminiRole,
  getWebGeminiRoleInfo,
  installOutsourcePreStepHook,
  installOutsourceLlmStreamHook,
  streamDirectWebGeminiTurn,
  handleOutsourceHttpRequest,
  handleWebGeminiCommand,
  buildOutsourceSystemReminder,
  hasRealUserInput
} from "./outsource.js";
import {
  HOST_OPS_API_PATH,
  HOST_RELOAD_STREAM_PATH,
  createHostOpsController
} from "./host-ops.js";
import {
  FREEFALL_SCREEN_API_PATH,
  createFreefallScreenController
} from "./freefall-screen.js";
import { registerGoEffortDshGoNative } from "./dsh-go-native.js";

export const QUOTA_API_PATH = "/api/dsh-go-effort/quota";

export {
  HOST_OPS_API_PATH,
  HOST_RELOAD_STREAM_PATH,
  createHostOpsController,
  isAllowedOrigin,
  isTestRuntimeEnv,
  createDefaultRuntimeLogger,
  createLeadingCooldownThrottle,
  installManualEffortLlmStreamHook,
  inferQuotaFamilyFromModel,
  selectFamilyForQuota,
  extractSessionModelInfo,
  handleQuotaHttpRequest,
  OUTSOURCE_API_PATH,
  WEB_GEMINI_MODELS,
  WEB_GEMINI_THINKING_LEVELS,
  WEB_GEMINI_ROLES,
  createOutsourceStore,
  createDirectTurnQueue,
  formatOutsourceShortBadge,
  normalizeWebGeminiModel,
  normalizeWebGeminiThinking,
  normalizeWebGeminiRole,
  getWebGeminiRoleInfo,
  installOutsourcePreStepHook,
  installOutsourceLlmStreamHook,
  streamDirectWebGeminiTurn,
  handleOutsourceHttpRequest,
  handleWebGeminiCommand,
  buildOutsourceSystemReminder,
  hasRealUserInput,
  encodeEffortModelId,
  decodeEffortModelId,
  formatEffortLabel,
  readAgyPoolQuotaSummary,
  formatQuotaMarkdown,
  createEffortDirectAdapter,
  collectMarkdownFiles,
  handleMdCommand
};

export function checkDshConnectionRejection(connection, req) {
  if (!connection) return 401;
  if (typeof connection.requestRejection === "function") {
    return connection.requestRejection(req);
  }
  if (typeof connection.admit === "function") {
    const admission = connection.admit(req);
    return admission && "rejection" in admission ? admission.rejection : undefined;
  }
  return 401;
}

function isAllowedOrigin(req) {
  const secFetchSite = String(req?.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite === "cross-site") return false;
  const origin = req?.headers?.origin;
  if (!origin) return true;
  if (origin === "null") return false;
  if (origin.startsWith("dsh-app://")) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1" || parsed.hostname === "[::1]";
  } catch {
    return false;
  }
}

export function guardDshRouteHandler(connection, handler) {
  return (req, res, peer) => {
    const preAdmitted = Boolean(peer && typeof peer === "object" && !peer.signal?.aborted);
    if (!preAdmitted) {
      const rejection = checkDshConnectionRejection(connection, req);
      if (rejection !== undefined) {
        res.writeHead(rejection, {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store"
        });
        res.end(rejection === 401 ? "unauthorized" : "forbidden");
        return;
      }
    }
    return handler(req, res, peer);
  };
}

function hasDshConnectionGate(connection) {
  return Boolean(
    connection &&
      (typeof connection.requestRejection === "function" || typeof connection.admit === "function")
  );
}

export const name = "dsh-go-effort";
export const inject = ["llm", "commands"];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
    return typeof pkg?.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.9.0";
  } catch {
    return "0.9.0";
  }
})();
const RUNTIME_LOG_PATH = path.join(__dirname, "runtime.log");

function isTestRuntimeEnv(env = process.env, execArgv = process.execArgv) {
  return (
    Array.isArray(execArgv) && execArgv.includes("--test")
  ) || env?.NODE_ENV === "test" || Boolean(env?.NODE_TEST_CONTEXT);
}

function createDefaultRuntimeLogger({
  logPath = RUNTIME_LOG_PATH,
  env = process.env,
  execArgv = process.execArgv
} = {}) {
  const explicitLogPath = typeof env?.DSH_GO_EFFORT_LOG_PATH === "string" && env.DSH_GO_EFFORT_LOG_PATH.trim()
    ? path.resolve(env.DSH_GO_EFFORT_LOG_PATH.trim())
    : "";
  if (explicitLogPath) {
    return createRotatingLogger(explicitLogPath);
  }
  if (isTestRuntimeEnv(env, execArgv)) {
    const noop = () => {};
    noop.rotateNow = () => {};
    noop.logPath = logPath;
    noop.maxBytes = 0;
    noop.disabled = true;
    return noop;
  }
  return createRotatingLogger(logPath);
}

function createLeadingCooldownThrottle(fn, cooldownMs = 1000) {
  let timer = null;
  let pending = false;
  let disposed = false;

  const cancel = () => {
    disposed = true;
    pending = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const trigger = () => {
    if (disposed) return;
    if (timer) {
      pending = true;
      return;
    }
    fn();
    timer = setTimeout(() => {
      timer = null;
      if (disposed) {
        pending = false;
        return;
      }
      if (pending) {
        pending = false;
        trigger();
      }
    }, cooldownMs);
    timer.unref?.();
  };

  trigger.cancel = cancel;
  trigger.isCooling = () => Boolean(timer);
  return trigger;
}

const writeLog = createDefaultRuntimeLogger();
const NATIVE_REFRESH_COOLDOWN_MS = 1000;

const DEFAULT_PROVIDER_ID = "effort-direct";
const DEFAULT_PROVIDER_NAME = "思考强度直选";
const DEFAULT_SOURCE_PROVIDERS = ["antigravity"];
const DEFAULT_PIN_MODELS = ["gemini-4-neon", "gemini-4-carbon", "gemini-helium"];
const DEFAULT_MD_ROOTS = [
  path.join(os.homedir(), "Documents")
];
const DEFAULT_AUTO_COMPACT_WINDOW = 400_000;
const QUOTA_POLL_INTERVAL_MS = 120_000;

// DSH Go 从 models/catalog 的组名识别额度，不能把反重力内置 Claude 当成独立订阅。
function withDirectQuota(provider, families) {
  const key = (provider?.id === "codex" || provider?.id === "openai-codex")
    ? "codex"
    : provider?.id === "anthropic"
      ? "claude-code"
      : null;
  if (!key || !provider.name || /(?:5h|周|weekly)\s*\d+%/i.test(provider.name)) return provider;
  const pool = families.find((f) => f.source === "omni" && f.poolKey === key);
  if (!pool) return provider;
  const parts = [];
  if (pool.fiveHour !== null && !pool.fiveHourResetPassed) parts.push(`5h ${pool.fiveHour}%`);
  if (pool.weekly !== null && !pool.weeklyResetPassed) parts.push(`周 ${pool.weekly}%`);
  if (pool.inCooldown) parts.push("冷却中");
  return parts.length ? { ...provider, name: `${provider.name} (${parts.join(" · ")})` } : provider;
}

function sendEffortJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store"
  });
  res.end(body);
}

const UNTRACKED_PROVIDER_RE = /(?:deepseek|openrouter|moonshot|kimi|zhipu|glm|minimax|qwen|dashscope|bailian|siliconflow|doubao|volcengine|ark|xai|grok|mistral|groq|together|fireworks|perplexity|bedrock|vertex|azure)/;

function inferQuotaFamilyFromModel(modelId, providerId = "") {
  let effectiveProvider = String(providerId || "").trim().toLowerCase();
  let effectiveModel = String(modelId || "").trim().toLowerCase();

  if (
    (!effectiveProvider || effectiveProvider === "effort-direct" || effectiveProvider === "00-effort-direct") &&
    effectiveModel.includes("__")
  ) {
    const sepIdx = effectiveModel.indexOf("__");
    const maybeProv = effectiveModel.slice(0, sepIdx).trim();
    const rest = effectiveModel.slice(sepIdx + 2).split("@@")[0].trim();
    if (maybeProv) effectiveProvider = maybeProv;
    if (rest) effectiveModel = rest;
  }

  const combined = `${effectiveProvider} ${effectiveModel}`.trim();
  if (!combined) return "";
  if (/(local-free|本机免费|omlx|ollama|lmstudio)/.test(combined)) return "local-free";
  if (/(gemini-free|免费双子星|free-dock|web-gemini)/.test(combined)) return "gemini-free";
  if (/(00-omni-auto|omni-auto|智驭)/.test(combined)) return "__omni_auto__";

  if (effectiveProvider === "antigravity" || effectiveProvider === "agy") {
    if (/(claude|anthropic|sonnet|opus|haiku|fable)/.test(effectiveModel)) return "agy-anthropic";
    if (/(gpt-oss|openai|\bgpt[-_ ])/.test(effectiveModel)) return "openai";
    return "google";
  }
  if (effectiveProvider === "anthropic" || effectiveProvider === "claude-code" || effectiveProvider === "claude") {
    return "anthropic";
  }
  if (effectiveProvider === "codex" || effectiveProvider === "openai-codex" || effectiveProvider === "openai") {
    return "openai";
  }
  if (UNTRACKED_PROVIDER_RE.test(effectiveProvider) || /deepseek/.test(effectiveModel)) {
    return "";
  }

  if (/(claude|anthropic|sonnet|opus|haiku|fable)/.test(effectiveModel)) return "anthropic";
  if (/(^gpt|\bgpt[-_ ]|\/gpt|__gpt|openai|gpt-oss|codex|astra|sol|terra|luna|\bo1-|\bo3-|\bo4-)/.test(effectiveModel)) return "openai";
  if (/(gemini|google|antigravity|neon|carbon|helium|hydrogen|argon)/.test(effectiveModel)) return "google";
  return "";
}

function selectFamilyForQuota(summary, inferredFamily, { hasExplicitSelection = false } = {}) {
  if (!summary || !Array.isArray(summary.families) || summary.families.length === 0) return null;
  if (inferredFamily === "__omni_auto__") {
    const paid = summary.families.filter((f) => f && !/free|local/i.test(String(f.poolKey || f.key || "")));
    const healthy = paid
      .filter((f) => !f.inCooldown && !f.rateLimited && !f.weeklyExhausted)
      .sort((a, b) => (b.effectiveWeekly ?? b.weekly ?? 0) - (a.effectiveWeekly ?? a.weekly ?? 0));
    if (healthy.length > 0) return healthy[0];
    if (paid.length > 0) return paid[0];
  }
  if (inferredFamily === "agy-anthropic") {
    return (
      summary.families.find((f) => f && f.key === "agy-anthropic") ||
      summary.families.find((f) => f && f.key === "anthropic" && f.source === "agy") ||
      summary.families.find((f) => f && f.key === "anthropic") ||
      null
    );
  }
  if (inferredFamily) {
    const exact = summary.families.find(
      (f) => f && (f.key === inferredFamily || f.poolKey === inferredFamily || f.provider === inferredFamily)
    );
    if (exact) return exact;
  }
  if (hasExplicitSelection) return null;
  return summary.primary || summary.families[0];
}

function normalizeModelChoice(raw) {
  if (!raw) return null;
  if (typeof raw === "string") {
    const model = raw.trim();
    return model ? { provider: "", model } : null;
  }
  if (typeof raw === "object") {
    const provider = String(raw.provider ?? raw.providerId ?? "").trim();
    const model = String(raw.model ?? raw.modelId ?? raw.id ?? raw.name ?? "").trim();
    if (provider || model) return { provider, model };
  }
  return null;
}

function extractSessionModelInfo(agent, sess, defaultSelection = null) {
  try {
    // 1. 现版 DSH AgentModel 实例：current() / recordedSelection()
    if (agent?.model) {
      if (typeof agent.model.current === "function") {
        const cur = normalizeModelChoice(agent.model.current());
        if (cur && (cur.model || cur.provider)) return cur;
      }
      if (typeof agent.model.recordedSelection === "function") {
        const rec = normalizeModelChoice(agent.model.recordedSelection());
        if (rec && (rec.model || rec.provider)) return rec;
      }
    }

    // 2. session 事件流倒序查最新 model/selection 或 request/header
    const events = (() => {
      if (typeof sess?.snapshotEvents === "function") return sess.snapshotEvents();
      if (Array.isArray(sess?.ownEvents)) return sess.ownEvents;
      if (typeof sess?.ownEvents === "function") return sess.ownEvents();
      if (Array.isArray(sess?.log)) return sess.log;
      if (Array.isArray(sess?.events)) return sess.events;
      return null;
    })();
    if (Array.isArray(events) && events.length > 0) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i];
        if (!ev || typeof ev !== "object") continue;
        if (ev.type === "model/selection") {
          const hit = normalizeModelChoice(ev.data);
          if (hit && (hit.model || hit.provider)) return hit;
        } else if (ev.type === "request/header") {
          const cfg = ev.data?.header?.config ?? ev.data?.config ?? null;
          const hit = normalizeModelChoice(cfg);
          if (hit && (hit.model || hit.provider)) return hit;
        }
      }
    }

    // 3. 兼容旧字段兜底
    const rawCandidates = [
      agent?.model,
      agent?.session?.model,
      agent?.session?.header?.model,
      sess?.model,
      sess?.header?.model,
      sess?.lastModel
    ];
    let provider = String(
      agent?.provider ?? agent?.session?.provider ?? sess?.provider ?? sess?.header?.provider ?? ""
    ).trim();
    for (const rawModel of rawCandidates) {
      if (!rawModel) continue;
      if (typeof rawModel === "string" && rawModel.trim()) {
        return { provider, model: rawModel.trim() };
      }
      if (typeof rawModel === "object") {
        const id = String(rawModel.id ?? rawModel.model ?? rawModel.name ?? "").trim();
        const prov = String(rawModel.provider ?? "").trim();
        if (prov && !provider) provider = prov;
        if (id) return { provider, model: id };
      }
    }

    // 4. 空白新会话默认选择兜底
    const def = normalizeModelChoice(defaultSelection);
    if (def && (def.model || def.provider)) return def;

    return { provider, model: "" };
  } catch {
    return { provider: "", model: "" };
  }
}

async function handleQuotaHttpRequest(req, res, cfg, opts = {}) {
  if (!isAllowedOrigin(req)) {
    sendEffortJson(res, 403, { ok: false, error: "forbidden cross-origin request" });
    return;
  }
  const method = String(req?.method || "GET").toUpperCase();
  if (method !== "GET") {
    sendEffortJson(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  let sessionId = "";
  let requestedFamily = "";
  let requestedModel = "";
  let requestedProvider = "";
  let forceRefresh = false;
  try {
    const parsedUrl = new URL(req?.url || QUOTA_API_PATH, "http://127.0.0.1");
    sessionId = String(parsedUrl.searchParams.get("sessionId") || "").trim();
    requestedFamily = String(parsedUrl.searchParams.get("family") || "").trim().toLowerCase();
    requestedModel = String(parsedUrl.searchParams.get("model") || "").trim();
    requestedProvider = String(parsedUrl.searchParams.get("provider") || "").trim();
    const rf = parsedUrl.searchParams.get("refresh");
    forceRefresh = rf === "1" || rf === "true";
  } catch {}

  const summary = typeof opts.readQuotaSummaryAsync === "function"
    ? await opts.readQuotaSummaryAsync(now, { forceRefresh })
    : await readAgyPoolQuotaSummaryAsync(cfg?.agyPoolPath, now, opts.omniQuotaPath, { forceRefresh });
  if (!summary || !Array.isArray(summary.families) || summary.families.length === 0) {
    sendEffortJson(res, 200, {
      ok: true,
      available: false,
      accountCount: 0,
      sessionId,
      activeFamily: null,
      activeProvider: "",
      activeModel: "",
      untracked: false,
      primary: null,
      active: null,
      compactTag: "",
      families: [],
      updatedAt: new Date(now).toISOString()
    });
    return;
  }

  let activeModel = requestedModel;
  let activeProvider = requestedProvider;
  if (!activeModel && !activeProvider && sessionId && typeof opts.resolveSessionModelFn === "function") {
    try {
      const resolved = opts.resolveSessionModelFn(sessionId);
      if (resolved && typeof resolved === "object") {
        activeModel = String(resolved.model || "").trim();
        activeProvider = activeProvider || String(resolved.provider || "").trim();
      } else {
        activeModel = String(resolved || "").trim();
      }
    } catch {}
  }
  const hasExplicitSelection = Boolean(activeModel || activeProvider || requestedFamily === "untracked" || requestedFamily === "__untracked__");
  const inferredFamily = (requestedFamily === "untracked" || requestedFamily === "__untracked__")
    ? ""
    : (requestedFamily || inferQuotaFamilyFromModel(activeModel, activeProvider));
  const active = selectFamilyForQuota(summary, inferredFamily, { hasExplicitSelection });
  const untracked = Boolean(hasExplicitSelection && !active);

  sendEffortJson(res, 200, {
    ok: true,
    available: true,
    degraded: Boolean(summary.degraded),
    accountCount: summary.accountCount,
    omniPoolCount: summary.omniPoolCount ?? 0,
    sessionId,
    activeFamily: active?.key || null,
    activeProvider,
    activeModel,
    untracked,
    primary: summary.primary,
    active,
    compactTag: summary.compactTag,
    families: summary.families,
    updatedAt: new Date(now).toISOString()
  });
}

const MANUAL_OVERRIDE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

function installManualEffortLlmStreamHook(ctx, cfg, runtimeState, logFn = () => {}) {
  if (!ctx || typeof ctx.on !== "function") return () => {};
  const handler = (llmOptions, next) => {
    const mode = String(runtimeState?.effortOverride || "auto").toLowerCase();
    if (!llmOptions || typeof llmOptions !== "object" || mode === "auto" || !MANUAL_OVERRIDE_EFFORTS.has(mode)) {
      return next();
    }
    if (llmOptions.__dgeEffortApplied || llmOptions.provider === cfg.providerId) {
      return next();
    }
    const modelId = String(llmOptions.model || "");
    if (!modelId || /orchestrator/i.test(modelId)) {
      return next();
    }
    const requestedEffort = String(llmOptions.reasoningEffort || "medium").toLowerCase();
    llmOptions.reasoningEffort = mode;
    logFn("manual effort override applied (direct provider)", {
      provider: llmOptions.provider || "(unknown)",
      model: modelId,
      fromEffort: requestedEffort,
      toEffort: mode
    });
    return next();
  };
  const off = ctx.on("llm/stream", handler, { global: true });
  return typeof off === "function" ? off : () => {};
}

function normalizeConfig(raw = {}) {
  const enabled = raw.enabled !== false && raw.enabled !== "false";
  const registerDirectProvider = raw.registerDirectProvider !== false && raw.registerDirectProvider !== "false";
  const providerId = typeof raw.providerId === "string" && raw.providerId.trim()
    ? raw.providerId.trim()
    : DEFAULT_PROVIDER_ID;
  const providerName = typeof raw.providerName === "string" && raw.providerName.trim()
    ? raw.providerName.trim()
    : DEFAULT_PROVIDER_NAME;
  const sourceProviders = Array.isArray(raw.sourceProviders) && raw.sourceProviders.length > 0
    ? raw.sourceProviders.map((s) => String(s).trim()).filter(Boolean)
    : DEFAULT_SOURCE_PROVIDERS;
  const pinModels = Array.isArray(raw.pinModels) && raw.pinModels.length > 0
    ? raw.pinModels.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
    : DEFAULT_PIN_MODELS;
  const patchOriginalCatalog = raw.patchOriginalCatalog !== false;
  const labelStyle = raw.labelStyle === "en" ? "en" : "zh";
  const showQuotaInGroupName = raw.showQuotaInGroupName !== false;
  const agyPoolPath = typeof raw.agyPoolPath === "string" && raw.agyPoolPath.trim()
    ? raw.agyPoolPath.trim()
    : DEFAULT_AGY_POOL_PATH;
  const autoCompactWindow = typeof raw.autoCompactWindow === "number" && Number.isFinite(raw.autoCompactWindow) && raw.autoCompactWindow >= 0
    ? Math.floor(raw.autoCompactWindow)
    : DEFAULT_AUTO_COMPACT_WINDOW;
  const mdRoots = Array.isArray(raw.mdRoots) && raw.mdRoots.length > 0
    ? raw.mdRoots.map((s) => String(s).trim()).filter(Boolean)
    : DEFAULT_MD_ROOTS;
  return {
    enabled,
    registerDirectProvider,
    providerId,
    providerName,
    sourceProviders,
    pinModels,
    patchOriginalCatalog,
    labelStyle,
    showQuotaInGroupName,
    agyPoolPath,
    autoCompactWindow,
    mdRoots
  };
}

function resolveLifecycleRoot(ctx) {
  if (!ctx || (typeof ctx !== "object" && typeof ctx !== "function")) return ctx;
  try {
    const cordisRoot = ctx[Symbol.for("cordis.root")];
    if (cordisRoot && (typeof cordisRoot === "object" || typeof cordisRoot === "function")) {
      return cordisRoot;
    }
  } catch {}
  try {
    const legacyRoot = ctx.root;
    if (legacyRoot && (typeof legacyRoot === "object" || typeof legacyRoot === "function")) {
      return legacyRoot;
    }
  } catch {}
  return ctx;
}

export function apply(ctx, entryConfig = {}) {
  const cfg = normalizeConfig(entryConfig);
  if (!cfg.enabled) {
    writeLog("plugin disabled by config");
    return;
  }
  const lifecycleKey = Symbol.for("dsh.go.effort.runtime-owner");
  const lifecycleRoot = resolveLifecycleRoot(ctx);
  const canTrackLifecycle = Boolean(lifecycleRoot && (typeof lifecycleRoot === "object" || typeof lifecycleRoot === "function"));
  const lifecycleOwners = globalThis[lifecycleKey] instanceof WeakMap ? globalThis[lifecycleKey] : (globalThis[lifecycleKey] = new WeakMap());
  const lifecycleState = (canTrackLifecycle ? lifecycleOwners.get(lifecycleRoot) : null) || { active: null, candidates: [] };
  const previousLease = lifecycleState.active;
  const lifecycleLease = { stop: null, retired: false, routeDisposers: [], recreate: () => apply(ctx, entryConfig) };
  lifecycleLease.suspend = () => { try { lifecycleLease.stop?.(); } catch {} };
  lifecycleLease.dispose = () => {
    if (lifecycleLease.retired) return;
    lifecycleLease.retired = true;
    lifecycleLease.suspend();
    lifecycleState.candidates = lifecycleState.candidates.filter((item) => item !== lifecycleLease);
    if (lifecycleState.active === lifecycleLease) {
      lifecycleState.active = null;
      const next = [...lifecycleState.candidates].reverse().find((item) => !item.retired);
      if (next) { try { next.recreate(); } catch {} }
    }
    if (canTrackLifecycle && !lifecycleState.active && lifecycleState.candidates.length === 0) lifecycleOwners.delete(lifecycleRoot);
  };
  if (canTrackLifecycle) {
    lifecycleState.candidates.push(lifecycleLease);
    lifecycleState.active = lifecycleLease;
    lifecycleOwners.set(lifecycleRoot, lifecycleState);
  }
  previousLease?.suspend?.();

  const llm = ctx.llm;
  const llmAdapterLoaded = isLlmAdapterLoaded();
  const llmKeys = llm ? [...new Set(Object.getOwnPropertyNames(Object.getPrototypeOf(llm)).concat(Object.keys(llm)))] : [];
  writeLog("apply started", {
    llmAdapterLoaded,
    providerId: cfg.providerId,
    sourceProviders: cfg.sourceProviders,
    llmMethodCount: llmKeys.length,
    llmCapabilities: {
      registerAdapter: typeof llm?.registerAdapter === "function",
      listModels: typeof llm?.listModels === "function",
      listProviders: typeof llm?.listProviders === "function",
      resolveModelInfo: typeof llm?.resolveModelInfo === "function",
      stream: typeof llm?.stream === "function"
    }
  });

  const quotaBus = createQuotaStateBus();
  const readQuotaSummary = (now = Date.now(), opts = {}) => quotaBus.readSummary(cfg.agyPoolPath, now, undefined, opts);
  const readQuotaSummaryAsync = (now = Date.now(), opts = {}) => quotaBus.readSummaryAsync(cfg.agyPoolPath, now, undefined, opts);

  const runtimeState = {
    startedAt: new Date().toISOString(),
    llmAdapterLoaded,
    effortOverride: "auto",
    lastListAt: null,
    lastSourceProviders: [],
    lastExpandedCount: 0,
    lastMdList: [],
    readQuotaSummary,
    readQuotaSummaryAsync
  };
  const hasExplicitResumePath = Boolean(entryConfig && typeof entryConfig === "object" && Object.prototype.hasOwnProperty.call(entryConfig, "resumeQueuePath"));
  const canUseDefaultResumeQueue = Boolean(llmAdapterLoaded && llm && typeof llm.registerAdapter === "function");
  const hostOps = createHostOpsController({
    ctx,
    writeLog,
    ...(hasExplicitResumePath
      ? { resumeQueuePath: entryConfig.resumeQueuePath }
      : (canUseDefaultResumeQueue ? {} : { resumeQueuePath: null }))
  });
  const resolveSessionModelInfo = (sid) => {
    try {
      const agent = sid ? (ctx.get?.("agents")?.get?.(sid) ?? ctx.agents?.get?.(sid)) : null;
      const sess = sid ? (ctx.get?.("sessions")?.get?.(sid) ?? ctx.sessions?.get?.(sid)) : null;
      const defaultSelection = ctx.get?.("agentDefaultModel")?.currentSelection?.() ?? null;
      return extractSessionModelInfo(agent, sess, defaultSelection);
    } catch {
      return { provider: "", model: "" };
    }
  };

  const nativeBridge = registerGoEffortDshGoNative(ctx, {
    runtimeState,
    hostOps,
    readQuotaSummary: () => readQuotaSummary(),
    resolveActiveFamily: (sid) => {
      const info = resolveSessionModelInfo(sid);
      const inferred = inferQuotaFamilyFromModel(info.model, info.provider);
      if (!inferred && (info.model || info.provider)) return "__untracked__";
      return inferred;
    },
    writeLog
  });

  if (!llm || typeof llm.registerAdapter !== "function") {
    writeLog("ctx.llm.registerAdapter unavailable");
    ctx.effect?.(() => () => {
      try { hostOps.dispose(); } catch {}
    });
    return;
  }

  const rawListModels = typeof llm.listModels === "function" ? llm.listModels : null;
  const enrichCache = new Map();
  const enrichInFlight = new Map();
  let restoreListModels = null;
  let restoreListProviders = null;

  if (!cfg.registerDirectProvider && cfg.patchOriginalCatalog && cfg.showQuotaInGroupName && typeof llm.listProviders === "function") {
    const original = llm.listProviders;
    const wrapped = function (...args) {
      const providers = original.apply(this, args);
      const families = readQuotaSummary()?.families;
      if (!families || !Array.isArray(providers)) return providers;
      return providers.map((p) => cfg.sourceProviders.includes("*") || cfg.sourceProviders.includes(p?.id)
        ? withDirectQuota(p, families) : p);
    };
    try {
      llm.listProviders = wrapped;
      restoreListProviders = () => {
        if (llm.listProviders === wrapped) llm.listProviders = original;
      };
    } catch (err) {
      writeLog("wrap llm.listProviders failed", String(err));
    }
  }

  if (cfg.patchOriginalCatalog && rawListModels) {
    const wrappedListModels = async function patchedListModels(provider, ...rest) {
      const rows = await rawListModels.call(this, provider, ...rest);
      if (!Array.isArray(rows) || rows.length === 0 || provider === cfg.providerId) {
        return rows;
      }
      const targetProviders = resolveTargetSourceProviders(llm, cfg);
      if (provider && targetProviders.length > 0 && !targetProviders.includes(provider)) {
        return rows;
      }
      return Promise.all(rows.map(async (row) => {
        if (!row || typeof row !== "object" || extractEfforts(row).length > 0) return row;
        const p = typeof row.provider === "string" && row.provider ? row.provider : provider;
        const id = typeof row.id === "string" ? row.id : "";
        if (!p || !id || p === cfg.providerId) return row;
        const resolved = await safeResolveModelInfo(llm, p, id, undefined, enrichCache, enrichInFlight);
        if (resolved?.reasoning && extractEfforts(resolved).length > 0) {
          return {
            ...row,
            reasoning: resolved.reasoning
          };
        }
        return row;
      }));
    };
    try {
      llm.listModels = wrappedListModels;
      restoreListModels = () => {
        if (llm.listModels === wrappedListModels) {
          llm.listModels = rawListModels;
        }
      };
    } catch (err) {
      writeLog("wrap llm.listModels failed", String(err));
    }
  }

  const adapter = cfg.registerDirectProvider
    ? createEffortDirectAdapter(llm, rawListModels, cfg, runtimeState, writeLog)
    : null;
  let handle = null;
  if (cfg.registerDirectProvider && adapter) {
    try {
      handle = llm.registerAdapter([cfg.providerId], adapter);
      writeLog("registerAdapter succeeded", { providerId: cfg.providerId });
    } catch (err) {
      writeLog("registerAdapter failed", String(err));
      restoreListModels?.();
      return;
    }
  } else {
    writeLog("direct provider group disabled by config (registerDirectProvider=false)");
  }

  // Watch pool.json and omni-link quotas.json for real quota percentage / coarse bucket / cooldown changes.
  let runtimeDisposed = false;
  const quotaWatchers = [];
  let quotaPollTimer = null;
  let quotaDebounce = null;
  if (cfg.showQuotaInGroupName && cfg.agyPoolPath) {
    let lastRefreshKey = readQuotaSummary()?.refreshKey ?? "";
    const checkQuotaChanged = (forceRefresh = false) => {
      if (runtimeDisposed) return;
      const summary = readQuotaSummary(Date.now(), { forceRefresh });
      const nextKey = summary?.refreshKey ?? "";
      if (nextKey === lastRefreshKey) return;
      lastRefreshKey = nextKey;
      writeLog("quota state updated, refreshing provider group", { compactTag: summary?.compactTag, refreshKey: nextKey });
      if (cfg.registerDirectProvider && adapter) {
        try {
          if (typeof handle?.replace === "function") {
            handle.replace([cfg.providerId]);
          } else {
            if (typeof handle === "function") handle();
            else if (typeof handle?.dispose === "function") handle.dispose();
            handle = llm.registerAdapter([cfg.providerId], adapter);
          }
        } catch (err) {
          writeLog("refresh adapter on quota change failed", String(err));
        }
      }
      if (restoreListProviders) {
        try { ctx.emit?.("llm/adapters-updated"); } catch {}
      }
      try {
        ctx.emit?.("llm/providers-changed");
      } catch {}
      nativeBridge.notifyChange();
    };
    const scheduleCheck = () => {
      if (runtimeDisposed) return;
      if (quotaDebounce) clearTimeout(quotaDebounce);
      quotaDebounce = setTimeout(() => {
        quotaDebounce = null;
        if (runtimeDisposed) return;
        quotaBus.invalidate();
        checkQuotaChanged(true);
      }, 600);
      quotaDebounce.unref?.();
    };
    const watchTargetFile = (filePath) => {
      if (!filePath) return;
      try {
        const dir = path.dirname(filePath);
        const base = path.basename(filePath);
        if (fs.existsSync(dir)) {
          const w = fs.watch(dir, (_eventType, filename) => {
            if (!filename || filename === base) scheduleCheck();
          });
          w.on?.("error", () => {});
          w.unref?.();
          quotaWatchers.push(w);
        }
      } catch {}
    };
    watchTargetFile(cfg.agyPoolPath);
    if (cfg.agyPoolPath === DEFAULT_AGY_POOL_PATH) {
      watchTargetFile(DEFAULT_OMNI_QUOTA_PATH);
      watchTargetFile(TRAY_QUOTA_PATH);
    }
    quotaPollTimer = setInterval(() => checkQuotaChanged(false), QUOTA_POLL_INTERVAL_MS);
    quotaPollTimer.unref?.();
  }

  const outsourceStore = createOutsourceStore({
    mcpConfigPath: typeof entryConfig?.mcpConfigPath === "string" && entryConfig.mcpConfigPath.trim()
      ? entryConfig.mcpConfigPath.trim()
      : undefined
  });
  const outsourceDirectQueue = createDirectTurnQueue();
  const offOutsourcePreStep = installOutsourcePreStepHook(ctx, outsourceStore, writeLog, outsourceDirectQueue);
  const offOutsourceLlmStream = installOutsourceLlmStreamHook(ctx, outsourceStore, outsourceDirectQueue, { writeLog });
  const offManualEffortStream = installManualEffortLlmStreamHook(ctx, cfg, runtimeState, writeLog);
  const scheduleNativeRefresh = createLeadingCooldownThrottle(() => {
    if (runtimeDisposed) return;
    nativeBridge.notifyChange();
  }, NATIVE_REFRESH_COOLDOWN_MS);
  const offNativePreStep = typeof ctx.on === "function"
    ? ctx.on("agent/pre-step", (_args, next) => {
        scheduleNativeRefresh();
        return typeof next === "function" ? next() : undefined;
      }, { global: true })
    : null;
  const offNativeStream = typeof ctx.on === "function"
    ? ctx.on("llm/stream", (_opts, next) => {
        scheduleNativeRefresh();
        return typeof next === "function" ? next() : undefined;
      }, { global: true })
    : null;

  const commandDisposers = [];
  let commandsSvc = null;
  try {
    commandsSvc = ctx.commands ?? ctx.get?.("commands") ?? null;
  } catch (err) {
    writeLog("access ctx.commands threw", String(err));
  }
  if (commandsSvc && typeof commandsSvc.register === "function") {
    const safeRegister = (def) => {
      try {
        const d = commandsSvc.register(def);
        if (typeof d === "function") commandDisposers.push(d);
        else if (typeof d?.dispose === "function") commandDisposers.push(() => d.dispose());
      } catch (err) {
        writeLog(`register command /${def.name} failed`, String(err));
      }
    };

    safeRegister({
      name: "md",
      description: "在手机端 DSH Go 或桌面端直接列出并原生排版阅读 Markdown (.md) 文件",
      input: { hint: "<list|编号|文件名|toc 编号|编号 p2>" },
      handler: (invocation) => {
        const cwd = invocation?.cwd || invocation?.workspaceRoot || "";
        const roots = [cwd, ...cfg.mdRoots].filter(Boolean);
        const sessionId = invocation?.sessionId ?? invocation?.session?.id ?? invocation?.agent?.sessionId ?? "default";
        runtimeState.mdSessionKey = String(sessionId);
        return handleMdCommand(invocation?.rawInput ?? "", roots, runtimeState);
      }
    });

    safeRegister({
      name: "effort",
      description: "查看或切换手动思考强度覆盖（auto 跟随所选 | low|medium|high|xhigh|max）",
      input: { hint: "<status|auto|low|medium|high|xhigh|max>" },
      handler: (invocation) => {
        const arg = String(invocation?.rawInput ?? "").trim().toLowerCase();
        if (!arg || arg === "status") {
          return {
            kind: "success",
            text: [
              `### 思考强度控制状态`,
              `- 直选分组：**${cfg.providerName}**（\`${cfg.providerId}\`）`,
              `- 当前模式：\`${runtimeState.effortOverride}\`（\`auto\` 为按所选模型档位执行）`,
              `- 用法：在模型下拉框的「${cfg.providerName}」分组直选，或发送 \`/effort auto\`、\`/effort low|medium|high|xhigh|max\`。`
            ].join("\n")
          };
        }
        if (!VALID_EFFORTS.has(arg)) {
          return {
            kind: "error",
            text: `不支持的思考档位：\`${arg}\`。可选值：\`auto\` / \`low\` / \`medium\` / \`high\` / \`xhigh\` / \`max\`。`
          };
        }
        runtimeState.effortOverride = arg;
        writeLog("effort override updated", { effortOverride: arg });
        nativeBridge.notifyChange();
        return {
          kind: "success",
          text: arg === "auto"
            ? `已恢复为 \`auto\`：将按你当前所选模型的默认档位直接执行。`
            : `已将思考强度临时锁定为 **\`${arg}\`**（发送 \`/effort auto\` 恢复）。`
        };
      }
    });

    safeRegister({
      name: "quota",
      description: "查看 AGY 各模型家族的 5 小时额度、周额度与重置倒计时",
      input: { hint: "[--silent]" },
      handler: () => {
        const summary = readQuotaSummary(Date.now(), { forceRefresh: true });
        return {
          kind: "success",
          text: formatQuotaMarkdown(summary)
        };
      }
    });

    const webGeminiHandler = async (invocation) => {
      const sid = String(
        invocation?.session?.id ??
        invocation?.agent?.session?.id ??
        invocation?.sessionId ??
        ""
      ).trim();
      const cwd = String(
        invocation?.cwd ??
        invocation?.workspaceRoot ??
        invocation?.session?.header?.cwd ??
        invocation?.agent?.session?.header?.cwd ??
        ""
      ).trim();
      return await handleWebGeminiCommand(invocation?.rawInput ?? invocation?.input ?? "", sid, outsourceStore, writeLog, { cwd });
    };

    safeRegister({
      name: "web-gemini",
      description: "双池真直通切换：反重力池（off）↔ Gemini 网页免费池（plan|research|review|free|latest|continue|carbon|neon|hydrogen|auto，支持 ch/nh/search on/proj on/keep on/once off）",
      input: { hint: "<status|latest|plan|research|review|free|continue|off|on|ch|fetch>" },
      handler: webGeminiHandler
    });

    safeRegister({
      name: "web",
      description: "/web-gemini 的快捷短别名（如 /web plan、/web research、/web review、/web latest、/web continue、/web off）",
      input: { hint: "<plan|research|review|free|latest|continue|off|ch|status|fetch>" },
      handler: webGeminiHandler
    });

    safeRegister({
      name: "go-status",
      description: "一屏查看 DSH Go 思考强度插件状态、AGY 5h/周额度与手机端快捷命令",
      handler: async (invocation) => {
        const models = await adapter.listModels();
        const quotaSummary = await readQuotaSummaryAsync(Date.now(), { forceRefresh: true });
        const sid = String(invocation?.session?.id ?? invocation?.sessionId ?? "").trim();
        const outsourceState = outsourceStore.getEffective(sid);
        const outsourceBadge = formatOutsourceShortBadge(outsourceState);
        const browserProbe = await outsourceStore.probeBrowser(false);
        return {
          kind: "success",
          text: [
            `### DSH Go 增强插件运行状态`,
            `- 插件版本：\`${PLUGIN_VERSION}\`（LlmAdapter 基类：${runtimeState.llmAdapterLoaded ? "已继承原生基类" : "兼容模式"} · 网页免费池：真直通模式 / 0 消耗 AGY）`,
            `- 直选分组：**${adapter.providerInfo().name}**（\`${cfg.providerId}\`），当前已展开 **${models.length}** 个思考档位项`,
            `- 源通道：${runtimeState.lastSourceProviders.map((p) => `\`${p}\``).join("、") || "（等待加载）"}`,
            `- 自动压缩软窗口：\`${cfg.autoCompactWindow > 0 ? cfg.autoCompactWindow.toLocaleString("en-US") : "跟随上游"}\` tokens`,
            `- 置顶模型：${cfg.pinModels.map((m) => `\`${m}\``).join("、")}`,
            `- 当前 \`/effort\` 临时覆盖：\`${runtimeState.effortOverride}\``,
            `- 双池切换状态：**${outsourceBadge}**（${outsourceState.onceOnly ? "仅本次" : "持续"} · ${outsourceState.keepHistory ? "留记录" : "临时"} · ${outsourceState.attachProject ? "附带项目" : "项目按需"} · BrowserOS neo ${browserProbe.connected ? "已连接" : "未连接"}）`,
            `- \`/md\` 可读目录：${cfg.mdRoots.map((r) => `\`${r}\``).join("、")}`,
            ``,
            formatQuotaMarkdown(quotaSummary),
            ``,
            `**手机端 DSH Go 快捷用法**：`,
            `- 双池切模型：点顶部/底部模型胶囊，直接在「反重力池 / Gemini 网页免费池」间切换模型与思考强度`,
            `- 查额度：发 \`/quota\` 或 \`/go-status\``,
            `- 看文档：发 \`/md\` 列清单，发 \`/md 1\` 直接阅读`,
            `- 切档位：发 \`/effort auto|low|medium|high|xhigh|max\``,
            `- 答选择题：看到 \`[1][2][3][4]\` 列表时，手机端直接回复数字如 \`1\` 或 \`1 2\` 即可`
          ].join("\n")
        };
      }
    });

    // Bridge /compact to /acompact or /acp if native /compact was disabled (e.g. by billion-context).
    const hasCompact = (() => {
      try {
        const list = typeof commandsSvc.list === "function" ? commandsSvc.list() : [];
        return Array.isArray(list) && list.some((c) => c?.name === "compact");
      } catch {
        return false;
      }
    })();
    const registeredCmds = ["/md", "/effort", "/quota", "/web-gemini", "/web", "/go-status"];
    if (!hasCompact) {
      safeRegister({
        name: "compact",
        description: "压缩上下文（自动桥接至 /acompact 或 /acp）",
        input: { hint: "[可选保留焦点]" },
        handler: async (invocation) => {
          const rawInput = String(invocation?.rawInput ?? "").trim();
          // list() yields handler-less descriptors; find(agent, name) returns the
          // runnable definition visible to the invoking agent.
          for (const target of ["acompact", "acp"]) {
            let def;
            try { def = commandsSvc.find?.(invocation?.agent, target); } catch {}
            if (typeof def?.handler === "function") {
              return await def.handler({ ...invocation, rawInput });
            }
          }
          return { kind: "error", text: "未检测到可用的压缩指令（/acompact 或 /acp）。" };
        }
      });
      registeredCmds.push("/compact");
    }

    // Host maintenance slash command (/dsh-host status | sleep | wake | lock | auto-sleep | reload | restart wait | restart force | cancel)
    safeRegister({
      name: "dsh-host",
      description: "电脑端屏幕控制（息屏/亮屏/锁屏/45分钟自动兜底）、查更新、0打断刷界面与安全重启",
      input: { hint: "[status | probe | sleep | wake | lock | auto-sleep on|off|45 | reload | restart wait]" },
      handler: (invocation) => hostOps.handleSlashCommand(invocation)
    });

    const sleepScreenHandler = async () => {
      const res = await hostOps.triggerDisplaySleep({ reason: "slash-quick-sleep", manual: true, mode: "sleep" });
      return { kind: res.ok ? "success" : "error", text: res.message };
    };
    const wakeScreenHandler = async () => {
      const res = await hostOps.triggerDisplayWake({ reason: "slash-quick-wake", manual: true });
      return { kind: res.ok ? "success" : "error", text: res.message };
    };
    safeRegister({
      name: "screen-off",
      description: "立即将电脑屏幕息屏（后台任务与网络继续运行）",
      handler: sleepScreenHandler
    });
    safeRegister({
      name: "screen-on",
      description: "立即唤醒电脑屏幕亮屏",
      handler: wakeScreenHandler
    });

    // Freefall remote screen RPC command (works over remote-relay LAN/P2P/5G, SSH, and local)
    const sharedFreefallScreen = globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_CTRL__
      || (globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_CTRL__ = createFreefallScreenController({ writeLog }));
    safeRegister({
      name: "freefall-screen",
      description: "DSH Go 远程电脑副屏实时监看与触控回传通道（内部调用）",
      input: { hint: "<json>" },
      handler: async (invocation) => {
        const raw = String(invocation?.rawInput ?? invocation?.input ?? "").trim();
        let payload = { action: "status" };
        if (raw) {
          try {
            payload = JSON.parse(raw);
          } catch {
            return { kind: "error", text: JSON.stringify({ ok: false, error: "invalid json payload" }) };
          }
        }
        try {
          const out = await sharedFreefallScreen.callWorker(payload);
          return { kind: out?.ok ? "success" : "error", text: JSON.stringify(out) };
        } catch (err) {
          return { kind: "error", text: JSON.stringify({ ok: false, error: String(err?.message || err) }) };
        }
      }
    });
    registeredCmds.push("/dsh-host", "/screen-off", "/screen-on");

    writeLog("commands registered", { registeredCmds, hasNativeCompact: hasCompact });
  } else {
    writeLog("ctx.commands unavailable; slash commands skipped");
  }

  // Mount HTTP routes for host-ops, quota & outsource state on webServer (gated by DSH connection admission)
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer", "connection"], (sub) => {
      const webServer = sub?.get?.("webServer") ?? sub?.webServer ?? null;
      const connection = sub?.get?.("connection") ?? sub?.connection ?? null;
      if (!webServer || typeof webServer.register !== "function") {
        writeLog("outsource route: webServer unavailable");
        return;
      }
      if (!hasDshConnectionGate(connection)) {
        writeLog("HTTP routes skipped: connection admission service unavailable");
        return;
      }
      if (!globalThis.__DSH_GO_EFFORT_HOST_OPS_ROUTE__) {
        globalThis.__DSH_GO_EFFORT_HOST_OPS_ROUTE__ = true;
        const routeOwner = lifecycleLease;
        globalThis.__DSH_GO_EFFORT_HOST_OPS_OWNER__ = routeOwner;
        const disposeHostOps = webServer.register({
          kind: "exact",
          path: HOST_OPS_API_PATH,
          handler: guardDshRouteHandler(connection, (req, res) => void hostOps.handleHttpRequest(req, res))
        });
        const disposeHostReloadStream = webServer.register({
          kind: "exact",
          path: HOST_RELOAD_STREAM_PATH,
          handler: guardDshRouteHandler(connection, (req, res) => hostOps.handleReloadStream(req, res))
        });
        writeLog("host-ops HTTP routes mounted with DSH connection admission gate", {
          paths: [HOST_OPS_API_PATH, HOST_RELOAD_STREAM_PATH],
          port: webServer.port ?? null
        });
        const cleanupHostRoutes = () => {
          if (globalThis.__DSH_GO_EFFORT_HOST_OPS_OWNER__ !== routeOwner) return;
          delete globalThis.__DSH_GO_EFFORT_HOST_OPS_OWNER__;
          globalThis.__DSH_GO_EFFORT_HOST_OPS_ROUTE__ = false;
          try {
            if (typeof disposeHostOps === "function") disposeHostOps();
            else disposeHostOps?.dispose?.();
          } catch {}
          try {
            if (typeof disposeHostReloadStream === "function") disposeHostReloadStream();
            else disposeHostReloadStream?.dispose?.();
          } catch {}
          hostOps.dispose();
        };
        lifecycleLease.routeDisposers.push(cleanupHostRoutes);
        sub.effect?.(() => cleanupHostRoutes);
      }
      if (!globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_ROUTE__) {
        globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_ROUTE__ = true;
        const routeOwner = lifecycleLease;
        globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_OWNER__ = routeOwner;
        const freefallScreen = globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_CTRL__
          || (globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_CTRL__ = createFreefallScreenController({ writeLog }));
        const disposeFreefallScreen = webServer.register({
          kind: "exact",
          path: FREEFALL_SCREEN_API_PATH,
          handler: guardDshRouteHandler(connection, (req, res) => void freefallScreen.handleHttpRequest(req, res))
        });
        writeLog("freefall-screen HTTP route mounted with DSH connection admission gate", {
          path: FREEFALL_SCREEN_API_PATH,
          port: webServer.port ?? null
        });
        const cleanupFreefallRoute = () => {
          if (globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_OWNER__ !== routeOwner) return;
          delete globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_OWNER__;
          globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_ROUTE__ = false;
          try {
            if (typeof disposeFreefallScreen === "function") disposeFreefallScreen();
            else disposeFreefallScreen?.dispose?.();
          } catch {}
          freefallScreen.dispose();
          if (globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_CTRL__ === freefallScreen) {
            globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_CTRL__ = null;
          }
        };
        lifecycleLease.routeDisposers.push(cleanupFreefallRoute);
        sub.effect?.(() => cleanupFreefallRoute);
      }
      if (!globalThis.__DSH_GO_EFFORT_QUOTA_ROUTE__) {
        globalThis.__DSH_GO_EFFORT_QUOTA_ROUTE__ = true;
        const routeOwner = lifecycleLease;
        globalThis.__DSH_GO_EFFORT_QUOTA_OWNER__ = routeOwner;
        const disposeQuotaRoute = webServer.register({
          kind: "exact",
          path: QUOTA_API_PATH,
          handler: guardDshRouteHandler(connection, (req, res) =>
            void handleQuotaHttpRequest(req, res, cfg, {
              readQuotaSummaryAsync,
              resolveSessionModelFn: resolveSessionModelInfo
            })
          )
        });
        writeLog("quota HTTP route mounted with DSH connection admission gate", { path: QUOTA_API_PATH, port: webServer.port ?? null });
        const cleanupQuotaRoute = () => {
          if (globalThis.__DSH_GO_EFFORT_QUOTA_OWNER__ !== routeOwner) return;
          delete globalThis.__DSH_GO_EFFORT_QUOTA_OWNER__;
          globalThis.__DSH_GO_EFFORT_QUOTA_ROUTE__ = false;
          try {
            if (typeof disposeQuotaRoute === "function") disposeQuotaRoute();
            else disposeQuotaRoute?.dispose?.();
          } catch {}
        };
        lifecycleLease.routeDisposers.push(cleanupQuotaRoute);
        sub.effect?.(() => cleanupQuotaRoute);
      }
      if (globalThis.__DSH_GO_EFFORT_OUTSOURCE_ROUTE__) {
        writeLog("outsource route: already mounted");
        return;
      }
      globalThis.__DSH_GO_EFFORT_OUTSOURCE_ROUTE__ = true;
      const routeOwner = lifecycleLease;
      globalThis.__DSH_GO_EFFORT_OUTSOURCE_OWNER__ = routeOwner;
      const disposeOutsourceRoute = webServer.register({
        kind: "exact",
        path: OUTSOURCE_API_PATH,
        handler: guardDshRouteHandler(connection, (req, res) =>
          void handleOutsourceHttpRequest(req, res, outsourceStore, writeLog, {
            resolveCwdFn: (sid) => {
              if (!sid) return "";
              try {
                const sess = ctx.get?.("sessions")?.get?.(sid) ?? ctx.sessions?.get?.(sid);
                return String(sess?.header?.cwd ?? sess?.cwd ?? "").trim();
              } catch {
                return "";
              }
            }
          })
        )
      });
      writeLog("outsource HTTP route mounted with DSH connection admission gate", { path: OUTSOURCE_API_PATH, port: webServer.port ?? null });
      const cleanupOutsourceRoute = () => {
        if (globalThis.__DSH_GO_EFFORT_OUTSOURCE_OWNER__ !== routeOwner) return;
        delete globalThis.__DSH_GO_EFFORT_OUTSOURCE_OWNER__;
        globalThis.__DSH_GO_EFFORT_OUTSOURCE_ROUTE__ = false;
        try {
          if (typeof disposeOutsourceRoute === "function") disposeOutsourceRoute();
          else disposeOutsourceRoute?.dispose?.();
        } catch {}
      };
      lifecycleLease.routeDisposers.push(cleanupOutsourceRoute);
      sub.effect?.(() => cleanupOutsourceRoute);
    });
  }

  const callSafeDisposer = (disposer) => {
    if (!disposer) return;
    try {
      if (typeof disposer === "function") disposer();
      else if (typeof disposer?.dispose === "function") disposer.dispose();
    } catch {}
  };
  const disposeRuntime = () => {
    if (runtimeDisposed) return;
    runtimeDisposed = true;
    for (const cleanup of lifecycleLease.routeDisposers.splice(0)) { callSafeDisposer(cleanup); }
    scheduleNativeRefresh.cancel();
    if (quotaDebounce) { clearTimeout(quotaDebounce); quotaDebounce = null; }
    if (quotaPollTimer) { clearInterval(quotaPollTimer); quotaPollTimer = null; }
    for (const w of quotaWatchers.splice(0)) {
      try { w?.close?.(); } catch {}
    }
    callSafeDisposer(offManualEffortStream);
    callSafeDisposer(offNativeStream);
    callSafeDisposer(offNativePreStep);
    callSafeDisposer(offOutsourceLlmStream);
    callSafeDisposer(offOutsourcePreStep);
    for (const off of commandDisposers.splice(0)) {
      callSafeDisposer(off);
    }
    try { nativeBridge.dispose(); } catch {}
    try { hostOps.dispose(); } catch {}
    try {
      if (typeof handle === "function") handle();
      else if (typeof handle?.dispose === "function") handle.dispose();
      else if (typeof handle?.replace === "function") handle.replace([]);
    } catch {}
    try {
      restoreListModels?.();
    } catch {}
    try {
      restoreListProviders?.();
    } catch {}
  };
  lifecycleLease.stop = disposeRuntime;
  ctx.effect?.(() => lifecycleLease.dispose);
}

export default { name, inject, apply };
