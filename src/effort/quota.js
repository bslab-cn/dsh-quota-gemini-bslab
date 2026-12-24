import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_AGY_POOL_PATH = path.join(os.homedir(), ".dsh", "agy-accounts", "pool.json");
export const DEFAULT_OMNI_QUOTA_PATH = path.join(os.homedir(), ".dsh", "omni-link", "quotas.json");
export const TRAY_QUOTA_PATH = process.platform === "darwin"
  ? path.join(os.homedir(), "Library", "Preferences", "com.leidai.CodexQuota.plist") : "";
const TRAY_MAX_AGE_MS = 2 * 3600_000;
export const CACHE_WARM_WINDOW_MS = 5 * 60_000;
export const FIVE_HOUR_WINDOW_MS = 5 * 3_600_000;
export const WEEKLY_WINDOW_MS = 7 * 24 * 3_600_000;
export const DEFAULT_QUOTA_CACHE_TTL_MS = 2_000;
export const DEFAULT_QUOTA_LKG_MAX_AGE_MS = 5 * 60_000;

function formatCompactEtaDuration(ms) {
  const totalMins = Math.max(1, Math.floor(ms / 60_000));
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0 && hours > 0) return `${days}天${hours}时`;
  if (days > 0) return `${days}天`;
  if (hours > 0 && mins > 0) return `${hours}时${mins}分`;
  if (hours > 0) return `${hours}小时`;
  return `${mins}分钟`;
}

/**
 * 与 dsh-agy-link 对齐的额度时间基准计算 + 龟兔赛跑标签与续航预测：
 * 将剩余额度比例与窗口剩余时间比例对比，给出乌龟基准位置、兔子消耗状态与预计续航。
 */
export function computeQuotaPacing(remainingPercent, resetTimeIso, windowMs, now = Date.now()) {
  if (typeof remainingPercent !== "number" || !Number.isFinite(remainingPercent) || windowMs <= 0) {
    return null;
  }
  const resetMs = parseTimestampMs(resetTimeIso);
  if (resetMs === null) return null;
  const diffMs = resetMs - now;
  if (diffMs <= 0) return null;

  const pct = Math.max(0, Math.min(100, Math.round(remainingPercent)));
  const remainingFraction = pct / 100;
  const timeRemainingFraction = Math.max(0, Math.min(1, diffMs / windowMs));
  const elapsedFraction = 1 - timeRemainingFraction;
  const usedFraction = Math.max(0, 1 - remainingFraction);
  const surplus = remainingFraction - timeRemainingFraction;

  let status = "on_track";
  if (elapsedFraction >= 0.04 && surplus <= -0.05) {
    status = "burning_fast";
  } else if (surplus >= 0.05) {
    status = "surplus";
  }

  const fullWindowStart = remainingFraction >= 0.999 && elapsedFraction < 0.04;
  const showTimeMarker = !fullWindowStart;
  const markerLeftPct = Math.max(2, Math.min(98, Math.round(timeRemainingFraction * 100)));
  const rabbitLeftPct = Math.max(2, Math.min(98, pct));
  const surplusPct = Math.round(Math.abs(surplus) * 100);

  const raceLabel =
    pct <= 5
      ? "待重置"
      : status === "surplus"
        ? `充裕 +${surplusPct}%`
        : status === "burning_fast"
          ? `偏快 -${surplusPct}%`
          : "齐头并进";

  let etaHint = "";
  if (pct <= 0) {
    etaHint = "已耗尽";
  } else if (elapsedFraction >= 0.04 && usedFraction > 0.005) {
    const elapsedMs = Math.max(60_000, windowMs - diffMs);
    const projectedRemainMs = (remainingFraction / usedFraction) * elapsedMs;
    if (projectedRemainMs < diffMs * 0.98) {
      etaHint = `预计撑 ${formatCompactEtaDuration(projectedRemainMs)}`;
    }
  }

  return {
    status,
    timeRemainingFraction,
    elapsedFraction,
    surplus,
    surplusPct,
    showTimeMarker,
    markerLeftPct,
    rabbitLeftPct,
    raceLabel,
    etaHint
  };
}

