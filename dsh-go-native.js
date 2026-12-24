// DSH Go native plugin integration (protocol v1) for dsh-go-effort.
// Mounts only when dsh-go-bridge exposes `ctx.dshGo`; pure desktop hosts ignore it.

import os from "node:os";
import { FIVE_HOUR_WINDOW_MS, WEEKLY_WINDOW_MS, computeQuotaPacing } from "./src/effort/quota.js";

const EFFORT_CYCLE = ["auto", "low", "medium", "high", "xhigh"];
const VALID_EFFORTS = new Set([...EFFORT_CYCLE, "max"]);

const MAX_STRIP_LEN = 24;
const MAX_TOAST_LEN = 40;
const MAX_TITLE_LEN = 16;
const MAX_SESSION_ID_LEN = 256;
const DEFAULT_REQUEST_DEDUPE_TTL_MS = 15_000;
const HOST_STATUS_TIMEOUT_MS = 2_600;

function isEnLocale(locale) {
  return typeof locale === "string" && locale.toLowerCase().startsWith("en");
}

function t(locale, zh, en) {
  return isEnLocale(locale) ? en : zh;
}

function cleanControlChars(raw) {
  return String(raw ?? "").replace(/[\u0000-\u001F\u007F]+/g, " ");
}

function truncateText(raw, maxLen) {
  const clean = cleanControlChars(raw).replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const chars = [...clean];
  return chars.length > maxLen ? `${chars.slice(0, Math.max(1, maxLen - 1)).join("")}…` : clean;
}

function clampToast(raw) {
  return truncateText(raw, MAX_TOAST_LEN);
}

function normalizeScope(rawScope) {
  if (!rawScope || typeof rawScope !== "object" || Array.isArray(rawScope)) {
    return {};
  }
  const out = {};
  for (const key of ["sessionId", "turnId", "messageId", "callId"]) {
    const val = rawScope[key];
    if (typeof val === "string") {
      const cleaned = cleanControlChars(val).trim();
      if (cleaned) out[key] = [...cleaned].slice(0, MAX_SESSION_ID_LEN).join("");
    }
  }
  return out;
}

function normalizeCaps(rawCaps) {
  if (!rawCaps || typeof rawCaps !== "object" || Array.isArray(rawCaps)) {
    return { locale: "zh-CN" };
  }
  return {
    locale: typeof rawCaps.locale === "string" && rawCaps.locale.trim() ? rawCaps.locale.trim() : "zh-CN",
    protocol: typeof rawCaps.protocol === "number" ? rawCaps.protocol : 1,
  };
}

function normalizeEvent(rawEvent) {
  if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) {
    return { locale: "zh-CN", action: "", value: undefined, requestId: "" };
  }
  const rawReqId = rawEvent.requestId ?? rawEvent.idempotencyKey ?? rawEvent.tapId ?? "";
  const requestId =
    typeof rawReqId === "string" || typeof rawReqId === "number"
      ? cleanControlChars(rawReqId).trim().slice(0, 128)
      : "";
  return {
    locale: typeof rawEvent.locale === "string" && rawEvent.locale.trim() ? rawEvent.locale.trim() : "zh-CN",
    action: typeof rawEvent.action === "string" ? cleanControlChars(rawEvent.action).trim().slice(0, 64) : "",
    value: rawEvent.value,
    requestId,
  };
}

function effortDisplayName(effort, locale) {
  const key = String(effort || "auto").toLowerCase();
  const mapZh = {
    auto: "跟随模型",
    low: "低档",
    medium: "中档",
    high: "高档",
    xhigh: "极高",
    max: "满血",
  };
  const mapEn = {
    auto: "Auto",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "XHigh",
    max: "Max",
  };
  return (isEnLocale(locale) ? mapEn[key] : mapZh[key]) || key;
}

function finitePercent(val) {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  return Math.max(0, Math.min(100, Math.round(val)));
}

function pctTone(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return "info";
  if (pct <= 10) return "bad";
  if (pct <= 30) return "warn";
  return "good";
}

function resolveQuotaSnapshot(entry) {
  if (!entry || typeof entry !== "object") {
    return {
      fiveHour: null,
      weekly: null,
      inCooldown: false,
      rateLimited: false,
      weeklyExhausted: false,
      bottleneck: null,
      cooldownNote: "",
    };
  }
  const fiveHour = finitePercent(entry.effectiveFiveHour ?? entry.fiveHour);
  const weekly = finitePercent(entry.effectiveWeekly ?? entry.weekly);
  const inCooldown = Boolean(entry.inCooldown);
  const rateLimited = Boolean(entry.rateLimited || inCooldown);
  const weeklyExhausted = Boolean(entry.weeklyExhausted ?? (weekly !== null && weekly <= 5));
  const valid = [fiveHour, weekly].filter((v) => v !== null);
  const bottleneck =
    typeof entry.bottleneckPercent === "number" && Number.isFinite(entry.bottleneckPercent)
      ? finitePercent(entry.bottleneckPercent)
      : valid.length > 0
        ? Math.min(...valid)
        : null;

  let cooldownNote = "";
  if (inCooldown) {
    const untilTs = entry.cooldownUntil ? Date.parse(entry.cooldownUntil) : NaN;
    if (Number.isFinite(untilTs) && untilTs > Date.now()) {
      const mins = Math.max(1, Math.ceil((untilTs - Date.now()) / 60_000));
      cooldownNote = `冷却中（约${mins}分后恢复）`;
    } else {
      cooldownNote = "冷却中";
    }
  } else if (rateLimited) {
    cooldownNote = "限流保护中";
  }

  return {
    fiveHour,
    weekly,
    inCooldown,
    rateLimited,
    weeklyExhausted,
    bottleneck,
    cooldownNote,
  };
}

function shortPoolTag(entry, locale) {
  if (!entry || typeof entry !== "object") return "";
  const key = String(entry.poolKey || entry.key || "").toLowerCase();
  if (key === "agy-anthropic") return isEnLocale(locale) ? "AGY·Claude" : "反Claude";
  if (key === "openai" || key === "codex") return "Codex";
  if (key === "anthropic" || key === "claude-code") return "Claude";
  if (key === "local-free" || key === "local") return isEnLocale(locale) ? "Local" : "本机";
  if (key === "gemini-free") return isEnLocale(locale) ? "Free" : "免费";
  return "";
}

