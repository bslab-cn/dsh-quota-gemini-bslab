import { CACHE_WARM_WINDOW_MS, evaluateCooldownState, parseTimestampMs } from "./quota.js";

const HEAVY_PROMPT_RE = /(?:^|\s)\/(?:aplan|agrill|plan|boost)\b|架构|重构|并发|竞态|死锁|状态机|内存泄漏|安全边界|权利要求|深度调研|全面审计|100倍|根因排查/i;
const LIGHT_PROMPT_RE = /^(?:看看|查一下|列一下|列出|读一下|翻成|翻译|改个错别字|格式化|总结一下|简述|ls\b|cat\b|git status\b)/i;
const PURE_ANALYSIS_RE = /(?:方案对比|头脑风暴|架构推演|商业策划|商务条款|企标审校|合规审核|长文挑刺|帮我评审|竞品分析)/i;
const TOOL_FAILURE_RE = /\[exit code:\s*[1-9]\d*\]|AssertionError|ERR_ASSERTION|FAIL\b|TypeError:|ReferenceError:|SyntaxError:|Build failed|测试失败|编译失败|✖ /i;

const CONCRETE_EFFORTS = new Set([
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

function normalizeConcreteEffort(raw, fallback = "medium") {
  const s = String(raw || "").trim().toLowerCase();
  if (CONCRETE_EFFORTS.has(s)) return s;
  return fallback;
}

function finitePercent(val) {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  return Math.max(0, Math.min(100, val));
}

export function inferSmartRouterFamily(modelId) {
  const s = String(modelId || "").trim().toLowerCase();
  if (!s) return "";
  if (/(local-free|gemini-free|web-gemini|omlx|ollama)/.test(s)) return "free";
  if (/(claude|anthropic|sonnet|opus|haiku|fable)/.test(s)) return "anthropic";
  if (/(^gpt|\/gpt|openai|gpt-oss|codex|astra|sol|terra|luna|o1-|o3-|o4-)/.test(s)) return "openai";
  if (/(gemini|google|neon|carbon|helium|hydrogen|argon|flash|pro)/.test(s)) return "google";
  return "";
}

export function resolveTargetQuotaFamily(quotaSummary, targetModel = "") {
  if (!quotaSummary || typeof quotaSummary !== "object") return null;
  const familyKey = inferSmartRouterFamily(targetModel);
  if (familyKey === "free") {
    return { key: familyKey, isFree: true, fiveHour: 100, weekly: 100 };
  }
  const families = Array.isArray(quotaSummary.families) ? quotaSummary.families : [];
  if (familyKey && families.length > 0) {
    const matched = families.find((f) => f && f.key === familyKey && !f.statusOnly)
      || families.find((f) => f && f.key === familyKey);
    if (matched) return matched;
  }
  return quotaSummary.primary || families[0] || null;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part.text === "string") return part.text;
      if (part && typeof part.content === "string") return part.content;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function hasImageOrCodeAttachment(content) {
  if (typeof content === "string") {
    return /```/.test(content) || /data:image\//i.test(content);
  }
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    if (!part || typeof part !== "object") return false;
    const t = String(part.type || "").toLowerCase();
    if (t.includes("image") || part.image_url || part.inlineData || part.mediaType?.startsWith?.("image/")) return true;
    if (typeof part.text === "string" && /```/.test(part.text)) return true;
    return false;
  });
}

export function extractTurnSignals(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { lastUserText: "", prevToolFailed: false, hasAttachmentOrCode: false, messageCount: 0 };
  }
  let lastUserText = "";
  let hasAttachmentOrCode = false;
  let prevToolFailed = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role || "").toLowerCase();
    const text = extractTextFromContent(msg.content);
    if (!lastUserText && role === "user") {
      lastUserText = text.trim();
      hasAttachmentOrCode = hasImageOrCodeAttachment(msg.content);
    }
    if (!prevToolFailed && (role === "tool" || role === "function" || role === "system")) {
      if (TOOL_FAILURE_RE.test(text)) prevToolFailed = true;
    }
    if (lastUserText && i < messages.length - 4) break;
  }
  return { lastUserText, prevToolFailed, hasAttachmentOrCode, messageCount: messages.length };
}

/**
 * Compute quota burn pace status (weekly-first & cooldown-aware).
 * Prevents 5h=100% or missing fiveHourResetAt from masking an exhausted/tight weekly pool,
 * and avoids treating expired cooldowns or passed resets as still blocked.
 */