export function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    }
    const ts = Date.parse(trimmed);
    if (Number.isFinite(ts) && ts > 0) return ts;
  }
  return null;
}

export function evaluateCooldownState(entry, now = Date.now()) {
  if (!entry || typeof entry !== "object") {
    return { inCooldown: false, cooldownUntil: "", cooldownUntilMs: null, cooldownRemainingMs: 0 };
  }
  const untilMs = parseTimestampMs(entry.cooldownUntil ?? entry.until ?? entry.expiresAt);
  if (untilMs === null) {
    return { inCooldown: false, cooldownUntil: "", cooldownUntilMs: null, cooldownRemainingMs: 0 };
  }
  const remainingMs = untilMs - now;
  const untilIso = new Date(untilMs).toISOString();
  if (remainingMs <= 0) {
    return {
      inCooldown: false,
      cooldownUntil: untilIso,
      cooldownUntilMs: untilMs,
      cooldownRemainingMs: 0,
      expired: true
    };
  }
  return {
    inCooldown: true,
    cooldownUntil: untilIso,
    cooldownUntilMs: untilMs,
    cooldownRemainingMs: remainingMs,
    expired: false
  };
}

export function formatCacheWarmthStatus(tracker, now = Date.now()) {
  if (!tracker || !tracker.lastCallAt) {
    return "尚未经由直选通道发起对话（冷启动）";
  }
  const elapsedMs = Math.max(0, now - tracker.lastCallAt);
  const elapsedSec = Math.floor(elapsedMs / 1000);
  const target = `${tracker.lastModel} (${tracker.lastEffort})`;
  if (elapsedMs < CACHE_WARM_WINDOW_MS) {
    const remainSec = Math.max(0, Math.ceil((CACHE_WARM_WINDOW_MS - elapsedMs) / 1000));
    const remMin = Math.floor(remainSec / 60);
    const remS = remainSec % 60;
    return `🔥 热缓存窗口内（上次 ${elapsedSec} 秒前 · ${target} · 预计还剩约 ${remMin}分${remS}秒，连续热命中 ${tracker.hotStreak} 轮）`;
  }
  const mins = Math.floor(elapsedSec / 60);
  return `❄️ 已静置 ${mins} 分钟（上次：${target}），缓存大概率已过期，建议长会话先 \`/acompact\` 再续聊`;
}