function pickSummaryTargetPool(summary, activeFamilyKey = "") {
  if (!summary || typeof summary !== "object") return null;
  const families = Array.isArray(summary.families) ? summary.families : [];
  const key = String(activeFamilyKey || "").trim().toLowerCase();
  if (key === "__untracked__") return null;
  if (key === "__omni_auto__") {
    const paid = families.filter((f) => f && !/free|local/i.test(String(f.poolKey || f.key || "")));
    const healthy = paid
      .filter((f) => !f.inCooldown && !f.rateLimited && !f.weeklyExhausted)
      .sort((a, b) => (b.effectiveWeekly ?? b.weekly ?? 0) - (a.effectiveWeekly ?? a.weekly ?? 0));
    if (healthy.length > 0) return healthy[0];
    if (paid.length > 0) return paid[0];
  }
  if (key === "agy-anthropic") {
    return (
      families.find((f) => f && f.key === "agy-anthropic") ||
      families.find((f) => f && f.key === "anthropic" && f.source === "agy") ||
      families.find((f) => f && f.key === "anthropic") ||
      null
    );
  }
  if (key) {
    const hit = families.find((f) => f && (f.key === key || f.poolKey === key || f.provider === key));
    if (hit) return hit;
  }
  return summary.primary && typeof summary.primary === "object" ? summary.primary : families[0] || null;
}

function buildStripData({ runtimeState, summary, activeFamilyKey = "" }, locale) {
  const effortLabel = effortDisplayName(runtimeState?.effortOverride || "auto", locale);
  if (String(activeFamilyKey || "").trim().toLowerCase() === "__untracked__") {
    return {
      text: truncateText(`${effortLabel} · ${t(locale, "按量/点看全池", "Pay-as-you-go")}`, MAX_STRIP_LEN),
      icon: "chart",
      tone: "info",
    };
  }
  const primary = pickSummaryTargetPool(summary, activeFamilyKey);
  if (!primary || typeof primary !== "object") {
    return {
      text: truncateText(t(locale, `思考 ${effortLabel} · 点看额度`, `Effort ${effortLabel} · Quota`), MAX_STRIP_LEN),
      icon: "chart",
      tone: "info",
    };
  }

  const snap = resolveQuotaSnapshot(primary);
  const poolPrefix = shortPoolTag(primary, locale);
  const parts = [effortLabel];
  const weeklyFirst = Boolean(
    snap.weekly !== null && (snap.weekly <= 20 || snap.inCooldown || snap.rateLimited || snap.fiveHour === null),
  );

  if (snap.inCooldown || snap.rateLimited) {
    if (snap.weekly !== null) parts.push(`${poolPrefix ? `${poolPrefix}` : ""}${t(locale, "周", "Wk")} ${snap.weekly}%`);
    parts.push(t(locale, "冷却中", "Cooldown"));
    if (snap.fiveHour !== null && parts.length < 3) parts.push(`5h ${snap.fiveHour}%`);
  } else if (poolPrefix) {
    // 非主池（如 Codex / Claude）在 24 字手机条内优先紧凑展示周余量，绝不因截断丢失周百分比
    const segs = [];
    if (snap.weekly !== null) segs.push(`${poolPrefix}${t(locale, "周", "Wk")}${snap.weekly}%`);
    if (snap.fiveHour !== null) segs.push(`5h${snap.fiveHour}%`);
    if (segs.length > 0) parts.push(segs.join("/"));
  } else if (weeklyFirst) {
    if (snap.weekly !== null) parts.push(`${t(locale, "周", "Wk")} ${snap.weekly}%`);
    if (snap.fiveHour !== null) parts.push(`5h ${snap.fiveHour}%`);
  } else {
    if (snap.fiveHour !== null) parts.push(`5h ${snap.fiveHour}%`);
    if (snap.weekly !== null) parts.push(`${t(locale, "周", "Wk")} ${snap.weekly}%`);
  }

  const tone = snap.inCooldown || snap.rateLimited || snap.weeklyExhausted ? "bad" : pctTone(snap.bottleneck);

  return {
    text: truncateText(parts.join(" · "), MAX_STRIP_LEN),
    icon: "chart",
    tone,
  };
}

function buildQuotaPanelData({ runtimeState, summary, cacheWarmthText, activeFamilyKey = "" }, locale) {
  const currentEffort = String(runtimeState?.effortOverride || "auto").toLowerCase();
  const isUntracked = String(activeFamilyKey || "").trim().toLowerCase() === "__untracked__";
  const primary = pickSummaryTargetPool(summary, activeFamilyKey);
  const pSnap = resolveQuotaSnapshot(primary);
  const hasFiveHour = !isUntracked && pSnap.fiveHour !== null;
  const hasWeekly = !isUntracked && pSnap.weekly !== null;
  const fiveHour = hasFiveHour ? pSnap.fiveHour : 0;
  const weekly = hasWeekly ? pSnap.weekly : 0;

  const families = Array.isArray(summary?.families) ? summary.families : [];
  const familyItems = families
    .filter((f) => f && typeof f === "object")
    .slice(0, 12)
    .map((f) => {
      const fSnap = resolveQuotaSnapshot(f);
      const h5 = fSnap.fiveHour === null ? "—" : `5h ${fSnap.fiveHour}%`;
      const wk = fSnap.weekly === null ? "—" : `${t(locale, "周", "Wk")} ${fSnap.weekly}%`;
      const weeklyPriority = fSnap.weekly !== null && (fSnap.weekly <= 20 || fSnap.inCooldown || fSnap.rateLimited);
      const trailing = fSnap.inCooldown
        ? `${wk} · ${t(locale, "冷却中", "Cooldown")}`
        : weeklyPriority
          ? `${wk} / ${h5}`
          : `${wk} / ${h5}`;
      const resetParts = [
        f.weeklyReset ? `${t(locale, "周", "Wk")}: ${f.weeklyReset}` : "",
        f.fiveHourReset ? `5h: ${f.fiveHourReset}` : "",
        f.note || fSnap.cooldownNote || "",
      ].filter(Boolean);
      const tone = fSnap.inCooldown || fSnap.rateLimited || fSnap.weeklyExhausted ? "bad" : pctTone(fSnap.bottleneck);

      return {
        title: truncateText(f.label || f.key || "Pool", 48),
        subtitle: truncateText(resetParts.join(" · ") || t(locale, "在线配额池", "Live quota pool"), 72),
        trailing: truncateText(trailing, 32),
        icon: "chart",
        tone,
      };
    });

  const baseRouteText = cacheWarmthText || t(locale, "点下方选项即可即时切换思考强度档位。", "Pick an effort level below to apply immediately.");

  let guardNotice = "";
  if (isUntracked) {
    guardNotice = t(
      locale,
      "当前模型为按量计费或未接入固定周额池，下方仍展示全部在线池余量。",
      "Current model is pay-as-you-go or has no fixed weekly pool. Live pools are listed below.",
    );
  } else if (pSnap.inCooldown || pSnap.rateLimited) {
    guardNotice = t(
      locale,
      `当前主力池处于${pSnap.cooldownNote || "冷却中"}，请优先看周余量或切换富余通道。`,
      `Primary pool is in ${pSnap.cooldownNote ? "cooldown" : "rate-limit"}. Check weekly quota or switch pools.`,
    );
  } else if (pSnap.weeklyExhausted && fiveHour >= 80) {
    guardNotice = t(
      locale,
      `周余量仅 ${weekly}%（已耗尽），切勿被 5h ${fiveHour}% 假象误导。`,
      `Weekly quota exhausted (${weekly}%), do not rely on 5h ${fiveHour}%.`,
    );
  }

  const routeText = guardNotice ? `${guardNotice} ${baseRouteText}` : baseRouteText;

  const weeklyTone =
    pSnap.inCooldown || pSnap.rateLimited || pSnap.weeklyExhausted
      ? "bad"
      : hasWeekly
        ? pctTone(weekly)
        : "info";

  const fiveHourTone =
    pSnap.inCooldown || pSnap.rateLimited
      ? "bad"
      : pSnap.weeklyExhausted
        ? "warn"
        : hasFiveHour
          ? pctTone(fiveHour)
          : "info";

  const formatPaceTag = (pacing) => {
    if (!pacing || !pacing.showTimeMarker) return "";
    if (pacing.status === "surplus") return t(locale, `富裕+${pacing.surplusPct}%`, `Surplus +${pacing.surplusPct}%`);
    if (pacing.status === "burning_fast") return t(locale, `偏快-${pacing.surplusPct}%`, `Fast -${pacing.surplusPct}%`);
    return t(locale, "节奏均衡", "On pace");
  };

  const weeklyPaceTag = hasWeekly ? formatPaceTag(computeQuotaPacing(weekly, primary?.weeklyResetAt, WEEKLY_WINDOW_MS)) : "";
  const fiveHourPaceTag = hasFiveHour ? formatPaceTag(computeQuotaPacing(fiveHour, primary?.fiveHourResetAt, FIVE_HOUR_WINDOW_MS)) : "";

  const weeklyCaptionParts = hasWeekly
    ? [`${weekly}%`, weeklyPaceTag, primary?.weeklyReset || "", pSnap.cooldownNote || ""].filter(Boolean)
    : [t(locale, "暂无周池数据", "No weekly pool data")];

  const fiveHourCaptionParts = hasFiveHour
    ? [`${fiveHour}%`, fiveHourPaceTag, primary?.fiveHourReset || "", pSnap.inCooldown ? t(locale, "池冷却中", "Cooling down") : ""].filter(Boolean)
    : [t(locale, "暂无 5 小时池数据", "No 5h pool data")];

  return {
    effortValue: currentEffort,
    effortLabel: effortDisplayName(currentEffort, locale),
    weeklyDisplay: hasWeekly ? (pSnap.inCooldown ? `${weekly}% ❄` : `${weekly}%`) : "—",
    weeklyValue: weekly,
    weeklyCaption: truncateText(weeklyCaptionParts.join(" · "), 80),
    weeklyTone,
    fiveHourDisplay: hasFiveHour ? `${fiveHour}%` : "—",
    fiveHourValue: fiveHour,
    fiveHourCaption: truncateText(fiveHourCaptionParts.join(" · "), 80),
    fiveHourTone,
    inCooldown: pSnap.inCooldown,
    rateLimited: pSnap.rateLimited,
    routeTone: pSnap.inCooldown || pSnap.rateLimited || pSnap.weeklyExhausted ? "warn" : "info",
    routeText: truncateText(routeText, 180),
    families: familyItems,
  };
}