export function evaluateQuotaPace(quotaSummary, now = Date.now(), targetModel = "") {
  const targetPool = resolveTargetQuotaFamily(quotaSummary, targetModel);
  if (!targetPool) {
    return { pace: "unknown", fiveHour: null, weekly: null, weeklyTight: false, exhausted: false, inCooldown: false, family: null };
  }
  if (targetPool.isFree) {
    return { pace: "surplus", fiveHour: 100, weekly: 100, weeklyTight: false, exhausted: false, inCooldown: false, family: targetPool.key };
  }

  const rawFiveHour = finitePercent(targetPool.effectiveFiveHour ?? targetPool.fiveHour);
  const rawWeekly = finitePercent(targetPool.effectiveWeekly ?? targetPool.weekly);
  const fiveHourResetTs = parseTimestampMs(targetPool.fiveHourResetAt);
  const weeklyResetTs = parseTimestampMs(targetPool.weeklyResetAt);

  const fiveHourResetPassed = Boolean(targetPool.fiveHourResetPassed || (fiveHourResetTs !== null && fiveHourResetTs <= now));
  const weeklyResetPassed = Boolean(targetPool.weeklyResetPassed || (weeklyResetTs !== null && weeklyResetTs <= now));

  const fiveHour = fiveHourResetPassed && rawFiveHour !== null && rawFiveHour <= 5 ? 100 : rawFiveHour;
  const weekly = weeklyResetPassed && rawWeekly !== null && rawWeekly <= 5 ? 100 : rawWeekly;

  const cooldownEval = targetPool.cooldownUntil
    ? evaluateCooldownState({ cooldownUntil: targetPool.cooldownUntil }, now)
    : { inCooldown: Boolean(targetPool.inCooldown), cooldownUntilMs: null };
  const inCooldown = Boolean(cooldownEval.inCooldown);
  const hasExpiredCooldown = Boolean(cooldownEval.cooldownUntilMs !== null && !inCooldown);
  const rateLimited = inCooldown || (Boolean(targetPool.rateLimited) && !hasExpiredCooldown);

  const weeklyExhausted = weekly !== null && weekly <= 5;
  const weeklyTight = weekly !== null && weekly <= 20;
  const exhausted = Boolean(rateLimited || weeklyExhausted);

  let pace = "normal";
  if (exhausted) {
    pace = "fast";
  } else if (fiveHour !== null && fiveHourResetTs !== null && fiveHourResetTs > now) {
    const windowMs = 5 * 3_600_000;
    const remainingTimeRatio = Math.min(1, Math.max(0, (fiveHourResetTs - now) / windowMs));
    const expectedRemainingPct = remainingTimeRatio * 100;
    if (fiveHour + 15 < expectedRemainingPct || fiveHour <= 25) {
      pace = "fast";
    } else if (!weeklyTight && fiveHour - 15 > expectedRemainingPct && fiveHour >= 60) {
      pace = "surplus";
    }
  } else if (weeklyTight) {
    // 即使 5h=100% 或缺少 fiveHourResetAt，周余量 <=20% 也不得误判为宽松
    pace = "fast";
  } else if (fiveHour !== null && !fiveHourResetPassed && fiveHour <= 20) {
    pace = "fast";
  }

  return {
    pace,
    fiveHour,
    weekly,
    weeklyTight,
    exhausted,
    inCooldown,
    family: targetPool.key || null
  };
}

export function getSessionCacheTracker(runtimeState, sessionId = "") {
  if (!runtimeState || typeof runtimeState !== "object") return null;
  const sid = String(sessionId || "").trim();
  if (sid && runtimeState.cacheTrackersBySession instanceof Map) {
    return runtimeState.cacheTrackersBySession.get(sid) || null;
  }
  return runtimeState.cacheTracker || null;
}

export function updateSessionCacheTracker(runtimeState, { sessionId = "", model, effort, now = Date.now(), succeeded = true } = {}) {
  if (!succeeded || !runtimeState || typeof runtimeState !== "object" || !model || !effort) {
    return null;
  }
  const sid = String(sessionId || "").trim();
  const prev = getSessionCacheTracker(runtimeState, sid);
  const sameTarget = Boolean(prev && prev.lastModel === model && prev.lastEffort === effort);
  const withinWarm = Boolean(prev && prev.lastCallAt && now - prev.lastCallAt < CACHE_WARM_WINDOW_MS);
  const nextTracker = {
    lastCallAt: now,
    lastModel: model,
    lastEffort: effort,
    hotStreak: sameTarget && withinWarm ? (prev.hotStreak ?? 0) + 1 : 0
  };
  if (sid) {
    if (!(runtimeState.cacheTrackersBySession instanceof Map)) {
      runtimeState.cacheTrackersBySession = new Map();
    }
    if (runtimeState.cacheTrackersBySession.has(sid)) {
      runtimeState.cacheTrackersBySession.delete(sid);
    }
    runtimeState.cacheTrackersBySession.set(sid, nextTracker);
    if (runtimeState.cacheTrackersBySession.size > 128) {
      const oldest = runtimeState.cacheTrackersBySession.keys().next().value;
      if (oldest !== undefined) runtimeState.cacheTrackersBySession.delete(oldest);
    }
  }
  runtimeState.cacheTracker = nextTracker;
  return nextTracker;
}

/**
 * Four-tier smart routing & dynamic effort decision with 5-minute prefix
 * cache-affinity protection.
 */
