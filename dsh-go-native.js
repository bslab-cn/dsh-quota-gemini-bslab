// DSH Go native plugin integration (protocol v1) for dsh-go-effort.
// Mounts only when dsh-go-bridge exposes `ctx.dshGo`; pure desktop hosts ignore it.

import os from "node:os";

const EFFORT_CYCLE = ["smart", "auto", "low", "medium", "high", "xhigh"];

function isEnLocale(locale) {
  return typeof locale === "string" && locale.toLowerCase().startsWith("en");
}

function t(locale, zh, en) {
  return isEnLocale(locale) ? en : zh;
}

function truncateText(raw, maxLen) {
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const chars = [...clean];
  return chars.length > maxLen ? `${chars.slice(0, Math.max(1, maxLen - 1)).join("")}…` : clean;
}

function effortDisplayName(effort, locale) {
  const key = String(effort || "auto").toLowerCase();
  const mapZh = {
    smart: "智能档",
    auto: "跟随模型",
    low: "低档",
    medium: "中档",
    high: "高档",
    xhigh: "极高",
    max: "满血",
  };
  const mapEn = {
    smart: "Smart",
    auto: "Auto",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "XHigh",
    max: "Max",
  };
  return (isEnLocale(locale) ? mapEn[key] : mapZh[key]) || key;
}

function pctTone(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return "info";
  if (pct <= 10) return "bad";
  if (pct <= 30) return "warn";
  return "good";
}

function buildStripData({ runtimeState, summary }, locale) {
  const effortLabel = effortDisplayName(runtimeState?.effortOverride || "auto", locale);
  const primary = summary?.primary;
  if (!primary) {
    return {
      text: truncateText(t(locale, `思考 ${effortLabel} · 点看额度`, `Effort ${effortLabel} · Quota`), 24),
      icon: "chart",
      tone: "info",
    };
  }
  const parts = [effortLabel];
  if (typeof primary.fiveHour === "number") parts.push(`5h ${primary.fiveHour}%`);
  if (typeof primary.weekly === "number") parts.push(`${t(locale, "周", "Wk")} ${primary.weekly}%`);
  const minVal = Math.min(
    typeof primary.fiveHour === "number" ? primary.fiveHour : 100,
    typeof primary.weekly === "number" ? primary.weekly : 100,
  );
  return {
    text: truncateText(parts.join(" · "), 24),
    icon: "chart",
    tone: pctTone(minVal),
  };
}

