import { readAgyPoolQuotaSummary } from "./quota.js";
import {
  getSessionCacheTracker,
  resolveSmartTurnDecision,
  updateSessionCacheTracker
} from "./smart-router.js";

const EFFORT_SEP = "@@";
const PROVIDER_SEP = "__";
const RESOLVE_CACHE_TTL_MS = 30_000;

const EFFORT_LABELS_ZH = {
  none: "关闭 (none)",
  off: "关闭 (off)",
  minimal: "极低 (minimal)",
  low: "低 (low)",
  medium: "中 (medium)",
  high: "高 (high)",
  xhigh: "超高 (xhigh)",
  max: "极高 (max)",
  ultra: "极智多代理 (ultra)",
  persistent: "持久深挖 (persistent)",
  thinking: "思考 (thinking)"
};

const EFFORT_LABELS_EN = {
  none: "None",
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
  thinking: "Thinking"
};

export const VALID_EFFORTS = new Set([
  "auto",
  "smart",
  "none",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
  "thinking"
]);

let LlmAdapterBase = class {};
let llmAdapterLoaded = false;
try {
  const mod = await import("@deepseek-ai/dsh-llm");
  if (typeof mod?.LlmAdapter === "function") {
    LlmAdapterBase = mod.LlmAdapter;
    llmAdapterLoaded = true;
  }
} catch {
  // Fallback base class when running outside DSH host (e.g. standalone unit tests)
}

export function isLlmAdapterLoaded() {
  return llmAdapterLoaded;
}

export function encodeEffortModelId(sourceProvider, sourceModelId, effortId) {
  return `${sourceProvider}${PROVIDER_SEP}${sourceModelId}${EFFORT_SEP}${effortId}`;
}

export function decodeEffortModelId(virtualModelId) {
  if (typeof virtualModelId !== "string") return null;
  const sepIdx = virtualModelId.lastIndexOf(EFFORT_SEP);
  if (sepIdx <= 0) return null;
  const effort = virtualModelId.slice(sepIdx + EFFORT_SEP.length).trim();
  if (!effort) return null;
  const left = virtualModelId.slice(0, sepIdx);
  const provIdx = left.indexOf(PROVIDER_SEP);
  if (provIdx <= 0) return null;
  const sourceProvider = left.slice(0, provIdx).trim();
  const sourceModel = left.slice(provIdx + PROVIDER_SEP.length).trim();
  if (!sourceProvider || !sourceModel) return null;
  return { sourceProvider, sourceModel, effort };
}

export function formatEffortLabel(effortId, effortName, style = "zh") {
  const key = String(effortId || "").toLowerCase();
  if (style === "en") {
    return EFFORT_LABELS_EN[key] ?? effortName ?? effortId;
  }
  return EFFORT_LABELS_ZH[key] ?? (effortName ? `${effortName} (${effortId})` : effortId);
}

export function extractEfforts(info) {
  const list = info?.reasoning?.efforts;
  if (!Array.isArray(list) || list.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = typeof item === "string" ? item.trim() : typeof item?.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item === "object" && typeof item?.name === "string" && item.name.trim()
      ? item.name.trim()
      : id;
    out.push({ id, name: label });
  }
  return out;
}

export async function safeResolveModelInfo(llm, provider, modelId, signal, cache, inFlightMap = null) {
  const cacheKey = `${provider}::${modelId}`;
  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (cached && now - cached.at < RESOLVE_CACHE_TTL_MS) {
    return cached.value;
  }
  if (!signal && inFlightMap && inFlightMap.has(cacheKey)) {
    return inFlightMap.get(cacheKey);
  }
  const task = (async () => {
    let value = null;
    try {
      if (typeof llm.resolveModelInfo === "function") {
        value = await llm.resolveModelInfo(provider, modelId, signal);
      } else if (typeof llm.resolveModel === "function") {
        value = await llm.resolveModel(provider, modelId, signal);
      }
    } catch {
      value = null;
    }
    if (value) {
      cache.set(cacheKey, { at: Date.now(), value });
    }
    return value;
  })();
  if (!signal && inFlightMap) {
    inFlightMap.set(cacheKey, task);
    task.finally(() => {
      if (inFlightMap.get(cacheKey) === task) inFlightMap.delete(cacheKey);
    });
  }
  return task;
}

export async function safeListProviderModels(rawListModels, llm, provider) {
  if (typeof rawListModels === "function") {
    try {
      const res = await rawListModels.call(llm, provider);
      if (Array.isArray(res) && res.length > 0) return res;
    } catch {}
  }
  if (typeof llm.discoverModels === "function") {
    try {
      const res = await llm.discoverModels(provider);
      if (Array.isArray(res) && res.length > 0) return res;
      if (Array.isArray(res?.models) && res.models.length > 0) return res.models;
    } catch {
      try {
        const res2 = await llm.discoverModels({ provider });
        if (Array.isArray(res2) && res2.length > 0) return res2;
        if (Array.isArray(res2?.models) && res2.models.length > 0) return res2.models;
      } catch {}
    }
  }
  return [];
}