function buildQuotaPanelView(locale) {
  return {
    type: "stack",
    title: truncateText(t(locale, "额度与档位", "Quota & Effort"), MAX_TITLE_LEN),
    children: [
      {
        type: "row",
        children: [
          {
            type: "metric",
            label: t(locale, "当前思考档", "Effort"),
            value: { $: "data.effortLabel" },
            tone: "info",
          },
          {
            type: "metric",
            label: t(locale, "周余量(优先)", "Weekly"),
            value: { $: "data.weeklyDisplay" },
            tone: { $: "data.weeklyTone" },
          },
          {
            type: "metric",
            label: t(locale, "5小时余量", "5h Left"),
            value: { $: "data.fiveHourDisplay" },
            tone: { $: "data.fiveHourTone" },
          },
        ],
      },
      {
        type: "progress",
        label: t(locale, "周主力池（真实可用基线）", "Weekly Primary Pool"),
        value: { $: "data.weeklyValue" },
        max: 100,
        caption: { $: "data.weeklyCaption" },
        tone: { $: "data.weeklyTone" },
      },
      {
        type: "progress",
        label: t(locale, "5 小时窗口池", "5-Hour Window Pool"),
        value: { $: "data.fiveHourValue" },
        max: 100,
        caption: { $: "data.fiveHourCaption" },
        tone: { $: "data.fiveHourTone" },
      },
      {
        type: "callout",
        text: { $: "data.routeText" },
        tone: { $: "data.routeTone" },
      },
      {
        type: "options",
        id: "select-effort",
        selected: { $: "data.effortValue" },
        options: [
          {
            value: "auto",
            label: t(locale, "跟随所选模型 (auto)", "Model Default (auto)"),
            description: t(locale, "按当前所选模型的默认思考档执行", "Use selected model default effort"),
          },
          { value: "low", label: t(locale, "低档 (low)", "Low (low)") },
          { value: "medium", label: t(locale, "中档 (medium)", "Medium (medium)") },
          { value: "high", label: t(locale, "高档 (high)", "High (high)") },
          { value: "xhigh", label: t(locale, "极高 (xhigh)", "XHigh (xhigh)") },
        ],
      },
      {
        type: "list",
        items: { $: "data.families" },
      },
      {
        type: "actions",
        items: [
          { label: t(locale, "刷新额度", "Refresh"), icon: "refresh", style: "primary", action: "refresh" },
          { label: t(locale, "完整状态报告", "Full Status"), icon: "document", style: "plain", action: "full-status" },
        ],
      },
    ],
  };
}

function formatDisplaySleepSummary(ds, locale) {
  if (!ds || typeof ds !== "object") {
    return t(locale, "自动兜底已开（45分钟·避让远程桌面）", "Auto guard ON (45m)");
  }
  const isLock = ds.mode !== "sleep";
  const mins = Math.max(0, Math.round((Number(ds.idleThresholdSec ?? 2700) / 60) * 10) / 10);
  const modeStr = ds.enabled
    ? isLock
      ? t(locale, `自动兜底开(${mins}分·锁屏)`, `Auto guard ON (${mins}m)`)
      : t(locale, `自动兜底开(${mins}分·息屏)`, `Auto sleep ON (${mins}m)`)
    : t(locale, "自动兜底关(仅手动)", "Auto guard OFF");
  const remoteSuffix = ds.remoteDesktopActive
    ? t(locale, " · 远程桌面避让中", " · Remote active")
    : "";
  if (typeof ds.displayCount === "number") {
    const screenStr =
      ds.anyAwake === false
        ? t(locale, "屏幕已息屏", "Display asleep")
        : ds.screenLocked
          ? t(locale, "屏幕已锁屏", "Screen locked")
          : ds.displayCount >= 2
            ? t(locale, "双屏亮屏", "Dual awake")
            : t(locale, "屏幕亮屏", "Display awake");
    return `${screenStr} · ${modeStr}${remoteSuffix}`;
  }
  return `${modeStr}${remoteSuffix}`;
}