function buildQuotaPanelData({ runtimeState, summary, cacheWarmthText }, locale) {
  const currentEffort = String(runtimeState?.effortOverride || "auto").toLowerCase();
  const primary = summary?.primary || null;
  const fiveHour = typeof primary?.fiveHour === "number" ? primary.fiveHour : 0;
  const weekly = typeof primary?.weekly === "number" ? primary.weekly : 0;
  const hasFiveHour = typeof primary?.fiveHour === "number";
  const hasWeekly = typeof primary?.weekly === "number";

  const families = Array.isArray(summary?.families) ? summary.families : [];
  const familyItems = families.slice(0, 12).map((f) => {
    const h5 = f.fiveHour === null || f.fiveHour === undefined ? "—" : `5h ${f.fiveHour}%`;
    const wk = f.weekly === null || f.weekly === undefined ? "—" : `${t(locale, "周", "Wk")} ${f.weekly}%`;
    const resetParts = [
      f.fiveHourReset ? `5h: ${f.fiveHourReset}` : "",
      f.weeklyReset ? `${t(locale, "周", "Wk")}: ${f.weeklyReset}` : "",
      f.note || "",
    ].filter(Boolean);
    const minVal = Math.min(
      typeof f.fiveHour === "number" ? f.fiveHour : 100,
      typeof f.weekly === "number" ? f.weekly : 100,
    );
    return {
      title: truncateText(f.label || f.key || "Pool", 48),
      subtitle: truncateText(resetParts.join(" · ") || t(locale, "在线配额池", "Live quota pool"), 72),
      trailing: `${h5} / ${wk}`,
      icon: "chart",
      tone: f.rateLimited ? "bad" : pctTone(minVal),
    };
  });

  const lastRoute = runtimeState?.lastRouteDecision;
  const routeText = lastRoute
    ? t(
        locale,
        `最近智能路由：${effortDisplayName(lastRoute.effort, locale)}（${lastRoute.reason || lastRoute.tier || "smart"}）`,
        `Last smart route: ${effortDisplayName(lastRoute.effort, locale)} (${lastRoute.reason || lastRoute.tier || "smart"})`,
      )
    : cacheWarmthText || t(locale, "点下方选项即可即时切换思考强度档位。", "Pick an effort level below to apply immediately.");

  return {
    effortValue: currentEffort,
    effortLabel: effortDisplayName(currentEffort, locale),
    fiveHourDisplay: hasFiveHour ? `${fiveHour}%` : "—",
    fiveHourValue: fiveHour,
    fiveHourCaption: hasFiveHour
      ? `${fiveHour}%${primary?.fiveHourReset ? ` · ${primary.fiveHourReset}` : ""}`
      : t(locale, "暂无 5 小时池数据", "No 5h pool data"),
    fiveHourTone: hasFiveHour ? pctTone(fiveHour) : "info",
    weeklyDisplay: hasWeekly ? `${weekly}%` : "—",
    weeklyValue: weekly,
    weeklyCaption: hasWeekly
      ? `${weekly}%${primary?.weeklyReset ? ` · ${primary.weeklyReset}` : ""}`
      : t(locale, "暂无周池数据", "No weekly pool data"),
    weeklyTone: hasWeekly ? pctTone(weekly) : "info",
    routeText: truncateText(routeText, 180),
    families: familyItems,
  };
}

function buildQuotaPanelView(locale) {
  return {
    type: "stack",
    title: t(locale, "额度与档位", "Quota & Effort"),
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
            label: t(locale, "5小时余量", "5h Left"),
            value: { $: "data.fiveHourDisplay" },
            tone: { $: "data.fiveHourTone" },
          },
          {
            type: "metric",
            label: t(locale, "周余量", "Weekly"),
            value: { $: "data.weeklyDisplay" },
            tone: { $: "data.weeklyTone" },
          },
        ],
      },
      {
        type: "progress",
        label: t(locale, "5 小时主力池", "5-Hour Primary Pool"),
        value: { $: "data.fiveHourValue" },
        max: 100,
        caption: { $: "data.fiveHourCaption" },
        tone: { $: "data.fiveHourTone" },
      },
      {
        type: "progress",
        label: t(locale, "周主力池", "Weekly Primary Pool"),
        value: { $: "data.weeklyValue" },
        max: 100,
        caption: { $: "data.weeklyCaption" },
        tone: { $: "data.weeklyTone" },
      },
      {
        type: "callout",
        text: { $: "data.routeText" },
        tone: "info",
      },
      {
        type: "options",
        id: "select-effort",
        selected: { $: "data.effortValue" },
        options: [
          {
            value: "smart",
            label: t(locale, "智能调优 (smart)", "Smart (smart)"),
            description: t(locale, "结合任务难度与额度自动升降档", "Adaptive effort based on task & quota"),
          },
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

function buildInitialHostOpsData(locale) {
  return {
    calloutText: t(
      locale,
      "点「刷新状态」检查电脑端版本更新与运行中任务，也可零打断刷新界面或预约空闲重启。",
      "Tap Refresh Status to inspect host updates and active tasks, reload UI, or queue a safe restart.",
    ),
    calloutTone: "info",
    hostName: os.hostname(),
    currentVersion: "—",
    activeTasks: "—",
    restartStatus: t(locale, "无排队重启", "No pending restart"),
  };
}

function buildLiveHostOpsData(status, locale) {
  const activeCount = Number(status?.activeSessions?.count || 0);
  const pendingRestart = status?.pendingRestart;
  const restartStatus = pendingRestart?.scheduled
    ? t(locale, `已预约等待空闲重启（${activeCount} 任务）`, `Queued restart (${activeCount} active)`)
    : status?.restarting
      ? t(locale, "正在重启中…", "Restarting…")
      : t(locale, "无排队重启", "No pending restart");

  const versionStr = status?.currentVersion
    ? status?.hasUpdate && status?.latestVersion
      ? `${status.currentVersion} → ${status.latestVersion}`
      : status.currentVersion
    : t(locale, "未检测到桌面端", "Not detected");

  const calloutText = status?.hasUpdate
    ? t(
        locale,
        `检测到桌面端新版本 ${status.latestVersion}（当前 ${status.currentVersion}），当前运行中任务 ${activeCount} 个。`,
        `Update available: ${status.latestVersion} (current ${status.currentVersion}), ${activeCount} active task(s).`,
      )
    : t(
        locale,
        `宿主机运行正常 · 已连前端窗口 ${Number(status?.connectedUiClients || 0)} 个 · 运行中任务 ${activeCount} 个。`,
        `Host healthy · ${Number(status?.connectedUiClients || 0)} UI window(s) · ${activeCount} active task(s).`,
      );

  return {
    calloutText,
    calloutTone: status?.hasUpdate ? "warn" : "good",
    hostName: status?.hostName || os.hostname(),
    currentVersion: versionStr,
    activeTasks: String(activeCount),
    restartStatus,
  };
}

function buildHostOpsPanelView(locale) {
  return {
    type: "stack",
    title: t(locale, "宿主机运维", "Host Ops"),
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
          { label: t(locale, "重启状态", "Restart"), value: { $: "data.restartStatus" } },
        ],
      },
      {
        type: "actions",
        items: [
          { label: t(locale, "刷新状态", "Refresh Status"), icon: "refresh", style: "primary", action: "host-refresh" },
          { label: t(locale, "零打断刷界面", "Reload UI"), icon: "bolt", style: "plain", action: "host-reload" },
          { label: t(locale, "任务完后重启", "Restart on Idle"), icon: "clock", style: "plain", action: "host-restart-wait" },
          { label: t(locale, "取消排队重启", "Cancel Restart"), icon: "pin", style: "plain", action: "host-cancel" },
        ],
      },
    ],
  };
}