export function resolveSmartTurnDecision({
  requestedEffort,
  effortOverride,
  targetModel,
  messages,
  quotaSummary,
  cacheTracker,
  now = Date.now()
}) {
  const baseEffort = normalizeConcreteEffort(requestedEffort, "medium");
  const override = String(effortOverride || "auto").trim().toLowerCase();
  const paceInfo = evaluateQuotaPace(quotaSummary, now, targetModel);

  if (override && override !== "auto" && override !== "smart") {
    return {
      effort: normalizeConcreteEffort(override, baseEffort),
      tier: "manual",
      reason: `手动覆盖思考档位 (${override})`,
      cacheAffinityKept: false,
      recommendWebGemini: false,
      pace: paceInfo.pace,
      family: paceInfo.family
    };
  }

  const signals = extractTurnSignals(messages);
  const withinWarmWindow = Boolean(
    cacheTracker?.lastCallAt &&
    now - cacheTracker.lastCallAt < CACHE_WARM_WINDOW_MS &&
    cacheTracker.lastModel === targetModel &&
    CONCRETE_EFFORTS.has(String(cacheTracker.lastEffort || "").toLowerCase())
  );

  // Recommend offloading pure heavy text analysis to free Web Gemini when pace is fast or weekly is tight/exhausted
  const recommendWebGemini = Boolean(
    (paceInfo.pace === "fast" || paceInfo.weeklyTight || paceInfo.exhausted) &&
    PURE_ANALYSIS_RE.test(signals.lastUserText) &&
    !signals.prevToolFailed
  );

  if (override !== "smart") {
    return {
      effort: baseEffort,
      tier: recommendWebGemini ? "L0-suggest-web" : "direct",
      reason: recommendWebGemini
        ? "配额偏紧且为纯分析任务，建议切 /web plan 走免费池"
        : `保持直选档位 (${baseEffort})`,
      cacheAffinityKept: withinWarmWindow,
      recommendWebGemini,
      pace: paceInfo.pace,
      family: paceInfo.family
    };
  }

  // Smart mode: dynamic 4-tier effort adaptation + 5-min cache affinity guard
  if (signals.prevToolFailed || HEAVY_PROMPT_RE.test(signals.lastUserText)) {
    const escalated = baseEffort === "max" || baseEffort === "xhigh" ? baseEffort : "high";
    return {
      effort: escalated,
      tier: "L3-escalated",
      reason: signals.prevToolFailed
        ? `检测到上一轮测试/命令报错，自动升档至 ${escalated} 全力攻坚`
        : `命中架构/重推理特征，自动升档至 ${escalated}`,
      cacheAffinityKept: false,
      recommendWebGemini,
      pace: paceInfo.pace,
      family: paceInfo.family
    };
  }

  const isLightTurn = !signals.hasAttachmentOrCode &&
    signals.lastUserText.length > 0 &&
    signals.lastUserText.length <= 80 &&
    LIGHT_PROMPT_RE.test(signals.lastUserText);

  if (isLightTurn) {
    // Cache-Affinity Guard: inside the 5-minute hot prefix cache window, keep
    // the warm effort unless quota pace is fast or weekly is tight, avoiding a costly cache bust.
    if (withinWarmWindow && paceInfo.pace !== "fast" && !paceInfo.weeklyTight && !paceInfo.exhausted && cacheTracker.lastEffort) {
      return {
        effort: normalizeConcreteEffort(cacheTracker.lastEffort, "medium"),
        tier: "L2-cache-sticky",
        reason: `5 分钟热缓存窗口内保持 ${cacheTracker.lastEffort} 防击穿前缀缓存`,
        cacheAffinityKept: true,
        recommendWebGemini: false,
        pace: paceInfo.pace,
        family: paceInfo.family
      };
    }
    return {
      effort: "low",
      tier: "L1-light",
      reason: "轻量查核/微调回合，自动降档至 low 提速省额",
      cacheAffinityKept: false,
      recommendWebGemini: false,
      pace: paceInfo.pace,
      family: paceInfo.family
    };
  }

  if (
    (paceInfo.pace === "fast" || paceInfo.weeklyTight || paceInfo.exhausted) &&
    (baseEffort === "high" || baseEffort === "xhigh" || baseEffort === "max")
  ) {
    return {
      effort: "medium",
      tier: "L2-pace-guard",
      reason: paceInfo.exhausted || paceInfo.weeklyTight
        ? "周余量吃紧/冷却受限，常规回合自动压至 medium 保续航"
        : "5 小时消耗过快 (paceFast)，常规回合自动压至 medium 保续航",
      cacheAffinityKept: false,
      recommendWebGemini,
      pace: paceInfo.pace,
      family: paceInfo.family
    };
  }

  const stickyEffort = withinWarmWindow && cacheTracker.lastEffort
    ? normalizeConcreteEffort(cacheTracker.lastEffort, "medium")
    : "medium";
  return {
    effort: stickyEffort,
    tier: withinWarmWindow ? "L2-cache-sticky" : "L2-standard",
    reason: withinWarmWindow
      ? `热缓存粘性保持 ${stickyEffort}`
      : "标准开发回合使用 medium",
    cacheAffinityKept: withinWarmWindow,
    recommendWebGemini,
    pace: paceInfo.pace,
    family: paceInfo.family
  };
}