function formatAutoResumeSummary(ar, locale) {
  if (!ar || typeof ar !== "object") {
    return t(locale, "自动续跑已开", "Auto-resume ON");
  }
  if (!ar.enabled) {
    return t(locale, "自动续跑已关", "Auto-resume OFF");
  }
  const tracked = Number(ar.trackedActiveCount || 0);
  const resumed = Number(ar.lastResumeReport?.resumedCount || 0);
  if (resumed > 0) {
    return t(locale, `已开 · 上次接回 ${resumed} 个`, `ON · Resumed ${resumed}`);
  }
  return tracked > 0
    ? t(locale, `已开 · 追踪在途 ${tracked} 个`, `ON · Tracking ${tracked}`)
    : t(locale, "已开 · 实时守护中", "ON · Watching");
}

function buildInitialHostOpsData(locale, displaySleep = null, autoResume = null) {
  return {
    calloutText: t(
      locale,
      "点「刷新状态」检查电脑端版本、双屏息屏、重启续跑与运行中任务。",
      "Tap Refresh Status to inspect host updates, dual-display sleep, auto-resume, and active tasks.",
    ),
    calloutTone: "info",
    hostName: os.hostname(),
    currentVersion: "—",
    activeTasks: "—",
    restartStatus: t(locale, "无排队重启", "No pending restart"),
    displaySleepStatus: truncateText(formatDisplaySleepSummary(displaySleep, locale), 64),
    autoResumeStatus: truncateText(formatAutoResumeSummary(autoResume, locale), 64),
  };
}

function buildLiveHostOpsData(status, locale) {
  const activeCount = Number.isFinite(Number(status?.activeSessions?.count))
    ? Math.max(0, Number(status.activeSessions.count))
    : 0;
  const pendingRestart = status?.pendingRestart;
  const isRestartQueued = Boolean(pendingRestart?.active || pendingRestart?.scheduled);
  const remainingCount = Number.isFinite(Number(pendingRestart?.remainingActiveCount))
    ? Math.max(0, Number(pendingRestart.remainingActiveCount))
    : activeCount;
  const waitedSec = Number.isFinite(Number(pendingRestart?.waitedSec))
    ? Math.max(0, Number(pendingRestart.waitedSec))
    : 0;

  const restartStatus = isRestartQueued
    ? t(
        locale,
        `已预约等待空闲重启（剩 ${remainingCount} 任务 · 已等 ${waitedSec}s）`,
        `Queued restart (${remainingCount} active · ${waitedSec}s)`,
      )
    : status?.restarting
      ? t(locale, "正在重启中…", "Restarting…")
      : t(locale, "无排队重启", "No pending restart");

  const versionStr = status?.currentVersion
    ? status?.hasUpdate && status?.latestVersion
      ? `${status.currentVersion} → ${status.latestVersion}`
      : String(status.currentVersion)
    : t(locale, "未检测到桌面端", "Not detected");

  const calloutText = status?.restarting
    ? t(locale, "电脑端正在安全重启中，请稍候约 10～20 秒等待自动重连。", "Host restarting, please wait 10-20s to reconnect.")
    : isRestartQueued
      ? t(
          locale,
          `已排队等待 ${remainingCount} 个在途任务结束后自动重启（可点取消排队）。`,
          `Waiting for ${remainingCount} active task(s) before auto-restart.`,
        )
      : status?.hasUpdate
        ? t(
            locale,
            `检测到桌面端新版本 ${status.latestVersion}（当前 ${status.currentVersion}），运行中任务 ${activeCount} 个。`,
            `Update available: ${status.latestVersion} (current ${status.currentVersion}), ${activeCount} active task(s).`,
          )
        : t(
            locale,
            `宿主机运行正常 · 已连前端窗口 ${Number(status?.connectedUiClients || 0)} 个 · 运行中任务 ${activeCount} 个。`,
            `Host healthy · ${Number(status?.connectedUiClients || 0)} UI window(s) · ${activeCount} active task(s).`,
          );

  return {
    calloutText: truncateText(calloutText, 240),
    calloutTone: status?.restarting || isRestartQueued || status?.hasUpdate ? "warn" : "good",
    hostName: truncateText(status?.hostName || os.hostname(), 64),
    currentVersion: truncateText(versionStr, 48),
    activeTasks: String(activeCount),
    restartStatus: truncateText(restartStatus, 64),
    displaySleepStatus: truncateText(formatDisplaySleepSummary(status?.displaySleep, locale), 64),
    autoResumeStatus: truncateText(formatAutoResumeSummary(status?.autoResume, locale), 64),
  };
}

function buildHostOpsPanelView(locale) {
  return {
    type: "stack",
    title: truncateText(t(locale, "宿主机运维", "Host Ops"), MAX_TITLE_LEN),
    children: [
      {
        type: "callout",
        text: { $: "data.calloutText" },
        tone: { $: "data.calloutTone" },
      },
      {
        type: "keyValue",
        items: [
          { label: t(locale, "宿主机", "Host"), value: { $: "data.hostName" } },
          { label: t(locale, "桌面端版本", "Version"), value: { $: "data.currentVersion" } },
          { label: t(locale, "运行中任务", "Active Tasks"), value: { $: "data.activeTasks" } },
          { label: t(locale, "双屏保护", "Display Guard"), value: { $: "data.displaySleepStatus" } },
          { label: t(locale, "重启续跑", "Auto Resume"), value: { $: "data.autoResumeStatus" } },
          { label: t(locale, "重启状态", "Restart"), value: { $: "data.restartStatus" } },
        ],
      },
      {
        type: "actions",
        items: [
          { label: t(locale, "刷新状态", "Refresh Status"), icon: "refresh", style: "primary", action: "host-refresh" },
          { label: t(locale, "立即息屏", "Sleep Display"), icon: "moon", style: "plain", action: "host-sleep-display" },
          { label: t(locale, "立即亮屏", "Wake Display"), icon: "sun", style: "plain", action: "host-wake-display" },
          { label: t(locale, "安全锁屏", "Lock Screen"), icon: "lock", style: "plain", action: "host-lock-screen" },
          { label: t(locale, "开关自动兜底", "Toggle Auto Guard"), icon: "bolt", style: "plain", action: "host-toggle-auto-sleep" },
          { label: t(locale, "开关重启续跑", "Toggle Auto Resume"), icon: "refresh", style: "plain", action: "host-toggle-auto-resume" },
          { label: t(locale, "零打断刷界面", "Reload UI"), icon: "refresh", style: "plain", action: "host-reload" },
          { label: t(locale, "任务完后重启", "Restart on Idle"), icon: "clock", style: "plain", action: "host-restart-wait" },
          { label: t(locale, "立刻重启", "Restart Now"), icon: "bolt", style: "plain", action: "host-restart-now" },
          { label: t(locale, "取消排队重启", "Cancel Restart"), icon: "pin", style: "plain", action: "host-cancel" },
        ],
      },
    ],
  };
}