export function registerGoEffortDshGoNative(
  ctx,
  { runtimeState, hostOps, readQuotaSummary, formatCacheWarmth, writeLog } = {},
) {
  const changeListeners = new Set();
  const notifyChange = () => {
    for (const fn of [...changeListeners]) {
      try {
        fn();
      } catch {}
    }
  };

  if (!ctx || typeof ctx.inject !== "function") {
    return { notifyChange };
  }

  const safeReadSummary = () => {
    if (typeof readQuotaSummary !== "function") return null;
    try {
      return readQuotaSummary();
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

  ctx.inject(["dshGo"], (sub) => {
    const dshGo = sub?.get?.("dshGo") ?? sub?.dshGo;
    if (!dshGo || typeof dshGo.panel !== "function") return;

    if (typeof dshGo.strip === "function") {
      dshGo.strip("quota-strip", (_scope, emit, caps) => {
        const push = () => emit(buildStripData({ runtimeState, summary: safeReadSummary() }, caps?.locale));
        push();
        changeListeners.add(push);
        return () => changeListeners.delete(push);
      });
    }

    if (typeof dshGo.on === "function") {
      dshGo.on("cycle-effort", (_scope, event) => {
        const cur = String(runtimeState?.effortOverride || "auto").toLowerCase();
        const idx = EFFORT_CYCLE.indexOf(cur);
        const next = EFFORT_CYCLE[(idx + 1) % EFFORT_CYCLE.length];
        if (runtimeState) runtimeState.effortOverride = next;
        writeLog?.("dshGo native cycle-effort", { from: cur, to: next });
        notifyChange();
        return {
          toast: t(
            event?.locale,
            `思考档位已切换为：${effortDisplayName(next, event?.locale)} (${next})`,
            `Effort switched to ${effortDisplayName(next, event?.locale)} (${next})`,
          ),
        };
      });
    }

    dshGo.panel("quota-panel", {
      view: (_scope, caps) => buildQuotaPanelView(caps?.locale),
      data: (_scope, emit, caps) => {
        const push = () =>
          emit(
            buildQuotaPanelData(
              { runtimeState, summary: safeReadSummary(), cacheWarmthText: safeWarmthText() },
              caps?.locale,
            ),
          );
        push();
        changeListeners.add(push);
        return () => changeListeners.delete(push);
      },
      actions: {
        "select-effort": (_scope, event) => {
          const picked = String(event?.value?.value ?? event?.value ?? "").trim().toLowerCase();
          if (!EFFORT_CYCLE.includes(picked)) {
            return { toast: t(event?.locale, "不支持的思考档位", "Unsupported effort value") };
          }
          if (runtimeState) runtimeState.effortOverride = picked;
          writeLog?.("dshGo native select-effort", { effortOverride: picked });
          notifyChange();
          return {
            patch: buildQuotaPanelData(
              { runtimeState, summary: safeReadSummary(), cacheWarmthText: safeWarmthText() },
              event?.locale,
            ),
            toast: t(
              event?.locale,
              `已切换为 ${effortDisplayName(picked, event?.locale)} (${picked})`,
              `Switched to ${effortDisplayName(picked, event?.locale)} (${picked})`,
            ),
          };
        },
        refresh: (_scope, event) => {
          notifyChange();
          return {
            patch: buildQuotaPanelData(
              { runtimeState, summary: safeReadSummary(), cacheWarmthText: safeWarmthText() },
              event?.locale,
            ),
            toast: t(event?.locale, "额度与档位状态已刷新", "Quota refreshed"),
          };
        },
        "full-status": () => ({ command: "go-status" }),
      },
    });

    dshGo.panel("host-ops-panel", {
      view: (_scope, caps) => buildHostOpsPanelView(caps?.locale),
      data: (_scope, emit, caps) => {
        emit(buildInitialHostOpsData(caps?.locale));
      },
      actions: {
        "host-refresh": async (scope, event) => {
          if (!hostOps || typeof hostOps.getStatus !== "function") {
            return { toast: t(event?.locale, "宿主机运维控制器未就绪", "Host ops unavailable") };
          }
          const st = await hostOps.getStatus({ checkUpdate: true, excludeSessionId: scope?.sessionId || null });
          return {
            patch: buildLiveHostOpsData(st, event?.locale),
            toast: t(event?.locale, "宿主机状态已刷新", "Host status refreshed"),
          };
        },
        "host-reload": (_scope, event) => {
          if (!hostOps || typeof hostOps.triggerUiReload !== "function") {
            return { toast: t(event?.locale, "宿主机运维控制器未就绪", "Host ops unavailable") };
          }
          const res = hostOps.triggerUiReload("dsh-go-native");
          return { toast: truncateText(res?.message || t(event?.locale, "已发送界面刷新信号", "UI reload sent"), 80) };
        },
        "host-restart-wait": (scope, event) => {
          if (!hostOps || typeof hostOps.triggerRestart !== "function") {
            return { toast: t(event?.locale, "宿主机运维控制器未就绪", "Host ops unavailable") };
          }
          const res = hostOps.triggerRestart({
            waitForIdle: true,
            force: false,
            excludeSessionId: scope?.sessionId || null,
          });
          return { toast: truncateText(res?.message || t(event?.locale, "已预约任务结束后重启", "Queued idle restart"), 80) };
        },
        "host-cancel": (_scope, event) => {
          if (!hostOps || typeof hostOps.cancelPendingRestart !== "function") {
            return { toast: t(event?.locale, "宿主机运维控制器未就绪", "Host ops unavailable") };
          }
          const res = hostOps.cancelPendingRestart();
          return { toast: truncateText(res?.message || t(event?.locale, "已取消排队重启", "Restart cancelled"), 80) };
        },
      },
    });
  });

  return { notifyChange };
}
