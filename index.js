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
  formatCacheWarmthStatus,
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
  evaluateQuotaPace,
  extractTurnSignals,
  getSessionCacheTracker,
  resolveSmartTurnDecision,
  updateSessionCacheTracker
} from "./src/effort/smart-router.js";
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

export const EFFORT_MODE_API_PATH = "/api/dsh-go-effort/effort-mode";
export const QUOTA_API_PATH = "/api/dsh-go-effort/quota";

export {
  HOST_OPS_API_PATH,
  HOST_RELOAD_STREAM_PATH,
  createHostOpsController,
  isAllowedOrigin,
  installSmartEffortLlmStreamHook,
  handleEffortModeHttpRequest,
  inferQuotaFamilyFromModel,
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
  formatCacheWarmthStatus,
  readAgyPoolQuotaSummary,
  formatQuotaMarkdown,
  createEffortDirectAdapter,
  evaluateQuotaPace,
  extractTurnSignals,
  resolveSmartTurnDecision,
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
const writeLog = createRotatingLogger(RUNTIME_LOG_PATH);

const DEFAULT_PROVIDER_ID = "effort-direct";
const DEFAULT_PROVIDER_NAME = "思考强度直选";
const DEFAULT_SOURCE_PROVIDERS = ["antigravity"];
const DEFAULT_PIN_MODELS = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"];
const DEFAULT_MD_ROOTS = [
  path.join(os.homedir(), "Documents")
];
const DEFAULT_AUTO_COMPACT_WINDOW = 400_000;
const QUOTA_POLL_INTERVAL_MS = 120_000;

// DSH Go 从 models/catalog 的组名识别额度，不能把反重力内置 Claude 当成独立订阅。
function withDirectQuota(provider, families) {
  const key = provider?.id === "openai-codex" ? "codex" : provider?.id === "anthropic" ? "claude-code" : null;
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

function readEffortJsonBody(req, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (message, status) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.status = status;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      size += buf.length;
      if (size > maxBytes) {
        fail("request body too large", 413);
        try { req.destroy?.(); } catch {}
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("invalid JSON body");
        err.status = 400;
        reject(err);
      }
    });
    req.on("error", (err) => fail(err instanceof Error ? err.message : "read request failed", 400));
  });
}

function formatEffortModePayload(runtimeState) {
  const mode = String(runtimeState?.effortOverride || "auto").toLowerCase();
  const last = runtimeState?.lastRouteDecision || null;
  return {
    ok: true,
    mode,
    smartEnabled: mode === "smart",
    lastDecision: last
      ? {
          effort: last.effort || null,
          tier: last.tier || null,
          reason: last.reason || "",
          targetModel: last.targetModel || null,
          cacheAffinityKept: Boolean(last.cacheAffinityKept),
          recommendWebGemini: Boolean(last.recommendWebGemini),
          updatedAt: last.updatedAt || null
        }
      : null
  };
}