export function formatResetCountdown(isoStr, now = Date.now()) {
  if (!isoStr || typeof isoStr !== "string") return "";
  const ts = Date.parse(isoStr);
  if (Number.isNaN(ts)) return "";
  const diffMs = ts - now;
  if (diffMs <= 0) return "已到重置点，待同步";
  const totalMin = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}天${hours}小时后重置`;
  if (hours > 0) return `${hours}小时${mins}分后重置`;
  return `${Math.max(1, mins)}分钟后重置`;
}

/**
 * 粗粒度倒计时分桶，用于 provider 刷新去抖：
 * 5h 池按 15 分钟分桶，周池按 1 小时分桶；剩余百分比变化时必定触发刷新。
 * 彻底杜绝因“剩余 X 分钟”每 60 秒变动引发的全系统适配器卸载重装抖动。
 */
function bucketResetWindow(isoStr, bucketMs, now) {
  if (!isoStr || typeof isoStr !== "string") return "none";
  const ts = Date.parse(isoStr);
  if (Number.isNaN(ts)) return "none";
  const diffMs = ts - now;
  if (diffMs <= 0) return "due";
  return String(Math.floor(diffMs / bucketMs));
}

function getFileStatSignature(filePath) {
  if (!filePath) return null;
  try {
    const st = fs.statSync(filePath, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return null;
    }
    try {
      const st = fs.statSync(filePath);
      return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } catch {
      return null;
    }
  }
}

function normalizePercent(val) {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  return Math.max(0, Math.min(100, Math.round(val)));
}

function normalizeFractionToPercent(val) {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  return Math.max(0, Math.min(100, Math.round(val * 100)));
}

function computeEffectiveQuotaFields({ fiveHour, fiveHourResetAt, weekly, weeklyResetAt, cooldownState, explicitRateLimited, now }) {
  const fiveHourResetTs = parseTimestampMs(fiveHourResetAt);
  const weeklyResetTs = parseTimestampMs(weeklyResetAt);
  const fiveHourResetPassed = Boolean(fiveHourResetTs !== null && fiveHourResetTs <= now);
  const weeklyResetPassed = Boolean(weeklyResetTs !== null && weeklyResetTs <= now);

  const effectiveFiveHour = fiveHourResetPassed && fiveHour !== null && fiveHour <= 5 ? 100 : fiveHour;
  const effectiveWeekly = weeklyResetPassed && weekly !== null && weekly <= 5 ? 100 : weekly;
  const inCooldown = Boolean(cooldownState?.inCooldown);

  // 若显式标记 rateLimited 但附带的冷却时间戳已过期，则视为限流已解除；否则保留显式限流状态
  const hasExpiredCooldown = Boolean(cooldownState && cooldownState.cooldownUntilMs !== null && !inCooldown);
  const rateLimited = inCooldown || (Boolean(explicitRateLimited) && !hasExpiredCooldown);

  const primaryPercent = effectiveWeekly !== null ? effectiveWeekly : effectiveFiveHour;
  const validPercents = [effectiveFiveHour, effectiveWeekly].filter((v) => typeof v === "number");
  const bottleneckPercent = validPercents.length > 0 ? Math.min(...validPercents) : null;
  const weeklyExhausted = effectiveWeekly !== null && effectiveWeekly <= 5;

  return {
    effectiveFiveHour,
    effectiveWeekly,
    fiveHourResetPassed,
    weeklyResetPassed,
    inCooldown,
    cooldownUntil: inCooldown ? cooldownState.cooldownUntil : "",
    cooldownRemainingMs: inCooldown ? cooldownState.cooldownRemainingMs : 0,
    rateLimited,
    primaryPercent,
    bottleneckPercent,
    weeklyExhausted
  };
}

// 直连模式下 Omni 驱动可能已停刷。只提取额度字段，不读取其他偏好或写回共享池。
function readTraySnapshot(key) {
  try {
    const data = execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", TRAY_QUOTA_PATH], {
      encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"]
    });
    const { fetchedAt, bucket } = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
    if (!Number.isFinite(fetchedAt) || !bucket) return null;
    // 托盘使用 Apple 纪元秒，窗口重置时间则是 Unix 秒。
    const fetchedMs = (fetchedAt + 978_307_200) * 1000;
    const values = { fiveHour: null, weekly: null, fiveHourResetAt: "", weeklyResetAt: "" };
    for (const slot of [bucket.primary, bucket.secondary]) {
      if (!Number.isFinite(slot?.usedPercent) || slot.usedPercent < 0 || slot.usedPercent > 100) continue;
      const field = slot.windowDurationMins === 300 ? "fiveHour" : slot.windowDurationMins === 10080 ? "weekly" : null;
      if (!field) continue;
      const reset = parseTimestampMs(slot.resetsAt);
      values[field] = Math.round(100 - slot.usedPercent);
      values[`${field}ResetAt`] = reset ? new Date(reset).toISOString() : "";
    }
    return values.fiveHour === null && values.weekly === null ? null : { fetchedMs, values };
  } catch {
    return null;
  }
}

function parseOmniQuotaObject(raw, now = Date.now(), tray = {}) {
  const pools = raw?.pools && typeof raw.pools === "object" ? Object.values(raw.pools) : [];
  const out = [];
  for (const p of pools) {
    if (!p || typeof p !== "object" || p.available === false) continue;
    const poolKey = String(p.key || p.provider || "").trim();
    const isFreePool = /free/i.test(poolKey) || /free/i.test(String(p.planType || "")) || p.family === "local" || p.family === "google-free";
    // 免费独立池保留独立 key，绝不按 family 覆盖反重力付费 Google 主池的真实周余量
    const key = isFreePool ? (poolKey || String(p.family || "").trim()) : String(p.family || poolKey).trim();
    if (!key) continue;

    const snapshot = tray[poolKey];
    const useTray = snapshot && snapshot.fetchedMs <= now && now - snapshot.fetchedMs <= TRAY_MAX_AGE_MS
      && snapshot.fetchedMs > (parseTimestampMs(p.updatedAt) ?? 0);
    const quota = useTray ? snapshot.values : p;
    const fiveHour = normalizePercent(quota.fiveHour);
    const weekly = normalizePercent(quota.weekly);
    const fiveHourResetAt = typeof quota.fiveHourResetAt === "string" ? quota.fiveHourResetAt : "";
    const weeklyResetAt = typeof quota.weeklyResetAt === "string" ? quota.weeklyResetAt : "";
    const cooldownState = evaluateCooldownState(p.cooldownUntil ? { cooldownUntil: p.cooldownUntil } : p.cooldown, now);
    const eff = computeEffectiveQuotaFields({
      fiveHour,
      fiveHourResetAt,
      weekly,
      weeklyResetAt,
      cooldownState,
      explicitRateLimited: p.rateLimited,
      now
    });

    const noteParts = [];
    if (useTray) noteParts.push("本机余量托盘");
    else if (typeof p.note === "string" && p.note.trim()) noteParts.push(p.note.trim());
    if (eff.inCooldown) {
      const mins = Math.max(1, Math.ceil(eff.cooldownRemainingMs / 60_000));
      noteParts.push(`冷却中（约${mins}分后恢复）`);
    }

    out.push({
      key,
      poolKey: String(p.key || key),
      provider: String(p.provider || p.key || ""),
      label: String(p.label || p.key || key),
      source: "omni",
      fiveHour,
      fiveHourReset: formatResetCountdown(fiveHourResetAt, now),
      fiveHourResetAt,
      weekly,
      weeklyReset: formatResetCountdown(weeklyResetAt, now),
      weeklyResetAt,
      effectiveFiveHour: eff.effectiveFiveHour,
      effectiveWeekly: eff.effectiveWeekly,
      fiveHourResetPassed: eff.fiveHourResetPassed,
      weeklyResetPassed: eff.weeklyResetPassed,
      primaryPercent: eff.primaryPercent,
      bottleneckPercent: eff.bottleneckPercent,
      weeklyExhausted: eff.weeklyExhausted,
      inCooldown: eff.inCooldown,
      cooldownUntil: eff.cooldownUntil,
      note: noteParts.join(" · "),
      rateLimited: eff.rateLimited,
      statusOnly: fiveHour === null && weekly === null
    });
  }
  return out;
}

function parseAgyPoolObject(raw, now = Date.now()) {
  const accounts = Array.isArray(raw?.accounts) ? raw.accounts.filter((a) => a && a.enabled !== false) : [];
  const accountCount = accounts.length;
  let accId = "";
  const families = [];

  if (accounts.length > 0) {
    const familyOrder = [
      { key: "google", label: "Google (Gemini)" },
      { key: "anthropic", label: "Anthropic (Claude)" },
      { key: "openai", label: "OpenAI" }
    ];
    for (const f of familyOrder) {
      const activeId = raw?.activeAccountIds?.[f.key] ?? raw?.lastActiveAccountId ?? raw?.primaryAccountId
        ?? (accounts.length === 1 ? accounts[0].id : null);
      const acc = activeId ? accounts.find((a) => String(a.id) === String(activeId)) : null;
      // Quota data belongs to an account. Never borrow another family's or
      // another account's values when ownership is absent or stale.
      if (!acc) continue;
      if (!accId) accId = String(acc.id ?? "");
      const quotas = acc?.quotas && typeof acc.quotas === "object" ? acc.quotas : {};
      const cooldowns = acc?.cooldowns && typeof acc.cooldowns === "object" ? acc.cooldowns : {};
      const q = quotas[f.key];
      if (!q || typeof q !== "object") continue;
      const fiveHour = normalizeFractionToPercent(q.remainingFraction);
      const weekly = normalizeFractionToPercent(q.weeklyFraction);
      if (fiveHour === null && weekly === null) continue;

      const fiveHourResetAt = typeof q.resetTime === "string" ? q.resetTime : "";
      const weeklyResetAt = typeof q.weeklyResetTime === "string" ? q.weeklyResetTime : "";
      const cooldownState = evaluateCooldownState(cooldowns[f.key], now);
      const eff = computeEffectiveQuotaFields({
        fiveHour,
        fiveHourResetAt,
        weekly,
        weeklyResetAt,
        cooldownState,
        explicitRateLimited: false,
        now
      });

      const noteParts = [];
      if (eff.inCooldown) {
        const mins = Math.max(1, Math.ceil(eff.cooldownRemainingMs / 60_000));
        noteParts.push(`冷却中（约${mins}分后恢复）`);
      }

      families.push({
        key: f.key,
        ...(f.key === "google" ? { poolKey: "agy-google", provider: "antigravity" } : {}),
        label: f.label,
        source: "agy",
        fiveHour,
        fiveHourReset: formatResetCountdown(fiveHourResetAt, now),
        fiveHourResetAt,
        weekly,
        weeklyReset: formatResetCountdown(weeklyResetAt, now),
        weeklyResetAt,
        effectiveFiveHour: eff.effectiveFiveHour,
        effectiveWeekly: eff.effectiveWeekly,
        fiveHourResetPassed: eff.fiveHourResetPassed,
        weeklyResetPassed: eff.weeklyResetPassed,
        primaryPercent: eff.primaryPercent,
        bottleneckPercent: eff.bottleneckPercent,
        weeklyExhausted: eff.weeklyExhausted,
        inCooldown: eff.inCooldown,
        cooldownUntil: eff.cooldownUntil,
        rateLimited: eff.rateLimited,
        note: noteParts.join(" · ")
      });
    }
  }

  return { accountCount, accId, families };
}

/**
 * 统一跨插件额度状态总线：
 * 1. 基于文件 inode/size/ns-mtime 签名与短 TTL 缓存消除多头重复读盘与 JSON 解析风暴；
 * 2. 独立文件的 Last-Known-Good 容错回退，损坏/半写 JSON 时绝不闪退归零；
 * 3. 异步单飞合流（in-flight dedupe），防止前端并发拉取或状态查询触发重复探测。
 */
export function createQuotaStateBus({
  ttlMs = DEFAULT_QUOTA_CACHE_TTL_MS,
  lkgMaxAgeMs = DEFAULT_QUOTA_LKG_MAX_AGE_MS,
  wallNowFn = () => Date.now()
} = {}) {
  const fileCache = new Map();
  const summaryCache = new Map();
  const inFlightSummaries = new Map();
  let trayCache = {};

  function traySignature(omniPath) {
    return omniPath === DEFAULT_OMNI_QUOTA_PATH ? getFileStatSignature(TRAY_QUOTA_PATH) : null;
  }

  function readTray(sig) {
    if (!sig) return undefined;
    // 目录查询和其他池的文件事件都复用快照，只有托盘文件实际变化才调用 plutil。
    if (sig !== trayCache.sig) {
      trayCache = { sig, pools: { codex: readTraySnapshot("lastQuotaSnapshot"), "claude-code": readTraySnapshot("lastClaudeSnapshot") } };
    }
    return trayCache.pools;
  }

  function invalidate() {
    fileCache.clear();
    summaryCache.clear();
  }

  function readJsonResilient(filePath, { forceRefresh = false } = {}) {
    if (!filePath) {
      return { exists: false, data: null, statSig: "empty", degraded: false };
    }
    const wallNow = wallNowFn();
    const statSig = getFileStatSignature(filePath);
    if (!statSig) {
      fileCache.delete(filePath);
      return { exists: false, data: null, statSig: "missing", degraded: false };
    }
    const prev = fileCache.get(filePath);
    if (
      !forceRefresh &&
      prev &&
      prev.statSig === statSig &&
      wallNow - prev.readAt < ttlMs &&
      prev.data !== undefined
    ) {
      return {
        exists: true,
        data: prev.data,
        statSig,
        degraded: Boolean(prev.degraded)
      };
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("invalid json root");
      }
      fileCache.set(filePath, {
        statSig,
        readAt: wallNow,
        data: parsed,
        degraded: false,
        lastGoodData: parsed,
        lastGoodAt: wallNow
      });
      return { exists: true, data: parsed, statSig, degraded: false };
    } catch {
      if (prev && prev.lastGoodData && wallNow - prev.lastGoodAt <= lkgMaxAgeMs) {
        fileCache.set(filePath, {
          ...prev,
          statSig,
          readAt: wallNow,
          data: prev.lastGoodData,
          degraded: true
        });
        return {
          exists: true,
          data: prev.lastGoodData,
          statSig,
          degraded: true
        };
      }
      return { exists: true, data: null, statSig, degraded: true };
    }
  }

  function readOmniPools(omniQuotaPath = DEFAULT_OMNI_QUOTA_PATH, now = wallNowFn(), opts = {}) {
    try {
      const res = readJsonResilient(omniQuotaPath, opts);
      if (!res.exists || !res.data) return [];
      return parseOmniQuotaObject(res.data, now, readTray(traySignature(omniQuotaPath)));
    } catch {
      return [];
    }
  }

  function readSummary(poolPath = DEFAULT_AGY_POOL_PATH, now = wallNowFn(), omniQuotaPath, opts = {}) {
    try {
      const resolvedOmniPath = omniQuotaPath !== undefined
        ? omniQuotaPath
        : (poolPath === DEFAULT_AGY_POOL_PATH ? DEFAULT_OMNI_QUOTA_PATH : "");

      const wallNow = wallNowFn();
      const evalSec = Math.floor(now / 1000);
      const poolSig = poolPath ? (getFileStatSignature(poolPath) || "missing") : "empty";
      const traySig = traySignature(resolvedOmniPath);
      const omniSig = resolvedOmniPath ? `${getFileStatSignature(resolvedOmniPath) || "missing"}:${traySig}` : "empty";
      const cacheKey = `${poolPath || ""}|${resolvedOmniPath || ""}|${evalSec}`;

      const cached = summaryCache.get(cacheKey);
      if (
        !opts.forceRefresh &&
        cached &&
        cached.poolSig === poolSig &&
        cached.omniSig === omniSig &&
        wallNow - cached.cachedAt < ttlMs
      ) {
        return cached.value;
      }

      const poolRes = readJsonResilient(poolPath, opts);
      const agyParsed = poolRes.data ? parseAgyPoolObject(poolRes.data, now) : { accountCount: 0, accId: "", families: [] };
      const families = [...agyParsed.families];
      const accountCount = agyParsed.accountCount;
      const accId = agyParsed.accId;

      const omniRes = resolvedOmniPath ? readJsonResilient(resolvedOmniPath, opts) : { exists: false, data: null, degraded: false };
      const omniPools = omniRes.data ? parseOmniQuotaObject(omniRes.data, now, readTray(traySig)) : [];
      const degraded = Boolean(poolRes.degraded || omniRes.degraded);

      // 当独立 Claude 池真正活跃且有真实数值（非 statusOnly）时，保留反重力自带 Claude 为独立 agy-anthropic 条目
      const hasValidStandaloneAnthropic = Boolean(resolvedOmniPath) && omniPools.some(
        (op) => op.key === "anthropic" && !op.statusOnly && (op.weekly !== null || op.fiveHour !== null)
      );

      if (hasValidStandaloneAnthropic) {
        const agyClaudeIdx = families.findIndex((f) => f.key === "anthropic" && f.source === "agy");
        if (agyClaudeIdx >= 0) {
          families[agyClaudeIdx] = {
            ...families[agyClaudeIdx],
            key: "agy-anthropic",
            poolKey: "agy-anthropic",
            provider: "antigravity",
            label: "反重力 · Claude"
          };
        }
      }

      for (const op of omniPools) {
        const isFreePool = /free/i.test(String(op.poolKey || "")) || op.key === "local" || op.key === "local-free" || op.key === "gemini-free";
        const existingIdx = isFreePool
          ? families.findIndex((f) => f.poolKey === op.poolKey || f.key === op.key)
          : families.findIndex((f) => f.key === op.key);
        if (existingIdx >= 0) {
          // 若同 key 覆盖且为状态占位（无数值），不抹掉已有真实 AGY 数值
          if (op.statusOnly && !families[existingIdx].statusOnly) {
            continue;
          }
          families[existingIdx] = { ...op };
        } else {
          families.push(op);
        }
      }

      if (families.length === 0) {
        summaryCache.set(cacheKey, { poolSig, omniSig, cachedAt: wallNow, value: null });
        if (summaryCache.size > 32) {
          const oldest = summaryCache.keys().next().value;
          if (oldest !== undefined) summaryCache.delete(oldest);
        }
        return null;
      }

      const primary = families.find((f) => f.key === "google") ?? families.find((f) => !f.statusOnly) ?? families[0] ?? null;
      const primaryParts = [];
      const weeklyFirstInCompact = Boolean(
        primary &&
        primary.weekly !== null &&
        primary.weekly !== undefined &&
        (primary.weekly <= 20 || primary.inCooldown || primary.fiveHour === null || primary.fiveHour === undefined)
      );
      if (weeklyFirstInCompact) {
        const rw = primary.weeklyReset ? `(${primary.weeklyReset})` : "";
        primaryParts.push(`周 ${primary.weekly}%${rw}`);
        if (primary?.fiveHour !== null && primary?.fiveHour !== undefined) {
          const r5 = primary.fiveHourReset ? `(${primary.fiveHourReset})` : "";
          primaryParts.push(`5h ${primary.fiveHour}%${r5}`);
        }
      } else {
        if (primary?.fiveHour !== null && primary?.fiveHour !== undefined) {
          const r5 = primary.fiveHourReset ? `(${primary.fiveHourReset})` : "";
          primaryParts.push(`5h ${primary.fiveHour}%${r5}`);
        }
        if (primary?.weekly !== null && primary?.weekly !== undefined) {
          const rw = primary.weeklyReset ? `(${primary.weeklyReset})` : "";
          primaryParts.push(`周 ${primary.weekly}%${rw}`);
        }
      }
      if (primary?.inCooldown) {
        primaryParts.push("冷却中");
      }
      const poolSegments = [];
      if (primaryParts.length > 0) {
        poolSegments.push(primaryParts.join(" / "));
      }
      const codexPool = families.find((f) => f.key === "openai" && f.source === "omni");
      if (codexPool && typeof codexPool.weekly === "number") {
        poolSegments.push(`Codex周 ${codexPool.weekly}%`);
      }
      const claudePool = families.find((f) => f.key === "anthropic" && f.source === "omni");
      if (claudePool && typeof claudePool.weekly === "number") {
        poolSegments.push(`Claude周 ${claudePool.weekly}%`);
      }

      const refreshKey = families
        .map((f) => [
          f.key,
          f.source || "",
          `5h:${f.fiveHour ?? "na"}`,
          `5hb:${bucketResetWindow(f.fiveHourResetAt, 15 * 60_000, now)}`,
          `wk:${f.weekly ?? "na"}`,
          `wkb:${bucketResetWindow(f.weeklyResetAt, 60 * 60_000, now)}`,
          f.inCooldown ? "cd" : "",
          f.rateLimited ? "rl" : ""
        ].join(":"))
        .join("|") + `|acc:${accId}`;

      const result = {
        accountCount,
        omniPoolCount: omniPools.length,
        degraded,
        primary,
        compactTag: poolSegments.join(" | "),
        refreshKey,
        families
      };

      summaryCache.set(cacheKey, { poolSig, omniSig, cachedAt: wallNow, value: result });
      if (summaryCache.size > 32) {
        const oldest = summaryCache.keys().next().value;
        if (oldest !== undefined) summaryCache.delete(oldest);
      }
      return result;
    } catch {
      return null;
    }
  }

  function readSummaryAsync(poolPath = DEFAULT_AGY_POOL_PATH, now = wallNowFn(), omniQuotaPath, opts = {}) {
    const resolvedOmniPath = omniQuotaPath !== undefined
      ? omniQuotaPath
      : (poolPath === DEFAULT_AGY_POOL_PATH ? DEFAULT_OMNI_QUOTA_PATH : "");
    const evalSec = Math.floor(now / 1000);
    const dedupeKey = `${poolPath || ""}|${resolvedOmniPath || ""}|${evalSec}|${opts.forceRefresh ? "1" : "0"}`;
    if (inFlightSummaries.has(dedupeKey)) {
      return inFlightSummaries.get(dedupeKey);
    }
    const promise = Promise.resolve()
      .then(() => readSummary(poolPath, now, omniQuotaPath, opts))
      .finally(() => {
        if (inFlightSummaries.get(dedupeKey) === promise) {
          inFlightSummaries.delete(dedupeKey);
        }
      });
    inFlightSummaries.set(dedupeKey, promise);
    return promise;
  }

  return {
    invalidate,
    readOmniPools,
    readSummary,
    readSummaryAsync,
    getInFlightCount: () => inFlightSummaries.size
  };
}

export const defaultQuotaBus = createQuotaStateBus();

export function invalidateQuotaCache() {
  defaultQuotaBus.invalidate();
}

export function readOmniQuotaPools(omniQuotaPath = DEFAULT_OMNI_QUOTA_PATH, now = Date.now(), opts = {}) {
  return defaultQuotaBus.readOmniPools(omniQuotaPath, now, opts);
}

export function readAgyPoolQuotaSummary(poolPath = DEFAULT_AGY_POOL_PATH, now = Date.now(), omniQuotaPath, opts = {}) {
  return defaultQuotaBus.readSummary(poolPath, now, omniQuotaPath, opts);
}

export function readAgyPoolQuotaSummaryAsync(poolPath = DEFAULT_AGY_POOL_PATH, now = Date.now(), omniQuotaPath, opts = {}) {
  return defaultQuotaBus.readSummaryAsync(poolPath, now, omniQuotaPath, opts);
}

export function formatQuotaMarkdown(summary) {
  if (!summary || !Array.isArray(summary.families) || summary.families.length === 0) {
    return "暂未读取到在线 AI 池额度数据（请确认 `dsh-agy-link` 或 `dsh-omni-link` 已登录并同步过配额）。";
  }
  const hasNotes = summary.families.some((f) => f.note);
  const titleParts = [];
  if (summary.accountCount > 0) titleParts.push(`AGY 账号池：${summary.accountCount} 个`);
  if (summary.omniPoolCount > 0) titleParts.push(`独立驱动池：${summary.omniPoolCount} 个`);
  if (summary.degraded) titleParts.push("已启用最近有效缓存兜底");
  const lines = [
    `### 在线 AI 全池实时额度（${titleParts.join(" · ") || "动态探测"}）`,
    hasNotes
      ? `| 模型池 | 周剩余额度 | 周重置 | 5 小时剩余 | 5 小时重置 | 说明 |`
      : `| 模型家族 | 周剩余额度 | 周重置 | 5 小时剩余 | 5 小时重置 |`,
    hasNotes
      ? `| :--- | :--- | :--- | :--- | :--- | :--- |`
      : `| :--- | :--- | :--- | :--- | :--- |`
  ];
  for (const f of summary.families) {
    const wk = f.weekly === null ? "—" : `**${f.weekly}%**`;
    const wkr = f.weeklyReset || "—";
    const h5 = f.fiveHour === null ? "—" : `**${f.fiveHour}%**`;
    const h5r = f.fiveHourReset || "—";
    if (hasNotes) {
      lines.push(`| ${f.label} | ${wk} | ${wkr} | ${h5} | ${h5r} | ${f.note || "—"} |`);
    } else {
      lines.push(`| ${f.label} | ${wk} | ${wkr} | ${h5} | ${h5r} |`);
    }
  }
  return lines.join("\n");
}