function createActionGuard(nowFn = () => Date.now()) {
  const inFlight = new Set();
  const cooldownUntil = new Map();
  const dedupeCache = new Map();

  const pruneDedupe = (now) => {
    if (dedupeCache.size <= 64) return;
    for (const [k, entry] of dedupeCache) {
      if (now >= entry.expiresAt) dedupeCache.delete(k);
    }
    while (dedupeCache.size > 64) {
      const oldest = dedupeCache.keys().next().value;
      if (oldest === undefined) break;
      dedupeCache.delete(oldest);
    }
  };

  function prepareGuard(actionKey, requestId, cooldownMs, inFlightMessage, cooldownMessage) {
    const now = nowFn();
    pruneDedupe(now);

    const dedupeKey = requestId ? `${actionKey}::req::${requestId}` : "";
    if (dedupeKey) {
      const hit = dedupeCache.get(dedupeKey);
      if (hit && now < hit.expiresAt) {
        return { blocked: true, result: hit.result, dedupeKey };
      }
    }

    if (inFlight.has(actionKey)) {
      return { blocked: true, result: { toast: clampToast(inFlightMessage) }, dedupeKey };
    }

    const until = cooldownUntil.get(actionKey) || 0;
    if (cooldownMs > 0 && now < until) {
      return { blocked: true, result: { toast: clampToast(cooldownMessage) }, dedupeKey };
    }

    return { blocked: false, dedupeKey };
  }

  function recordSuccess(actionKey, dedupeKey, cooldownMs, result) {
    const finishedAt = nowFn();
    if (cooldownMs > 0 && result?.ok !== false) {
      cooldownUntil.set(actionKey, finishedAt + cooldownMs);
    }
    if (dedupeKey && result && typeof result === "object") {
      dedupeCache.set(dedupeKey, {
        result,
        expiresAt: finishedAt + DEFAULT_REQUEST_DEDUPE_TTL_MS,
      });
    }
  }

  function runGuardedSync({
    actionKey,
    requestId = "",
    cooldownMs = 0,
    inFlightMessage = "操作正在执行中，请勿重复点击",
    cooldownMessage = "操作过于频繁，请稍候再试",
    fn,
  }) {
    const prep = prepareGuard(actionKey, requestId, cooldownMs, inFlightMessage, cooldownMessage);
    if (prep.blocked) return prep.result;

    inFlight.add(actionKey);
    try {
      const result = fn();
      recordSuccess(actionKey, prep.dedupeKey, cooldownMs, result);
      return result;
    } finally {
      inFlight.delete(actionKey);
    }
  }

  async function runGuarded({
    actionKey,
    requestId = "",
    cooldownMs = 0,
    inFlightMessage = "操作正在执行中，请勿重复点击",
    cooldownMessage = "操作过于频繁，请稍候再试",
    fn,
  }) {
    const prep = prepareGuard(actionKey, requestId, cooldownMs, inFlightMessage, cooldownMessage);
    if (prep.blocked) return prep.result;

    inFlight.add(actionKey);
    try {
      const result = await fn();
      recordSuccess(actionKey, prep.dedupeKey, cooldownMs, result);
      return result;
    } finally {
      inFlight.delete(actionKey);
    }
  }

  return { runGuarded, runGuardedSync };
}

function withTimeout(promise, ms, message) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function buildFallbackView(title, message) {
  return {
    type: "stack",
    title: truncateText(title || "Error", MAX_TITLE_LEN),
    children: [{ type: "callout", text: truncateText(message, 160), tone: "bad" }],
  };
}