export function resolveTargetSourceProviders(llm, cfg) {
  const wantAll = cfg.sourceProviders.length === 0 || cfg.sourceProviders.includes("*");
  const available = typeof llm.listProviders === "function"
    ? llm.listProviders().map((p) => (typeof p === "string" ? p : p?.id)).filter((id) => typeof id === "string" && id && id !== cfg.providerId)
    : [];
  if (wantAll) return available;
  if (available.length === 0) {
    return cfg.sourceProviders.filter((id) => id !== cfg.providerId);
  }
  const availSet = new Set(available);
  return cfg.sourceProviders.filter((id) => id !== cfg.providerId && availSet.has(id));
}

function pinRank(modelId, pinModels) {
  const low = String(modelId || "").toLowerCase();
  const idx = pinModels.findIndex((p) => low === p || low.startsWith(p));
  return idx >= 0 ? idx : pinModels.length + 100;
}

export function createEffortDirectAdapter(llm, rawListModels, cfg, runtimeState = {}, writeLog = () => {}) {
  const resolveCache = new Map();
  const resolveInFlight = new Map();
  const readQuota = (now) => (
    typeof runtimeState.readQuotaSummary === "function"
      ? runtimeState.readQuotaSummary(now)
      : readAgyPoolQuotaSummary(cfg.agyPoolPath, now)
  );

  class EffortDirectAdapter extends LlmAdapterBase {
    providerInfo() {
      let displayName = cfg.providerName;
      if (cfg.showQuotaInGroupName) {
        const q = readQuota();
        if (q?.compactTag) {
          displayName = `${cfg.providerName} · ${q.compactTag}`;
        }
      }
      return {
        id: cfg.providerId,
        name: displayName
      };
    }

    async listModels() {
      const providers = resolveTargetSourceProviders(llm, cfg);
      const multipleProviders = providers.length > 1;
      const expanded = [];
      const seenIds = new Set();

      for (const srcProvider of providers) {
        const models = await safeListProviderModels(rawListModels, llm, srcProvider);
        const enriched = await Promise.all(models.map(async (m) => {
          const modelId = typeof m?.id === "string" ? m.id.trim() : "";
          if (!modelId) return null;
          let efforts = extractEfforts(m);
          let resolved = null;
          if (efforts.length === 0) {
            resolved = await safeResolveModelInfo(llm, srcProvider, modelId, undefined, resolveCache, resolveInFlight);
            efforts = extractEfforts(resolved);
          }
          if (efforts.length === 0) return null;
          return { raw: m, resolved, modelId, efforts };
        }));

        const validItems = enriched.filter(Boolean);
        validItems.sort((a, b) => pinRank(a.modelId, cfg.pinModels) - pinRank(b.modelId, cfg.pinModels));

        for (const item of validItems) {
          const baseName = (typeof item.raw?.name === "string" && item.raw.name.trim())
            || (typeof item.resolved?.name === "string" && item.resolved.name.trim())
            || item.modelId;
          const displayBase = multipleProviders ? `[${srcProvider}] ${baseName}` : baseName;
          const inputModalities = Array.isArray(item.raw?.inputModalities)
            ? item.raw.inputModalities
            : Array.isArray(item.resolved?.inputModalities)
              ? item.resolved.inputModalities
              : ["text", "image"];

          for (const effort of item.efforts) {
            const vid = encodeEffortModelId(srcProvider, item.modelId, effort.id);
            if (seenIds.has(vid)) continue;
            seenIds.add(vid);
            expanded.push({
              provider: cfg.providerId,
              id: vid,
              name: `${displayBase} · ${formatEffortLabel(effort.id, effort.name, cfg.labelStyle)}`,
              inputModalities,
              reasoning: {
                efforts: [{ id: effort.id, name: effort.name }],
                defaultEffort: effort.id
              }
            });
          }
        }
      }

      runtimeState.lastListAt = new Date().toISOString();
      runtimeState.lastSourceProviders = providers;
      runtimeState.lastExpandedCount = expanded.length;
      writeLog("listModels completed", { providers, count: expanded.length });
      return expanded;
    }

    async resolveModel(_provider, modelId, signal) {
      const decoded = decodeEffortModelId(modelId);
      if (!decoded) {
        return {
          provider: cfg.providerId,
          id: String(modelId || ""),
          name: String(modelId || ""),
          inputModalities: ["text", "image"],
          context: { contextWindow: 200_000 },
          defaultMaxTokens: 8192
        };
      }
      if (decoded.sourceProvider === cfg.providerId) {
        throw new Error(`[dsh-go-effort] recursive provider reference blocked: ${modelId}`);
      }
      const upstream = await safeResolveModelInfo(llm, decoded.sourceProvider, decoded.sourceModel, signal, resolveCache, resolveInFlight);
      const baseName = (typeof upstream?.name === "string" && upstream.name.trim()) || decoded.sourceModel;
      const upstreamEfforts = extractEfforts(upstream);
      const matched = upstreamEfforts.find((e) => e.id === decoded.effort);
      const upstreamWindow = typeof upstream?.context?.contextWindow === "number" && upstream.context.contextWindow > 0
        ? upstream.context.contextWindow
        : 200_000;
      const effectiveWindow = cfg.autoCompactWindow > 0
        ? Math.min(upstreamWindow, cfg.autoCompactWindow)
        : upstreamWindow;
      return {
        ...(upstream && typeof upstream === "object" ? upstream : {}),
        provider: cfg.providerId,
        id: modelId,
        name: `${baseName} · ${formatEffortLabel(decoded.effort, matched?.name, cfg.labelStyle)}`,
        inputModalities: Array.isArray(upstream?.inputModalities) ? upstream.inputModalities : ["text", "image"],
        context: {
          ...(upstream?.context && typeof upstream.context === "object" ? upstream.context : {}),
          contextWindow: effectiveWindow
        },
        defaultMaxTokens: typeof upstream?.defaultMaxTokens === "number" ? upstream.defaultMaxTokens : 8192,
        reasoning: {
          efforts: [{ id: decoded.effort, name: matched?.name ?? decoded.effort }],
          defaultEffort: decoded.effort
        }
      };
    }

    async prepareCall(provider, modelId, signal) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("aborted");
      }
      const resolved = await this.resolveModel(provider, modelId, signal);
      return {
        model: resolved,
        stream: (options) => this.stream({
          ...options,
          provider: cfg.providerId,
          model: modelId,
          signal: options?.signal ?? signal
        })
      };
    }

    async *stream(options) {
      const decoded = decodeEffortModelId(options?.model);
      if (!decoded) {
        throw new Error(`[dsh-go-effort] invalid effort-direct model id: ${String(options?.model ?? "")}`);
      }
      if (decoded.sourceProvider === cfg.providerId) {
        throw new Error(`[dsh-go-effort] recursive provider call blocked: ${decoded.sourceProvider}`);
      }
      if (typeof llm.stream !== "function") {
        throw new Error("[dsh-go-effort] ctx.llm.stream is unavailable");
      }
      const sessionId = String(options?.sessionId ?? "").trim();
      const now = Date.now();
      const quotaSummary = readQuota(now);
      const sessionTracker = getSessionCacheTracker(runtimeState, sessionId);
      const decision = resolveSmartTurnDecision({
        requestedEffort: decoded.effort,
        effortOverride: runtimeState.effortOverride,
        targetModel: decoded.sourceModel,
        messages: options?.messages,
        quotaSummary,
        cacheTracker: sessionTracker,
        now
      });
      runtimeState.lastRouteDecision = {
        ...decision,
        targetModel: decoded.sourceModel,
        updatedAt: now
      };
      const effectiveEffort = decision.effort;
      const forwarded = {
        ...options,
        provider: decoded.sourceProvider,
        model: decoded.sourceModel,
        reasoningEffort: effectiveEffort,
        __dgeSmartRouted: true
      };
      writeLog("stream forwarding", {
        from: options?.model,
        toProvider: forwarded.provider,
        toModel: forwarded.model,
        reasoningEffort: forwarded.reasoningEffort,
        routeTier: decision.tier,
        routeReason: decision.reason,
        cacheAffinityKept: decision.cacheAffinityKept,
        recommendWebGemini: decision.recommendWebGemini,
        sessionId: sessionId || "(global)"
      });

      let sawErrorFinish = false;
      let sawOutput = false;
      for await (const chunk of llm.stream(forwarded)) {
        if (chunk?.type === "finish" && chunk?.reason?.kind === "error") {
          sawErrorFinish = true;
        } else if (chunk !== undefined) {
          sawOutput = true;
        }
        yield chunk;
      }
      if (!sawErrorFinish && sawOutput) {
        updateSessionCacheTracker(runtimeState, {
          sessionId,
          model: forwarded.model,
          effort: forwarded.reasoningEffort,
          now: Date.now(),
          succeeded: true
        });
      }
    }
  }

  return new EffortDirectAdapter();
}