function handleEffortModeHttpRequest(req, res, runtimeState, logFn = () => {}) {
  if (!isAllowedOrigin(req)) {
    sendEffortJson(res, 403, { ok: false, error: "forbidden cross-origin request" });
    return Promise.resolve();
  }
  const method = String(req?.method || "GET").toUpperCase();
  if (method === "GET") {
    sendEffortJson(res, 200, formatEffortModePayload(runtimeState));
    return Promise.resolve();
  }
  if (method === "POST") {
    return readEffortJsonBody(req)
      .then((body) => {
        let nextMode = "";
        if (typeof body?.mode === "string" && body.mode.trim()) {
          nextMode = body.mode.trim().toLowerCase();
        } else if (typeof body?.enabled === "boolean") {
          nextMode = body.enabled ? "smart" : "auto";
        } else {
          nextMode = runtimeState.effortOverride === "smart" ? "auto" : "smart";
        }
        if (!VALID_EFFORTS.has(nextMode)) {
          sendEffortJson(res, 400, { ok: false, error: `unsupported effort mode: ${nextMode}` });
          return;
        }
        runtimeState.effortOverride = nextMode;
        logFn("effort mode updated via HTTP", { effortOverride: nextMode });
        sendEffortJson(res, 200, formatEffortModePayload(runtimeState));
      })
      .catch((err) => {
        sendEffortJson(res, err?.status || 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      });
  }
  sendEffortJson(res, 405, { ok: false, error: "method not allowed" });
  return Promise.resolve();
}

function inferQuotaFamilyFromModel(modelId, providerId = "") {
  const combined = `${String(providerId || "").trim()} ${String(modelId || "").trim()}`.trim().toLowerCase();
  if (!combined) return "";
  if (/(local-free|本机免费|omlx|ollama|lmstudio)/.test(combined)) return "local-free";
  if (/(gemini-free|免费双子星|free-dock|web-gemini)/.test(combined)) return "gemini-free";
  if (/(00-omni-auto|omni-auto|智驭)/.test(combined)) return "__omni_auto__";
  if (/(claude|anthropic|sonnet|opus|haiku|fable)/.test(combined)) return "anthropic";
  if (/(^gpt|\bgpt[-_ ]|\/gpt|__gpt|openai|gpt-oss|codex|astra|sol|terra|luna|\bo1-|\bo3-|\bo4-)/.test(combined)) return "openai";
  if (/(gemini|google|antigravity|neon|carbon|hydrogen|argon|flash|pro)/.test(combined)) return "google";
  return "";
}

function selectFamilyForQuota(summary, inferredFamily) {
  if (!summary || !Array.isArray(summary.families) || summary.families.length === 0) return null;
  if (inferredFamily === "__omni_auto__") {
    const paid = summary.families.filter((f) => f && !/free|local/i.test(String(f.poolKey || f.key || "")));
    const healthy = paid
      .filter((f) => !f.inCooldown && !f.rateLimited && !f.weeklyExhausted)
      .sort((a, b) => (b.effectiveWeekly ?? b.weekly ?? 0) - (a.effectiveWeekly ?? a.weekly ?? 0));
    if (healthy.length > 0) return healthy[0];
    if (paid.length > 0) return paid[0];
  }
  if (inferredFamily) {
    const exact = summary.families.find(
      (f) => f && (f.key === inferredFamily || f.poolKey === inferredFamily || f.provider === inferredFamily)
    );
    if (exact) return exact;
  }
  return summary.primary || summary.families[0];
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
      activeFamily: null,
      activeModel: "",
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
  if (!activeModel && sessionId && typeof opts.resolveSessionModelFn === "function") {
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
  const inferredFamily = requestedFamily || inferQuotaFamilyFromModel(activeModel, activeProvider);
  const active = selectFamilyForQuota(summary, inferredFamily);

  sendEffortJson(res, 200, {
    ok: true,
    available: true,
    degraded: Boolean(summary.degraded),
    accountCount: summary.accountCount,
    omniPoolCount: summary.omniPoolCount ?? 0,
    activeFamily: active?.key || null,
    activeModel,
    primary: summary.primary,
    active,
    compactTag: summary.compactTag,
    families: summary.families,
    updatedAt: new Date(now).toISOString()
  });
}

function isAsyncIterable(val) {
  return Boolean(val && typeof val === "object" && typeof val[Symbol.asyncIterator] === "function");
}

function installSmartEffortLlmStreamHook(ctx, cfg, runtimeState, logFn = () => {}) {
  if (!ctx || typeof ctx.on !== "function") return () => {};
  const handler = (llmOptions, next) => {
    const mode = String(runtimeState?.effortOverride || "auto").toLowerCase();
    if (!llmOptions || typeof llmOptions !== "object" || mode === "auto") {
      return next();
    }
    if (llmOptions.__dgeSmartRouted || llmOptions.provider === cfg.providerId) {
      return next();
    }
    const modelId = String(llmOptions.model || "");
    if (!modelId || /orchestrator/i.test(modelId)) {
      return next();
    }
    const sessionId = String(llmOptions.sessionId || "").trim();
    const requestedEffort = String(llmOptions.reasoningEffort || "medium").toLowerCase();
    const now = Date.now();
    const quotaSummary = typeof runtimeState.readQuotaSummary === "function"
      ? runtimeState.readQuotaSummary(now)
      : readAgyPoolQuotaSummary(cfg.agyPoolPath, now);
    const sessionTracker = getSessionCacheTracker(runtimeState, sessionId);
    const decision = resolveSmartTurnDecision({
      requestedEffort,
      effortOverride: mode,
      targetModel: modelId,
      messages: llmOptions.messages,
      quotaSummary,
      cacheTracker: sessionTracker,
      now
    });
    runtimeState.lastRouteDecision = {
      ...decision,
      targetModel: modelId,
      updatedAt: now
    };
    llmOptions.reasoningEffort = decision.effort;
    logFn("smart effort routed (direct provider)", {
      provider: llmOptions.provider || "(unknown)",
      model: modelId,
      fromEffort: requestedEffort,
      toEffort: decision.effort,
      routeTier: decision.tier,
      routeReason: decision.reason,
      cacheAffinityKept: decision.cacheAffinityKept,
      sessionId: sessionId || "(global)"
    });

    const commitSuccess = () => {
      updateSessionCacheTracker(runtimeState, {
        sessionId,
        model: modelId,
        effort: decision.effort,
        now: Date.now(),
        succeeded: true
      });
    };

    const result = next();
    if (isAsyncIterable(result)) {
      return (async function* () {
        let sawErrorFinish = false;
        let sawOutput = false;
        for await (const chunk of result) {
          if (chunk?.type === "finish" && chunk?.reason?.kind === "error") {
            sawErrorFinish = true;
          } else if (chunk !== undefined) {
            sawOutput = true;
          }
          yield chunk;
        }
        if (!sawErrorFinish && sawOutput) commitSuccess();
      })();
    }
    if (result && typeof result.then === "function") {
      return result.then((val) => {
        commitSuccess();
        return val;
      });
    }
    commitSuccess();
    return result;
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

export function apply(ctx, entryConfig = {}) {
  const cfg = normalizeConfig(entryConfig);
  if (!cfg.enabled) {
    writeLog("plugin disabled by config");
    return;
  }

  const llm = ctx.llm;
  const llmAdapterLoaded = isLlmAdapterLoaded();
  const llmKeys = llm ? Object.getOwnPropertyNames(Object.getPrototypeOf(llm)).concat(Object.keys(llm)) : [];
  writeLog("apply started", {
    llmAdapterLoaded,
    providerId: cfg.providerId,
    sourceProviders: cfg.sourceProviders,
    llmMethods: [...new Set(llmKeys)].slice(0, 30)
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
    if (!sid) return { provider: "", model: "" };
    try {
      const agent = ctx.get?.("agents")?.get?.(sid) ?? ctx.agents?.get?.(sid);
      const sess = ctx.get?.("sessions")?.get?.(sid) ?? ctx.sessions?.get?.(sid);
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
      let model = "";
      for (const rawModel of rawCandidates) {
        if (!rawModel) continue;
        if (typeof rawModel === "string" && rawModel.trim()) {
          model = rawModel.trim();
          break;
        }
        if (typeof rawModel === "object") {
          const id = String(rawModel.id ?? rawModel.model ?? rawModel.name ?? "").trim();
          const prov = String(rawModel.provider ?? "").trim();
          if (prov && !provider) provider = prov;
          if (id) {
            model = id;
            break;
          }
        }
      }
      return { provider, model };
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
      return inferQuotaFamilyFromModel(info.model, info.provider);
    },
    formatCacheWarmth: () => formatCacheWarmthStatus(runtimeState.cacheTracker),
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
  const quotaWatchers = [];
  let quotaPollTimer = null;
  let quotaDebounce = null;
  if (cfg.showQuotaInGroupName && cfg.agyPoolPath) {
    let lastRefreshKey = readQuotaSummary()?.refreshKey ?? "";
    const checkQuotaChanged = (forceRefresh = false) => {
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
      if (quotaDebounce) clearTimeout(quotaDebounce);
      quotaDebounce = setTimeout(() => {
        quotaDebounce = null;
        quotaBus.invalidate();
        checkQuotaChanged(true);
      }, 600);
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
  const offSmartEffortStream = installSmartEffortLlmStreamHook(ctx, cfg, runtimeState, writeLog);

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
        return handleMdCommand(invocation?.rawInput ?? "", roots, runtimeState);
      }
    });

    safeRegister({
      name: "effort",
      description: "查看或切换智能思考/思考强度覆盖（smart 智能调优 | auto 跟随所选 | low|medium|high|xhigh|max）",
      input: { hint: "<status|smart|auto|low|medium|high|xhigh|max>" },
      handler: (invocation) => {
        const arg = String(invocation?.rawInput ?? "").trim().toLowerCase();
        if (!arg || arg === "status") {
          const last = runtimeState.lastRouteDecision;
          const lastLine = last
            ? `- 最近一轮路由：\`${last.effort}\`（${last.reason || last.tier || "smart"}）`
            : `- 最近一轮路由：尚无记录`;
          return {
            kind: "success",
            text: [
              `### 思考强度控制状态`,
              `- 直选分组：**${cfg.providerName}**（\`${cfg.providerId}\`）`,
              `- 当前模式：\`${runtimeState.effortOverride}\`（\`smart\` 为智能自动调优，\`auto\` 为按所选模型档位执行）`,
              lastLine,
              `- 用法：点击输入框右侧「智能思考」按钮，或发送 \`/effort smart\`、\`/effort auto\`、\`/effort low|medium|high|xhigh\`。`
            ].join("\n")
          };
        }
        if (!VALID_EFFORTS.has(arg)) {
          return {
            kind: "error",
            text: `不支持的思考档位：\`${arg}\`。可选值：\`smart\` / \`auto\` / \`low\` / \`medium\` / \`high\` / \`xhigh\` / \`max\`。`
          };
        }
        runtimeState.effortOverride = arg;
        writeLog("effort override updated", { effortOverride: arg });
        nativeBridge.notifyChange();
        return {
          kind: "success",
          text: arg === "smart"
            ? `已开启 **智能思考（\`smart\`）**：将结合任务难度、上轮报错、5 分钟热缓存与额度速度自动升降思考档位（发送 \`/effort auto\` 或点按钮关闭）。`
            : arg === "auto"
              ? `已恢复为 \`auto\`：将按你当前所选模型的默认档位直接执行。`
              : `已将思考强度临时锁定为 **\`${arg}\`**（发送 \`/effort auto\` 恢复）。`
        };
      }
    });

    safeRegister({
      name: "quota",
      description: "查看 AGY 各模型家族的 5 小时额度、周额度与重置倒计时",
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
            `- 缓存热窗口：${formatCacheWarmthStatus(runtimeState.cacheTracker)}`,
            `- 置顶模型：${cfg.pinModels.map((m) => `\`${m}\``).join("、")}`,
            `- 当前 \`/effort\` 临时覆盖：\`${runtimeState.effortOverride}\`${runtimeState.lastRouteDecision ? `（最近路由：${runtimeState.lastRouteDecision.tier} · ${runtimeState.lastRouteDecision.reason}）` : ""}`,
            `- 双池切换状态：**${outsourceBadge}**（${outsourceState.onceOnly ? "仅本次" : "持续"} · ${outsourceState.keepHistory ? "留记录" : "临时"} · ${outsourceState.attachProject ? "附带项目" : "项目按需"} · BrowserOS neo ${browserProbe.connected ? "已连接" : "未连接"}）`,
            `- \`/md\` 可读目录：${cfg.mdRoots.map((r) => `\`${r}\``).join("、")}`,
            ``,
            formatQuotaMarkdown(quotaSummary),
            ``,
            `**手机端 DSH Go 快捷用法**：`,
            `- 双池切模型：点顶部/底部模型胶囊，直接在「反重力池 / Gemini 网页免费池」间切换模型与思考强度`,
            `- 查额度：发 \`/quota\` 或 \`/go-status\``,
            `- 看文档：发 \`/md\` 列清单，发 \`/md 1\` 直接阅读`,
            `- 切档位：发 \`/effort smart|low|medium|high|xhigh|auto\`（\`smart\` 开启配额速率+5分钟热缓存自适应档位）`,
            `- 答选择题：看到 \`[1][2][3][4]\` 列表时，手机端直接回复数字如 \`1\` 或 \`1 2\` 即可`
          ].join("\n")
        };
      }
    });

    // Bridge /compact to /acompact or /acp if native /compact was disabled (e.g. by billion-context).
    const hasCompact = (() => {
      try {
        if (commandsSvc.get?.("compact")) return true;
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
          const rawInput = String(invocation?.rawInput ?? invocation?.input ?? "").trim();
          for (const target of ["acompact", "acp"]) {
            let cmd = null;
            try { cmd = commandsSvc.get?.(target) ?? null; } catch {}
            if (!cmd && typeof commandsSvc.list === "function") {
              try { cmd = commandsSvc.list().find((c) => c?.name === target) ?? null; } catch {}
            }
            if (cmd && typeof cmd.handler === "function") {
              return await cmd.handler({ ...invocation, name: target, rawInput, input: rawInput });
            }
          }
          if (typeof commandsSvc.execute === "function") {
            for (const target of ["acompact", "acp"]) {
              try {
                const res = await commandsSvc.execute({
                  ...invocation,
                  name: target,
                  line: rawInput ? `/${target} ${rawInput}` : `/${target}`,
                  rawInput
                });
                if (res && res.kind !== "error") return res;
              } catch {}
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
      input: { hint: "[status | sleep | wake | lock | auto-sleep on|off|45 | reload | restart wait]" },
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
    safeRegister({
      name: "息屏",
      description: "立即将电脑屏幕息屏（后台任务与网络继续运行）",
      handler: sleepScreenHandler
    });
    safeRegister({
      name: "亮屏",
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
    registeredCmds.push("/dsh-host", "/screen-off", "/screen-on", "/息屏", "/亮屏");

    writeLog("commands registered", { registeredCmds, hasNativeCompact: hasCompact });
  } else {
    writeLog("ctx.commands unavailable; slash commands skipped");
  }

  // Mount HTTP routes for host-ops, effort-mode, quota & outsource state on webServer (gated by DSH connection admission)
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
        sub.effect?.(() => () => {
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
        });
      }
      if (!globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_ROUTE__) {
        globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_ROUTE__ = true;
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
        sub.effect?.(() => () => {
          globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_ROUTE__ = false;
          try {
            if (typeof disposeFreefallScreen === "function") disposeFreefallScreen();
            else disposeFreefallScreen?.dispose?.();
          } catch {}
          freefallScreen.dispose();
          if (globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_CTRL__ === freefallScreen) {
            globalThis.__DSH_GO_EFFORT_FREEFALL_SCREEN_CTRL__ = null;
          }
        });
      }
      if (!globalThis.__DSH_GO_EFFORT_MODE_ROUTE__) {
        globalThis.__DSH_GO_EFFORT_MODE_ROUTE__ = true;
        const disposeEffortModeRoute = webServer.register({
          kind: "exact",
          path: EFFORT_MODE_API_PATH,
          handler: guardDshRouteHandler(connection, (req, res) => void handleEffortModeHttpRequest(req, res, runtimeState, writeLog))
        });
        writeLog("effort-mode HTTP route mounted with DSH connection admission gate", { path: EFFORT_MODE_API_PATH, port: webServer.port ?? null });
        sub.effect?.(() => () => {
          globalThis.__DSH_GO_EFFORT_MODE_ROUTE__ = false;
          try {
            if (typeof disposeEffortModeRoute === "function") disposeEffortModeRoute();
            else disposeEffortModeRoute?.dispose?.();
          } catch {}
        });
      }
      if (!globalThis.__DSH_GO_EFFORT_QUOTA_ROUTE__) {
        globalThis.__DSH_GO_EFFORT_QUOTA_ROUTE__ = true;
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
        sub.effect?.(() => () => {
          globalThis.__DSH_GO_EFFORT_QUOTA_ROUTE__ = false;
          try {
            if (typeof disposeQuotaRoute === "function") disposeQuotaRoute();
            else disposeQuotaRoute?.dispose?.();
          } catch {}
        });
      }
      if (globalThis.__DSH_GO_EFFORT_OUTSOURCE_ROUTE__) {
        writeLog("outsource route: already mounted");
        return;
      }
      globalThis.__DSH_GO_EFFORT_OUTSOURCE_ROUTE__ = true;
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
      sub.effect?.(() => () => {
        globalThis.__DSH_GO_EFFORT_OUTSOURCE_ROUTE__ = false;
        try {
          if (typeof disposeOutsourceRoute === "function") disposeOutsourceRoute();
          else disposeOutsourceRoute?.dispose?.();
        } catch {}
      });
    });
  }

  ctx.effect?.(() => () => {
    try { hostOps.dispose(); } catch {}
    try { offSmartEffortStream?.(); } catch {}
    try { offOutsourceLlmStream?.(); } catch {}
    try { offOutsourcePreStep?.(); } catch {}
    if (quotaDebounce) clearTimeout(quotaDebounce);
    if (quotaPollTimer) clearInterval(quotaPollTimer);
    for (const w of quotaWatchers) {
      try { w?.close?.(); } catch {}
    }
    for (const off of commandDisposers) {
      try { off(); } catch {}
    }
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
  });
}

export default { name, inject, apply };