export function registerGoEffortDshGoNative(
  ctx,
  { runtimeState, hostOps, readQuotaSummary, resolveActiveFamily, formatCacheWarmth, writeLog, nowFn = () => Date.now() } = {},
) {
  const changeListeners = new Set();
  const cleanupHandles = [];
  let disposed = false;

  const notifyChange = () => {
    if (disposed) return;
    for (const fn of [...changeListeners]) {
      try {
        fn();
      } catch (err) {
        changeListeners.delete(fn);
        writeLog?.("dshGo native listener removed after error", String(err?.message || err));
      }
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    changeListeners.clear();
    while (cleanupHandles.length > 0) {
      const off = cleanupHandles.pop();
      try {
        if (typeof off === "function") off();
      } catch {}
    }
  };

  if (!ctx || typeof ctx.inject !== "function") {
    return { notifyChange, dispose };
  }

  const safeReadSummary = () => {
    if (typeof readQuotaSummary !== "function") return null;
    try {
      const res = readQuotaSummary();
      return res && typeof res === "object" ? res : null;
    } catch {
      return null;
    }
  };

  const safeWarmthText = () => {
    if (typeof formatCacheWarmth !== "function") return "";
    try {
      return String(formatCacheWarmth() || "");
    } catch {
      return "";
    }
  };

  const safeResolveFamily = (scope) => {
    if (typeof resolveActiveFamily !== "function") return "";
    try {
      return String(resolveActiveFamily(scope?.sessionId || "") || "").trim().toLowerCase();
    } catch {
      return "";
    }
  };

  const guard = createActionGuard(nowFn);

  const safeView = (builder, fallbackTitle) => (_scope, rawCaps) => {
    const caps = normalizeCaps(rawCaps);
    try {
      return builder(caps.locale);
    } catch (err) {
      writeLog?.("dshGo native view error", String(err?.message || err));
      return buildFallbackView(fallbackTitle, t(caps.locale, "面板渲染异常，请稍后重试", "Panel render error"));
    }
  };

  const safeSubscribe = (buildDataFn) => (rawScope, emit, rawCaps) => {
    if (disposed || typeof emit !== "function") return () => {};
    const scope = normalizeScope(rawScope);
    const caps = normalizeCaps(rawCaps);
    let active = true;
    let lastHash = "";

    const push = () => {
      if (!active || disposed) return;
      try {
        const nextData = buildDataFn(caps.locale, scope);
        const hash = JSON.stringify(nextData);
        if (hash === lastHash) return;
        lastHash = hash;
        emit(nextData);
      } catch (err) {
        writeLog?.("dshGo native emit error", String(err?.message || err));
      }
    };

    push();
    changeListeners.add(push);
    hostOps?.markDshGoSession?.(true, "dsh-go-subscribe");
    return () => {
      active = false;
      changeListeners.delete(push);
      hostOps?.markDshGoSession?.(false, "dsh-go-unsubscribe");
    };
  };

  const safeSyncAction = (handler) => (rawScope, rawEvent) => {
    const scope = normalizeScope(rawScope);
    const event = normalizeEvent(rawEvent);
    hostOps?.recordDshGoActivity?.(`action:${event.action || "sync"}`);
    try {
      return handler(scope, event);
    } catch (err) {
      writeLog?.("dshGo native action error", {
        action: event.action,
        error: String(err?.message || err),
      });
      return {
        toast: clampToast(
          t(
            event.locale,
            `操作失败：${err instanceof Error ? err.message : String(err)}`,
            `Action failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        ),
      };
    }
  };

  const safeAsyncAction = (handler) => async (rawScope, rawEvent) => {
    const scope = normalizeScope(rawScope);
    const event = normalizeEvent(rawEvent);
    hostOps?.recordDshGoActivity?.(`action:${event.action || "async"}`);
    try {
      return await handler(scope, event);
    } catch (err) {
      writeLog?.("dshGo native action error", {
        action: event.action,
        error: String(err?.message || err),
      });
      return {
        toast: clampToast(
          t(
            event.locale,
            `操作失败：${err instanceof Error ? err.message : String(err)}`,
            `Action failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        ),
      };
    }
  };

  let mountedService = null;

  const unmountService = () => {
    while (cleanupHandles.length > 0) {
      const off = cleanupHandles.pop();
      try { if (typeof off === "function") off(); } catch {}
    }
    mountedService = null;
  };

  ctx.inject(["dshGo"], (sub) => {
    if (disposed) return;
    const dshGo = sub?.get?.("dshGo") ?? sub?.dshGo;
    if (!dshGo || typeof dshGo.panel !== "function") return;
    if (mountedService === dshGo) return;
    if (mountedService) unmountService();
    mountedService = dshGo;

    const track = (handle) => {
      if (typeof handle === "function") cleanupHandles.push(handle);
    };

    if (typeof dshGo.strip === "function") {
      track(
        dshGo.strip(
          "quota-strip",
          safeSubscribe((locale, scope) =>
            buildStripData(
              { runtimeState, summary: safeReadSummary(), activeFamilyKey: safeResolveFamily(scope) },
              locale,
            ),
          ),
        ),
      );
    }

    if (typeof dshGo.on === "function") {
      track(
        dshGo.on(
          "cycle-effort",
          safeSyncAction((_scope, event) =>
            guard.runGuardedSync({
              actionKey: "cycle-effort",
              requestId: event.requestId,
              cooldownMs: 250,
              cooldownMessage: t(event.locale, "切换过于频繁，请稍候", "Switching too fast"),
              fn: () => {
                if (!runtimeState || typeof runtimeState !== "object") {
                  return { toast: clampToast(t(event.locale, "运行时状态未就绪", "Runtime unavailable")) };
                }
                const cur = String(runtimeState.effortOverride || "auto").toLowerCase();
                const idx = EFFORT_CYCLE.indexOf(cur);
                const next = idx >= 0 ? EFFORT_CYCLE[(idx + 1) % EFFORT_CYCLE.length] : EFFORT_CYCLE[0];
                runtimeState.effortOverride = next;
                writeLog?.("dshGo native cycle-effort", { from: cur, to: next });
                notifyChange();
                return {
                  toast: clampToast(
                    t(
                      event.locale,
                      `思考档已切为：${effortDisplayName(next, event.locale)}(${next})`,
                      `Effort: ${effortDisplayName(next, event.locale)} (${next})`,
                    ),
                  ),
                };
              },
            }),
          ),
        ),
      );
    }

    track(
      dshGo.panel("quota-panel", {
        view: safeView((locale) => buildQuotaPanelView(locale), "Quota"),
        data: safeSubscribe((locale, scope) =>
          buildQuotaPanelData(
            {
              runtimeState,
              summary: safeReadSummary(),
              cacheWarmthText: safeWarmthText(),
              activeFamilyKey: safeResolveFamily(scope),
            },
            locale,
          ),
        ),
        actions: {
          "select-effort": safeSyncAction((scope, event) => {
            const rawVal = event.value && typeof event.value === "object" ? event.value.value : event.value;
            const picked = typeof rawVal === "string" || typeof rawVal === "number" ? String(rawVal).trim().toLowerCase() : "";
            if (!VALID_EFFORTS.has(picked)) {
              return { toast: clampToast(t(event.locale, "不支持的思考档位", "Unsupported effort value")) };
            }
            return guard.runGuardedSync({
              actionKey: `select-effort:${picked}`,
              requestId: event.requestId,
              cooldownMs: 250,
              cooldownMessage: t(event.locale, "已切到该档位，请勿连点", "Already switched"),
              fn: () => {
                if (!runtimeState || typeof runtimeState !== "object") {
                  return { toast: clampToast(t(event.locale, "运行时状态未就绪", "Runtime unavailable")) };
                }
                runtimeState.effortOverride = picked;
                writeLog?.("dshGo native select-effort", { effortOverride: picked });
                notifyChange();
                return {
                  patch: buildQuotaPanelData(
                    {
                      runtimeState,
                      summary: safeReadSummary(),
                      cacheWarmthText: safeWarmthText(),
                      activeFamilyKey: safeResolveFamily(scope),
                    },
                    event.locale,
                  ),
                  toast: clampToast(
                    t(
                      event.locale,
                      `已切换为 ${effortDisplayName(picked, event.locale)} (${picked})`,
                      `Switched to ${effortDisplayName(picked, event.locale)} (${picked})`,
                    ),
                  ),
                };
              },
            });
          }),
          refresh: safeSyncAction((scope, event) =>
            guard.runGuardedSync({
              actionKey: "quota-refresh",
              requestId: event.requestId,
              cooldownMs: 400,
              cooldownMessage: t(event.locale, "额度刚刚刷新过，请稍候", "Refreshed just now"),
              fn: () => {
                notifyChange();
                return {
                  patch: buildQuotaPanelData(
                    {
                      runtimeState,
                      summary: safeReadSummary(),
                      cacheWarmthText: safeWarmthText(),
                      activeFamilyKey: safeResolveFamily(scope),
                    },
                    event.locale,
                  ),
                  toast: clampToast(t(event.locale, "额度与档位状态已刷新", "Quota refreshed")),
                };
              },
            }),
          ),
          "full-status": safeSyncAction((_scope, event) =>
            guard.runGuardedSync({
              actionKey: "quota-full-status",
              requestId: event.requestId,
              cooldownMs: 1_000,
              cooldownMessage: t(event.locale, "完整状态指令已发送", "Command already sent"),
              fn: () => ({ command: "go-status" }),
            }),
          ),
        },
      }),
    );

    track(
      dshGo.panel("host-ops-panel", {
        view: safeView((locale) => buildHostOpsPanelView(locale), "Host Ops"),
        data: (_scope, emit, rawCaps) => {
          if (disposed || typeof emit !== "function") return () => {};
          const caps = normalizeCaps(rawCaps);
          hostOps?.markDshGoSession?.(true, "host-ops-panel");
          try {
            emit(buildInitialHostOpsData(caps.locale, hostOps?.getDisplaySleepStatus?.(), hostOps?.getAutoResumeStatus?.()));
          } catch (err) {
            writeLog?.("dshGo native host-ops emit error", String(err?.message || err));
          }
          return () => {
            hostOps?.markDshGoSession?.(false, "host-ops-panel");
          };
        },
        actions: {
          "host-refresh": safeAsyncAction((scope, event) =>
            guard.runGuarded({
              actionKey: "host-refresh",
              requestId: event.requestId,
              cooldownMs: 800,
              inFlightMessage: t(event.locale, "正在检查宿主机状态，请稍候", "Checking host status"),
              cooldownMessage: t(event.locale, "状态刚刚刷新过，请稍候", "Status refreshed just now"),
              fn: async () => {
                if (!hostOps || typeof hostOps.getStatus !== "function") {
                  return { toast: clampToast(t(event.locale, "宿主机运维控制器未就绪", "Host ops unavailable")) };
                }
                const st = await withTimeout(
                  hostOps.getStatus({ checkUpdate: true, excludeSessionId: scope.sessionId || null }),
                  HOST_STATUS_TIMEOUT_MS,
                  t(event.locale, "宿主机状态检查超时", "Host status check timeout"),
                );
                return {
                  patch: buildLiveHostOpsData(st, event.locale),
                  toast: clampToast(t(event.locale, "宿主机状态已刷新", "Host status refreshed")),
                };
              },
            }),
          ),
          "host-reload": safeSyncAction((_scope, event) =>
            guard.runGuardedSync({
              actionKey: "host-reload",
              requestId: event.requestId,
              cooldownMs: 2_000,
              cooldownMessage: t(event.locale, "已发刷新信号，请勿重复连点", "Reload sent, wait a moment"),
              fn: () => {
                if (!hostOps || typeof hostOps.triggerUiReload !== "function") {
                  return { toast: clampToast(t(event.locale, "宿主机运维控制器未就绪", "Host ops unavailable")) };
                }
                const res = hostOps.triggerUiReload("dsh-go-native");
                writeLog?.("dshGo native host-reload", { ok: res?.ok, notified: res?.notifiedClients });
                return {
                  toast: clampToast(res?.message || t(event.locale, "已发送界面刷新信号", "UI reload sent")),
                };
              },
            }),
          ),
          "host-restart-wait": safeSyncAction((scope, event) =>
            guard.runGuardedSync({
              actionKey: "host-restart-wait",
              requestId: event.requestId,
              cooldownMs: 3_000,
              inFlightMessage: t(event.locale, "正在预约重启，请勿重复点击", "Queueing restart"),
              cooldownMessage: t(event.locale, "已触发过重启预约，请稍候", "Restart request cooling down"),
              fn: () => {
                if (!hostOps || typeof hostOps.triggerRestart !== "function") {
                  return { toast: clampToast(t(event.locale, "宿主机运维控制器未就绪", "Host ops unavailable")) };
                }
                const res = hostOps.triggerRestart({
                  waitForIdle: true,
                  force: false,
                  excludeSessionId: scope.sessionId || null,
                });
                writeLog?.("dshGo native host-restart-wait", {
                  ok: res?.ok,
                  queued: res?.queued,
                  scheduled: res?.scheduled,
                });
                if (!res || res.ok === false) {
                  return {
                    toast: clampToast(res?.message || t(event.locale, "预约重启失败", "Failed to queue restart")),
                  };
                }
                const patch = res.queued
                  ? buildLiveHostOpsData(
                      {
                        activeSessions: res.activeSessions,
                        pendingRestart: res.pendingRestart || { active: true, remainingActiveCount: res.activeSessions?.count || 0, waitedSec: 0 },
                      },
                      event.locale,
                    )
                  : res.scheduled
                    ? buildLiveHostOpsData({ restarting: true, activeSessions: { count: 0 } }, event.locale)
                    : undefined;
                return {
                  ...(patch ? { patch } : {}),
                  toast: clampToast(res.message || t(event.locale, "已预约任务结束后重启", "Queued idle restart")),
                };
              },
            }),
          ),
          "host-sleep-display": safeAsyncAction((_scope, event) =>
            guard.runGuarded({
              actionKey: "host-sleep-display",
              requestId: event.requestId,
              cooldownMs: 2_000,
              inFlightMessage: t(event.locale, "正在息屏，请稍候", "Sleeping display"),
              cooldownMessage: t(event.locale, "已执行息屏，请勿重复连点", "Display sleep sent"),
              fn: async () => {
                if (!hostOps || typeof hostOps.triggerDisplaySleep !== "function") {
                  return { toast: clampToast(t(event.locale, "宿主机息屏控制器未就绪", "Display sleep unavailable")) };
                }
                const res = await hostOps.triggerDisplaySleep({ reason: "dsh-go-manual", manual: true, mode: "sleep" });
                writeLog?.("dshGo native host-sleep-display", { ok: res?.ok, mode: res?.mode });
                return {
                  patch: {
                    displaySleepStatus: truncateText(formatDisplaySleepSummary(res?.displaySleep, event.locale), 64),
                    calloutTone: res?.ok ? "good" : "warn",
                    calloutText: truncateText(
                      res?.message || t(event.locale, "已将电脑屏幕息屏（后台任务与网络继续运行）", "Display asleep"),
                      200,
                    ),
                  },
                  toast: clampToast(res?.message || t(event.locale, "电脑屏幕已息屏", "Display asleep")),
                };
              },
            }),
          ),
          "host-wake-display": safeAsyncAction((_scope, event) =>
            guard.runGuarded({
              actionKey: "host-wake-display",
              requestId: event.requestId,
              cooldownMs: 1_500,
              inFlightMessage: t(event.locale, "正在唤醒屏幕，请稍候", "Waking display"),
              cooldownMessage: t(event.locale, "已发送亮屏信号，请稍候", "Wake signal sent"),
              fn: async () => {
                if (!hostOps || typeof hostOps.triggerDisplayWake !== "function") {
                  return { toast: clampToast(t(event.locale, "宿主机亮屏控制器未就绪", "Display wake unavailable")) };
                }
                const res = await hostOps.triggerDisplayWake({ reason: "dsh-go-manual", manual: true });
                writeLog?.("dshGo native host-wake-display", { ok: res?.ok });
                return {
                  patch: {
                    displaySleepStatus: truncateText(formatDisplaySleepSummary(res?.displaySleep, event.locale), 64),
                    calloutTone: res?.ok ? "good" : "warn",
                    calloutText: truncateText(
                      res?.message || t(event.locale, "已唤醒电脑屏幕亮屏", "Display awake"),
                      200,
                    ),
                  },
                  toast: clampToast(res?.message || t(event.locale, "电脑屏幕已亮屏", "Display awake")),
                };
              },
            }),
          ),
          "host-lock-screen": safeAsyncAction((_scope, event) =>
            guard.runGuarded({
              actionKey: "host-lock-screen",
              requestId: event.requestId,
              cooldownMs: 2_000,
              inFlightMessage: t(event.locale, "正在安全锁屏，请稍候", "Locking screen"),
              cooldownMessage: t(event.locale, "已执行锁屏，请勿重复连点", "Screen lock sent"),
              fn: async () => {
                if (!hostOps || typeof hostOps.triggerDisplaySleep !== "function") {
                  return { toast: clampToast(t(event.locale, "宿主机锁屏控制器未就绪", "Screen lock unavailable")) };
                }
                const res = await hostOps.triggerDisplaySleep({ reason: "dsh-go-manual-lock", manual: true, mode: "lock" });
                writeLog?.("dshGo native host-lock-screen", { ok: res?.ok, mode: res?.mode });
                return {
                  patch: {
                    displaySleepStatus: truncateText(formatDisplaySleepSummary(res?.displaySleep, event.locale), 64),
                    calloutTone: res?.ok ? "good" : "warn",
                    calloutText: truncateText(
                      res?.message || t(event.locale, "已锁屏（不断显示器信号，后台继续运行）", "Screen locked"),
                      200,
                    ),
                  },
                  toast: clampToast(res?.message || t(event.locale, "电脑屏幕已锁屏", "Screen locked")),
                };
              },
            }),
          ),
          "host-toggle-auto-sleep": safeSyncAction((_scope, event) =>
            guard.runGuardedSync({
              actionKey: "host-toggle-auto-sleep",
              requestId: event.requestId,
              cooldownMs: 800,
              cooldownMessage: t(event.locale, "刚刚切换过自动息屏，请稍候", "Toggled just now"),
              fn: () => {
                if (!hostOps || typeof hostOps.setAutoDisplaySleep !== "function") {
                  return { toast: clampToast(t(event.locale, "宿主机息屏控制器未就绪", "Display sleep unavailable")) };
                }
                const cur = hostOps.getDisplaySleepStatus?.();
                const nextEnabled = !(cur?.enabled !== false);
                const res = hostOps.setAutoDisplaySleep(nextEnabled);
                writeLog?.("dshGo native host-toggle-auto-sleep", { enabled: nextEnabled });
                return {
                  patch: {
                    displaySleepStatus: truncateText(formatDisplaySleepSummary(res?.displaySleep, event.locale), 64),
                    calloutTone: "info",
                    calloutText: truncateText(res?.message || "", 200),
                  },
                  toast: clampToast(
                    nextEnabled
                      ? t(event.locale, "已开启双屏自动锁屏(3分钟·不断信号)", "Auto screen lock ON")
                      : t(event.locale, "已关闭双屏自动锁屏", "Auto screen lock OFF"),
                  ),
                };
              },
            }),
          ),
          "host-toggle-auto-resume": safeSyncAction((_scope, event) =>
            guard.runGuardedSync({
              actionKey: "host-toggle-auto-resume",
              requestId: event.requestId,
              cooldownMs: 800,
              cooldownMessage: t(event.locale, "刚刚切换过重启续跑，请稍候", "Toggled just now"),
              fn: () => {
                if (!hostOps || typeof hostOps.setAutoResumeEnabled !== "function") {
                  return { toast: clampToast(t(event.locale, "重启续跑控制器未就绪", "Auto-resume unavailable")) };
                }
                const cur = hostOps.getAutoResumeStatus?.();
                const nextEnabled = !(cur?.enabled !== false);
                const res = hostOps.setAutoResumeEnabled(nextEnabled);
                writeLog?.("dshGo native host-toggle-auto-resume", { enabled: nextEnabled });
                return {
                  patch: {
                    autoResumeStatus: truncateText(formatAutoResumeSummary(res?.autoResume, event.locale), 64),
                    calloutTone: "info",
                    calloutText: truncateText(res?.message || "", 200),
                  },
                  toast: clampToast(
                    nextEnabled
                      ? t(event.locale, "已开启重启自动续跑", "Auto-resume ON")
                      : t(event.locale, "已关闭重启自动续跑", "Auto-resume OFF"),
                  ),
                };
              },
            }),
          ),
          "host-restart-now": safeSyncAction((scope, event) =>
            guard.runGuardedSync({
              actionKey: "host-restart-now",
              requestId: event.requestId,
              cooldownMs: 5_000,
              inFlightMessage: t(event.locale, "正在触发重启，请稍候", "Triggering restart"),
              cooldownMessage: t(event.locale, "重启已在执行中，请稍候重连", "Restart already triggered"),
              fn: () => {
                if (!hostOps || typeof hostOps.triggerRestart !== "function") {
                  return { toast: clampToast(t(event.locale, "宿主机运维控制器未就绪", "Host ops unavailable")) };
                }
                const res = hostOps.triggerRestart({
                  force: true,
                  waitForIdle: false,
                  autoResume: true,
                  excludeSessionId: scope.sessionId || null,
                });
                writeLog?.("dshGo native host-restart-now", {
                  ok: res?.ok,
                  scheduled: res?.scheduled,
                  savedResumeCount: res?.savedResumeCount,
                });
                if (!res || res.ok === false) {
                  return {
                    toast: clampToast(res?.message || t(event.locale, "触发重启失败", "Failed to restart")),
                  };
                }
                return {
                  patch: buildLiveHostOpsData({ restarting: true, activeSessions: { count: 0 }, displaySleep: hostOps.getDisplaySleepStatus?.() }, event.locale),
                  toast: clampToast(res.message || t(event.locale, "已安排电脑端立刻重启", "Host restart scheduled")),
                };
              },
            }),
          ),
          "host-cancel": safeSyncAction((_scope, event) =>
            guard.runGuardedSync({
              actionKey: "host-cancel",
              requestId: event.requestId,
              cooldownMs: 1_500,
              inFlightMessage: t(event.locale, "正在取消排队，请稍候", "Cancelling restart"),
              cooldownMessage: t(event.locale, "已处理取消请求，请稍候", "Cancel already handled"),
              fn: () => {
                if (!hostOps || typeof hostOps.cancelPendingRestart !== "function") {
                  return { toast: clampToast(t(event.locale, "宿主机运维控制器未就绪", "Host ops unavailable")) };
                }
                const res = hostOps.cancelPendingRestart();
                writeLog?.("dshGo native host-cancel", { ok: res?.ok });
                return {
                  patch: {
                    restartStatus: t(event.locale, "无排队重启", "No pending restart"),
                    calloutTone: "info",
                    calloutText: truncateText(
                      res?.message || t(event.locale, "已取消排队重启", "Restart cancelled"),
                      200,
                    ),
                  },
                  toast: clampToast(res?.message || t(event.locale, "已取消排队重启", "Restart cancelled")),
                };
              },
            }),
          ),
        },
      }),
    );
  });

  if (typeof ctx.effect === "function") {
    ctx.effect(() => dispose);
  }

  return { notifyChange, dispose };
}

export {
  buildStripData,
  buildQuotaPanelData,
  buildQuotaPanelView,
  buildLiveHostOpsData,
  buildHostOpsPanelView,
};
