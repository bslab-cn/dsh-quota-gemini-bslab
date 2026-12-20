import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  runGeminiDesktop,
  checkGeminiDesktopAvailable,
  DESKTOP_INLINE_LIMIT_CHARS
} from "../../gemini-desktop-driver.js";
import {
  DESKTOP_SAFE_PACK_CHARS,
  DEFAULT_MCP_URL,
  DEFAULT_WEB_GEMINI_COOLDOWN_MS,
  DEFAULT_WEB_GEMINI_REFUSAL_COOLDOWN_MS,
  DEFAULT_QUEUE_LOCK_DIR,
  DEFAULT_STALE_LOCK_MS,
  DEFAULT_CORRUPT_LOCK_GRACE_MS,
  DEFAULT_FILE_LOCK_POLL_MS,
  DEFAULT_QUEUE_HEARTBEAT_MS,
  FREE_CHAT_ADVISOR_GUARDRAIL,
  FREE_CHAT_RISK_ACTION_RE,
  SHORT_FOLLOWUP_PREFIX_RE,
  EXTERNAL_SEARCH_INTENT_RE,
  IMAGE_EXTS
} from "./constants.js";
import {
  resolveBrowserOsMcpUrl,
  shouldAttachProjectContext,
  normalizeWebGeminiRole,
  getWebGeminiRoleInfo,
  isValidGeminiAppUrl,
  wrapPromptWithRole,
  rewritePromptForRefusalRetry,
  extractReviewVerdict,
  isGenericWebGeminiRefusal,
  sanitizeHistoryForWebGemini,
  extractLatestBodySnippet,
  redactSecrets
} from "./prompt-and-redact.js";
import {
  packProjectMaterials,
  resolveLatestIndexPath,
  readLatestIndex,
  packReviewMaterials,
  archiveWebGeminiResult,
  evaluateOutputQuality
} from "./materials-and-archive.js";
import {
  extractMarkedJsonFromRunResult,
  BrowserOsMcpClient,
  buildSetupAndSendRunCode,
  buildPollAndExtractRunCode,
  buildClickRetryButtonRunCode,
  buildReloadAndCheckRunCode,
  buildClosePageRunCode,
  cleanExtractedGeminiBody,
  parseActualModelLabel,
  doesPickerLineMatchTarget,
  computeSafeStreamDelta,
  computeFinalStreamTail
} from "./browser-mcp.js";

const HELD_PROCESS_LOCKS = new Map();
let exitCleanupRegistered = false;

function ensureExitLockCleanup() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once("exit", () => {
    for (const [lockPath, token] of HELD_PROCESS_LOCKS.entries()) {
      try {
        const raw = fs.readFileSync(lockPath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed?.token === token) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // Ignore cleanup failures during exit
      }
    }
    HELD_PROCESS_LOCKS.clear();
  });
}

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  if (signal?.reason !== undefined && signal?.reason !== null && String(signal.reason).trim()) {
    const err = new Error(String(signal.reason));
    err.name = "AbortError";
    return err;
  }
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

function sleepWithAbort(ms, signal) {
  const delay = Math.max(0, Number(ms) || 0);
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal));
  }
  if (delay === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, delay);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function defaultIsProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function normalizeQueueKey(rawKey) {
  const s = String(rawKey || DEFAULT_MCP_URL).trim().toLowerCase().replace(/\/+$/, "");
  return s || DEFAULT_MCP_URL;
}

function hashQueueKey(key) {
  return crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 12);
}

/**
 * Create a per-account (per BrowserOS MCP endpoint) FIFO serial queue with
 * optional cross-process lockfile coordination and gentle inter-task cooldown.
 */
export function createWebGeminiSerialQueue({
  lockDir = DEFAULT_QUEUE_LOCK_DIR,
  enableFileLock = true,
  cooldownMs = DEFAULT_WEB_GEMINI_COOLDOWN_MS,
  refusalCooldownMs = DEFAULT_WEB_GEMINI_REFUSAL_COOLDOWN_MS,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  corruptLockGraceMs = DEFAULT_CORRUPT_LOCK_GRACE_MS,
  fileLockPollMs = DEFAULT_FILE_LOCK_POLL_MS,
  heartbeatMs = DEFAULT_QUEUE_HEARTBEAT_MS,
  isProcessAlive = defaultIsProcessAlive,
  now = () => Date.now()
} = {}) {
  const buckets = new Map();

  const getBucket = (key) => {
    const k = normalizeQueueKey(key);
    let b = buckets.get(k);
    if (!b) {
      b = {
        key: k,
        active: null,
        waiters: [],
        cooldownUntil: 0,
        lastWasRefusal: false
      };
      buckets.set(k, b);
    }
    return b;
  };

  const getLockPaths = (key) => {
    const slug = hashQueueKey(key);
    return {
      lockPath: path.join(lockDir, `web-gemini-slot-${slug}.lock`),
      cooldownPath: path.join(lockDir, `web-gemini-slot-${slug}.cooldown.json`)
    };
  };

  const readCrossProcessCooldown = (cooldownPath) => {
    if (!enableFileLock || !lockDir) return { until: 0, isRefusal: false };
    try {
      const raw = fs.readFileSync(cooldownPath, "utf8");
      const parsed = JSON.parse(raw);
      const until = Number(parsed?.until) || 0;
      return { until, isRefusal: Boolean(parsed?.isRefusal) };
    } catch {
      return { until: 0, isRefusal: false };
    }
  };

  const writeCrossProcessCooldown = (cooldownPath, until, isRefusal) => {
    if (!enableFileLock || !lockDir || !(until > 0)) return;
    try {
      fs.mkdirSync(lockDir, { recursive: true });
      const tmpPath = `${cooldownPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify({ until, isRefusal: Boolean(isRefusal), pid: process.pid }), "utf8");
      fs.renameSync(tmpPath, cooldownPath);
    } catch {
      // Non-fatal: in-process cooldown remains active
    }
  };

  const tryAcquireFileLock = (lockPath, entry, writeLog) => {
    if (!enableFileLock || !lockDir) return { acquired: true, disabled: true, holder: null };
    try {
      fs.mkdirSync(lockDir, { recursive: true });
    } catch (err) {
      writeLog?.("web-gemini queue lockDir unavailable, falling back to in-process queue", String(err?.message || err));
      return { acquired: true, disabled: true, holder: null };
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(lockPath, "wx", 0o600);
        try {
          const payload = JSON.stringify({
            token: entry.token,
            pid: process.pid,
            label: entry.label,
            key: entry.key,
            createdAt: now()
          });
          fs.writeFileSync(fd, payload, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        ensureExitLockCleanup();
        HELD_PROCESS_LOCKS.set(lockPath, entry.token);
        return { acquired: true, disabled: false, holder: null };
      } catch (err) {
        if (err?.code !== "EEXIST") {
          writeLog?.("web-gemini queue lockfile error, falling back to in-process queue", String(err?.message || err));
          return { acquired: true, disabled: true, holder: null };
        }
        // Inspect existing lock for stale/dead owner
        let holder = null;
        let shouldReclaim = false;
        let reclaimReason = "";
        try {
          const raw = fs.readFileSync(lockPath, "utf8");
          const parsed = JSON.parse(raw);
          holder = parsed;
          const age = now() - (Number(parsed?.createdAt) || 0);
          const ownerPid = Number(parsed?.pid);
          if (ownerPid > 0 && ownerPid !== process.pid && !isProcessAlive(ownerPid)) {
            shouldReclaim = true;
            reclaimReason = `dead-pid:${ownerPid}`;
          } else if (staleLockMs > 0 && age > staleLockMs) {
            shouldReclaim = true;
            reclaimReason = `stale-age:${Math.round(age / 1000)}s`;
          }
        } catch (readErr) {
          if (readErr?.code === "ENOENT") {
            continue;
          }
          try {
            const st = fs.statSync(lockPath);
            if (now() - st.mtimeMs > corruptLockGraceMs) {
              shouldReclaim = true;
              reclaimReason = "corrupt-lock";
            }
          } catch (statErr) {
            if (statErr?.code === "ENOENT") continue;
          }
        }
        if (shouldReclaim) {
          try {
            fs.unlinkSync(lockPath);
            writeLog?.("web-gemini queue reclaimed stale lockfile", { lockPath, reason: reclaimReason });
          } catch (unlinkErr) {
            if (unlinkErr?.code !== "ENOENT") {
              return { acquired: false, disabled: false, holder };
            }
          }
          continue;
        }
        return { acquired: false, disabled: false, holder };
      }
    }
    return { acquired: false, disabled: false, holder: null };
  };

  const releaseFileLock = (lockPath, token) => {
    if (!lockPath || !token) return;
    if (HELD_PROCESS_LOCKS.get(lockPath) === token) {
      HELD_PROCESS_LOCKS.delete(lockPath);
    }
    try {
      const raw = fs.readFileSync(lockPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed?.token === token) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Already removed or unreadable
    }
  };

  const pumpBucket = (bucket) => {
    if (bucket.active) return;
    while (bucket.waiters.length > 0) {
      const next = bucket.waiters.shift();
      if (next.cancelled) continue;
      bucket.active = next.entry;
      next.resolve();
      return;
    }
  };

  async function* acquire({ key = DEFAULT_MCP_URL, label = "网页直通任务", signal, writeLog } = {}) {
    if (signal?.aborted) {
      throw makeAbortError(signal);
    }
    const bucket = getBucket(key);
    const token = `${process.pid}-${now()}-${Math.random().toString(36).slice(2, 10)}`;
    const cleanLabel = String(label || "网页直通任务").trim() || "网页直通任务";
    const entry = { token, key: bucket.key, label: cleanLabel, startedAt: now() };
    const { lockPath, cooldownPath } = getLockPaths(bucket.key);

    let waiter = null;
    let activeClaimed = false;
    let fileLockHeld = false;
    let handedOff = false;
    const waitStartedAt = now();
    let didWait = false;

    const releaseInProcess = () => {
      if (!activeClaimed) return;
      activeClaimed = false;
      if (bucket.active?.token === token) {
        bucket.active = null;
        pumpBucket(bucket);
      }
    };

    const removeWaiter = () => {
      if (!waiter) return;
      waiter.cancelled = true;
      const idx = bucket.waiters.indexOf(waiter);
      if (idx >= 0) bucket.waiters.splice(idx, 1);
      waiter = null;
    };

    try {
      // 1. In-process strict FIFO queue
      if (!bucket.active && bucket.waiters.length === 0) {
        bucket.active = entry;
        activeClaimed = true;
      } else {
        didWait = true;
        let resolveWait;
        const turnPromise = new Promise((resolve) => {
          resolveWait = resolve;
        });
        waiter = {
          entry,
          cancelled: false,
          resolve: () => {
            activeClaimed = true;
            waiter = null;
            resolveWait();
          }
        };
        bucket.waiters.push(waiter);
        const pos = bucket.waiters.length;
        const holderDesc = bucket.active?.label || "前序任务";
        writeLog?.("web-gemini queue waiting (in-process)", {
          key: bucket.key,
          label: cleanLabel,
          position: pos,
          holder: holderDesc
        });
        yield {
          kind: "progress",
          text: `🚦 已有网页直通任务正在运行（${holderDesc}），当前排在第 ${pos} 位自动等待，避免同账号并发触发风控…\n`
        };

        while (!activeClaimed) {
          if (signal?.aborted) {
            throw makeAbortError(signal);
          }
          let abortHandler = null;
          let hbTimer = null;
          const raceOutcome = await new Promise((resolve, reject) => {
            const cleanup = () => {
              if (hbTimer) clearTimeout(hbTimer);
              if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
            };
            turnPromise.then(() => {
              cleanup();
              resolve("acquired");
            });
            if (signal) {
              abortHandler = () => {
                cleanup();
                reject(makeAbortError(signal));
              };
              if (signal.aborted) {
                abortHandler();
                return;
              }
              signal.addEventListener("abort", abortHandler, { once: true });
            }
            if (heartbeatMs > 0) {
              hbTimer = setTimeout(() => {
                cleanup();
                resolve("heartbeat");
              }, heartbeatMs);
            }
          });
          if (raceOutcome === "heartbeat" && !activeClaimed) {
            const curPos = waiter ? Math.max(1, bucket.waiters.indexOf(waiter) + 1) : 1;
            const curHolder = bucket.active?.label || "前序任务";
            const waitedSec = Math.max(1, Math.round((now() - waitStartedAt) / 1000));
            yield {
              kind: "progress",
              text: `⏳ 仍在排队等待网页空闲（已等 ${waitedSec} 秒 · 当前第 ${curPos} 位 · 运行中：${curHolder}）…\n`
            };
          }
        }
      }

      // 2. Cross-process lockfile coordination (DSH + CLI sharing same BrowserOS account)
      let announcedCrossProc = false;
      let lastCrossProcHb = now();
      for (;;) {
        if (signal?.aborted) {
          throw makeAbortError(signal);
        }
        const res = tryAcquireFileLock(lockPath, entry, writeLog);
        if (res.acquired) {
          fileLockHeld = !res.disabled;
          break;
        }
        didWait = true;
        const holderLabel = res.holder?.label
          ? `${res.holder.label}${res.holder?.pid ? ` (PID ${res.holder.pid})` : ""}`
          : (res.holder?.pid ? `PID ${res.holder.pid}` : "其他进程任务");
        if (!announcedCrossProc) {
          announcedCrossProc = true;
          lastCrossProcHb = now();
          writeLog?.("web-gemini queue waiting (cross-process)", {
            key: bucket.key,
            label: cleanLabel,
            holder: holderLabel
          });
          yield {
            kind: "progress",
            text: `🚦 检测到本机另一个进程正在使用同一网页账号（${holderLabel}），已自动排队等待，避免并发触发风控…\n`
          };
        } else if (heartbeatMs > 0 && now() - lastCrossProcHb >= heartbeatMs) {
          lastCrossProcHb = now();
          const waitedSec = Math.max(1, Math.round((now() - waitStartedAt) / 1000));
          yield {
            kind: "progress",
            text: `⏳ 仍在等待另一进程的网页任务完成（已等 ${waitedSec} 秒 · 占用方：${holderLabel}）…\n`
          };
        }
        await sleepWithAbort(Math.max(15, Number(fileLockPollMs) || DEFAULT_FILE_LOCK_POLL_MS), signal);
      }

      if (didWait) {
        const waitedSec = Math.max(1, Math.round((now() - waitStartedAt) / 1000));
        yield {
          kind: "progress",
          text: `🟢 前序网页任务已结束，轮到当前任务执行（排队耗时 ${waitedSec} 秒）。\n`
        };
      }

      // 3. Gentle inter-task cooldown buffer to reduce rapid tab-opening bursts
      const extCooldown = readCrossProcessCooldown(cooldownPath);
      const effectiveUntil = Math.max(bucket.cooldownUntil, extCooldown.until);
      const prevWasRefusal = extCooldown.until > bucket.cooldownUntil
        ? extCooldown.isRefusal
        : bucket.lastWasRefusal;
      const remainMs = effectiveUntil - now();
      if (remainMs > 0) {
        const remainSec = Math.max(1, Math.ceil(remainMs / 1000));
        writeLog?.("web-gemini queue cooldown buffer", {
          key: bucket.key,
          label: cleanLabel,
          remainMs,
          prevWasRefusal
        });
        yield {
          kind: "progress",
          text: prevWasRefusal
            ? `🫧 上一个网页任务刚遇到短时罐头拒答，温和缓冲 ${remainSec} 秒后自动发送（若仍秒拒建议歇 15～20 分钟再试）…\n`
            : `🫧 上一个网页任务刚结束，为避免连续开页触发风控，温和缓冲 ${remainSec} 秒后自动发送…\n`
        };
        await sleepWithAbort(remainMs, signal);
      }

      let released = false;
      const release = (outcome = {}) => {
        if (released) return;
        released = true;
        if (outcome?.touchedBrowser) {
          const isRefusal = Boolean(outcome?.isRefusal);
          const gap = Math.max(0, Number(isRefusal ? refusalCooldownMs : cooldownMs) || 0);
          if (gap > 0) {
            const until = now() + gap;
            if (until >= bucket.cooldownUntil) {
              bucket.cooldownUntil = until;
              bucket.lastWasRefusal = isRefusal;
            }
            writeCrossProcessCooldown(cooldownPath, bucket.cooldownUntil, bucket.lastWasRefusal);
          }
        }
        if (fileLockHeld) {
          fileLockHeld = false;
          releaseFileLock(lockPath, token);
        }
        releaseInProcess();
      };

      handedOff = true;
      return {
        token,
        key: bucket.key,
        waitedMs: didWait ? Math.max(0, now() - waitStartedAt) : 0,
        release
      };
    } finally {
      if (!handedOff) {
        removeWaiter();
        if (fileLockHeld) {
          fileLockHeld = false;
          releaseFileLock(lockPath, token);
        }
        releaseInProcess();
      }
    }
  }

  const getStatus = (key = DEFAULT_MCP_URL) => {
    const k = normalizeQueueKey(key);
    const b = buckets.get(k);
    if (!b) {
      return { key: k, busy: false, activeLabel: "", waitingCount: 0, cooldownRemainMs: 0 };
    }
    return {
      key: k,
      busy: Boolean(b.active),
      activeLabel: b.active?.label || "",
      waitingCount: b.waiters.filter((w) => !w.cancelled).length,
      cooldownRemainMs: Math.max(0, b.cooldownUntil - now())
    };
  };

  return { acquire, getStatus };
}

const defaultWebGeminiQueue = createWebGeminiSerialQueue();

export const WEB_GEMINI_TRANSPORTS = Object.freeze(["auto", "desktop", "web"]);

export function normalizeWebGeminiTransport(raw) {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v) return "";
  if (["auto", "自动"].includes(v)) return "auto";
  if (["desktop", "app", "桌面", "桌面端"].includes(v)) return "desktop";
  if (["web", "browser", "网页", "网页端", "网页版"].includes(v)) return "web";
  return "";
}

/** 通道优先级：显式参数 / state.transport > 环境变量 DSH_GEMINI_TRANSPORT > auto。 */
export function resolveWebGeminiTransport({ transport = "", state = null, env = process.env } = {}) {
  return (
    normalizeWebGeminiTransport(transport) ||
    normalizeWebGeminiTransport(state?.transport) ||
    normalizeWebGeminiTransport(env?.DSH_GEMINI_TRANSPORT) ||
    "auto"
  );
}

export function describeWebGeminiChannel(channel) {
  return channel === "desktop" ? "官方桌面端 Gemini.app" : "专属浏览器网页版（BrowserOS neo）";
}

export function getDefaultWebGeminiQueueStatus(mcpUrl = DEFAULT_MCP_URL) {
  return defaultWebGeminiQueue.getStatus(mcpUrl);
}

/**
 * Unified one-shot environment diagnostics for both official Gemini.app (desktop)
 * and BrowserOS neo (web), plus queue lock & recent archive health.
 */
export async function diagnoseWebGeminiEnvironment({
  cwd = "",
  mcpConfigPath,
  serverUrl,
  clientFactory,
  desktopChecker = checkGeminiDesktopAvailable,
  execCua,
  signal
} = {}) {
  const mcpUrl = serverUrl || resolveBrowserOsMcpUrl(mcpConfigPath);
  const queue = getDefaultWebGeminiQueueStatus(mcpUrl);

  const checkDesktop = async () => {
    try {
      const res = await desktopChecker({ execCua, signal });
      return {
        available: Boolean(res?.available),
        title: res?.title || "",
        reason: res?.available ? "官方桌面端主窗口就绪（支持纯后台直通）" : (res?.reason || "官方桌面端不可用")
      };
    } catch (err) {
      return { available: false, title: "", reason: err instanceof Error ? err.message : String(err) };
    }
  };

  const checkWeb = async () => {
    const client = typeof clientFactory === "function"
      ? clientFactory({ serverUrl: mcpUrl })
      : new BrowserOsMcpClient({ serverUrl: mcpUrl });
    try {
      const started = Date.now();
      await client.initialize({ signal });
      let geminiTabCount = 0;
      let totalTabs = 0;
      try {
        const tabsRes = await client.callTool("tabs", { action: "list" }, { signal, timeoutMs: 8_000 });
        const text = Array.isArray(tabsRes?.content) ? tabsRes.content.map((c) => c?.text || "").join("\n") : "";
        const urlMatches = text.match(/https?:\/\/[^\s"'<>]+/g) || [];
        totalTabs = urlMatches.length;
        geminiTabCount = urlMatches.filter((u) => /gemini\.google\.com/i.test(u)).length;
      } catch {
        // Non-fatal if tabs tool is restricted
      }
      return {
        available: true,
        mcpUrl,
        latencyMs: Math.max(1, Date.now() - started),
        totalTabs,
        geminiTabCount,
        reason: "BrowserOS neo MCP 握手正常"
      };
    } catch (err) {
      return {
        available: false,
        mcpUrl,
        latencyMs: 0,
        totalTabs: 0,
        geminiTabCount: 0,
        reason: err instanceof Error ? err.message : String(err)
      };
    }
  };

  const [desktop, web] = await Promise.all([checkDesktop(), checkWeb()]);
  const latest = cwd ? readLatestIndex(cwd) : null;
  const recommendations = [];
  if (!desktop.available && process.platform === "darwin") {
    recommendations.push("打开 macOS 官方 Gemini.app（保持未最小化留在后台，界面设为简体中文）可获得最稳定的纯后台主通道。");
  }
  if (!web.available) {
    recommendations.push(`确认专属浏览器 BrowserOS neo 已启动并监听 ${mcpUrl}（用于图片、扫描件、联网或超 600K 大包）。`);
  }
  if (desktop.available && web.available) {
    recommendations.push("双通道全部健康：默认自动模式将优先走官方桌面端，遇图片/联网/续聊/超大包自动平滑切网页版。");
  }

  return {
    ok: desktop.available || web.available,
    checkedAt: new Date().toISOString(),
    desktop,
    web,
    queue,
    latest: latest?.latest
      ? {
          role: latest.latest.role,
          actualLabel: latest.latest.actualLabel,
          qualityStatus: latest.latest.qualityStatus || "PASS",
          charCount: latest.latest.charCount || 0,
          resultFile: latest.latest.resultFile || "",
          createdAt: latest.latest.createdAt || ""
        }
      : null,
    recommendations
  };
}

/**
 * End-to-end direct Web Gemini execution generator.
 * Yields:
 *   { kind: "progress", text: string }
 *   { kind: "done", body, role, verdict, actualLabel, url, resultFile, bundleFile, latestIndexFile, elapsedSec, packStats }
 *   { kind: "blocked", reason, pageId, url, canFallbackNewChat }
 */
export async function* executeWebGeminiDirect({
  promptText,
  historyContext = "",
  cwd = "",
  state,
  sessionId = "",
  files = [],
  includeGitDiff = false,
  testSummary = "",
  continueUrl = "",
  imageFiles = [],
  mcpConfigPath,
  serverUrl,
  clientFactory,
  serialQueue = defaultWebGeminiQueue,
  bypassQueue = false,
  signal,
  maxPollRounds = 22,
  extraStreamingRounds = 4,
  pollWindowMs = 42_000,
  streamChunks = true,
  streamChunkMs = 1_500,
  maxRefusalRetries = 1,
  refusalRetryDelayMs = 3_000,
  maxStreamErrorRetries = 1,
  maxStalledPartialRounds = 4,
  transport = "",
  allowWebHeliumFallback = undefined,
  allowWebHydrogenFallback = true,
  desktopRunner = runGeminiDesktop,
  desktopChecker = checkGeminiDesktopAvailable,
  execCua,
  env = process.env,
  writeLog = () => {}
}) {
  const transportMode = resolveWebGeminiTransport({ transport, state, env });
  const roleId = normalizeWebGeminiRole(state?.role) || "none";
  const roleInfo = getWebGeminiRoleInfo(roleId);
  const modelName = state?.modelInfo?.name || state?.model || "4 Neon";
  const thinkingLabel = state?.model === "auto" ? "" : (state?.thinkingInfo?.label || state?.thinking || "中");
  const targetDesc = thinkingLabel ? `${modelName} · 思考 ${thinkingLabel}` : modelName;
  const roleDesc = roleId !== "none" ? ` · 角色「${roleInfo.label}」` : "";

  yield {
    kind: "progress",
    text: `🌐 已切换直通「Gemini 网页免费池（${targetDesc}${roleDesc}${state?.webSearch ? " · 联网" : ""}）」，彻底绕开反重力，不消耗 AGY 额度。通道策略：${transportMode === "auto" ? "自动（官方桌面端优先，网页版备用）" : transportMode === "desktop" ? "仅官方桌面端" : "仅网页版"}。\n`
  };

  // Resolve continue-chat URL if requested
  const explicitUrl = typeof continueUrl === "string" ? continueUrl.trim() : "";
  if (explicitUrl && !isValidGeminiAppUrl(explicitUrl)) {
    yield {
      kind: "blocked",
      reason: `非法的续聊链接格式（仅允许 https://gemini.google.com/app/<id>）：${explicitUrl}`,
      pageId: null,
      url: explicitUrl
    };
    return;
  }

  let resolvedContinueUrl = explicitUrl;
  const wantContinue = Boolean(explicitUrl) || Boolean(state?.continueChat);
  if (!resolvedContinueUrl && state?.continueChat) {
    const candStateUrl = typeof state?.lastChatUrl === "string" ? state.lastChatUrl.trim() : "";
    const candIdxUrl = cwd ? String(readLatestIndex(cwd)?.lastChatUrl || "").trim() : "";
    if (isValidGeminiAppUrl(candStateUrl)) {
      resolvedContinueUrl = candStateUrl;
    } else if (isValidGeminiAppUrl(candIdxUrl)) {
      resolvedContinueUrl = candIdxUrl;
    } else {
      yield {
        kind: "progress",
        text: "ℹ️ 已开启「续聊原网页」，但暂未找到有效的历史对话链接，本次将优雅降级为新开对话。\n"
      };
    }
  }
  const effectiveKeepHistory = Boolean(state?.keepHistory) || Boolean(resolvedContinueUrl);

  // Step 1: Material packing (explicit files / review diff bundle / full project)
  const cleanHistoryContext = sanitizeHistoryForWebGemini(historyContext).trim();
  const packPromptHint = `${String(promptText || "")}\n${cleanHistoryContext.slice(0, 800)}`;
  const explicitFiles = Array.isArray(files)
    ? files
        .map((f) => (f ? (path.isAbsolute(f) ? f : path.resolve(cwd || process.cwd(), f)) : ""))
        .filter((f) => f && fs.existsSync(f))
    : [];
  const useReviewPack = Boolean(includeGitDiff) || (roleId === "review" && explicitFiles.length === 0);
  const uploadFiles = [];
  let packResult = null;

  if (useReviewPack) {
    yield {
      kind: "progress",
      text: "📦 正在采集复核差异包（Git 状态/Diff + 变动文件 + 规划成品/施工回执/测试摘要，并自动脱敏）…\n"
    };
    packResult = packReviewMaterials({
      cwd,
      title: path.basename(cwd || "代码复核"),
      extraFiles: explicitFiles,
      testSummary
    });
    for (const f of packResult.uploadFiles) uploadFiles.push(f);
    const sizeKb = Math.max(1, Math.round((packResult.stats.bundleBytes || 0) / 1024));
    yield {
      kind: "progress",
      text: `📦 复核包已就绪（${packResult.stats.isGitRepo ? `Git 仓库 · ${packResult.stats.changedCount} 个变动文件` : "非 Git 快照模式"} · 收录 ${packResult.stats.includedCount} 份全文 · 约 ${sizeKb} KB` +
        (packResult.stats.includedPlan ? " · 含规划方案" : "") +
        (packResult.stats.includedReceipt ? " · 含施工回执" : "") +
        (packResult.stats.includedTestSummary ? " · 含测试摘要" : "") +
        (packResult.stats.redactedCount > 0 ? ` · 已脱敏 ${packResult.stats.redactedCount} 处` : "") +
        "）。\n"
    };
  } else if (explicitFiles.length > 0) {
    yield {
      kind: "progress",
      text: `📦 正在精准脱敏打包指定 ${explicitFiles.length} 个文件（不盲扫全仓）…\n`
    };
    packResult = packProjectMaterials({
      targets: explicitFiles,
      cwd,
      title: path.basename(cwd || "指定文件分析"),
      promptHint: packPromptHint
    });
    for (const f of packResult.uploadFiles) uploadFiles.push(f);
    const sizeKb = Math.max(1, Math.round((packResult.stats.bundleBytes || 0) / 1024));
    yield {
      kind: "progress",
      text: `📦 打包完成：共收录 ${packResult.stats.includedCount} 份文本 + ${packResult.stats.directCount} 份原件（约 ${sizeKb} KB${packResult.stats.redactedCount > 0 ? `，已脱敏 ${packResult.stats.redactedCount} 处` : ""}）。\n`
    };
  } else {
    const attachDecision = shouldAttachProjectContext(promptText, state?.attachProject, cwd);
    const continueAlreadyHasBundle = Boolean(
      resolvedContinueUrl &&
      attachDecision.attach &&
      attachDecision.reason !== "用户消息显式引用本地路径" &&
      cwd &&
      (() => {
        const idx = readLatestIndex(cwd);
        if (!idx) return false;
        const recs = [idx.latest, idx.byRole?.plan, idx.byRole?.review, idx.byRole?.research, idx.byRole?.none].filter(Boolean);
        return recs.some((r) => String(r.url || "").trim() === resolvedContinueUrl && Boolean(r.bundleFile));
      })()
    );
    if (continueAlreadyHasBundle) {
      yield {
        kind: "progress",
        text: "ℹ️ 当前为「续聊原网页」且该对话已上传过项目材料包，本次自动跳过重复全仓打包以防上下文过载触发拒答（如需重传请关掉续聊或显式 @文件）。\n"
      };
    } else if (attachDecision.attach) {
      yield {
        kind: "progress",
        text: `📦 ${attachDecision.reason}，正在本地脱敏打包源码与文档（自动跳过 .git / node_modules 与密钥文件）…\n`
      };
      packResult = packProjectMaterials({
        targets: attachDecision.targets,
        cwd,
        title: path.basename(cwd || "项目分析"),
        promptHint: packPromptHint,
        ...(transportMode !== "web" ? { maxChars: DESKTOP_SAFE_PACK_CHARS } : {})
      });
      for (const f of packResult.uploadFiles) uploadFiles.push(f);
      const sizeKb = Math.max(1, Math.round((packResult.stats.bundleBytes || 0) / 1024));
      const topPreview = (packResult.stats.includedTopFiles || []).slice(0, 4).map((f) => path.basename(f)).join("、");
      yield {
        kind: "progress",
        text: `📦 打包完成：共收录 ${packResult.stats.includedCount} 份核心文件（约 ${sizeKb} KB` +
          (packResult.stats.includedDocxCount > 0 ? `，含 ${packResult.stats.includedDocxCount} 份 Word 正文` : "") +
          (packResult.stats.directCount > 0 ? ` + ${packResult.stats.directCount} 份原件` : "") +
          (packResult.stats.redactedCount > 0 ? `，已脱敏 ${packResult.stats.redactedCount} 处` : "") +
          (packResult.stats.truncatedCount > 0
            ? `，超容略过 ${packResult.stats.truncatedCount} 份${packResult.stats.cappedForDesktop ? "低优先级参考文件以适配官方桌面端" : ""}`
            : "") +
          `）${topPreview ? ` · 含：${topPreview}${packResult.stats.includedCount > 4 ? " 等" : ""}` : ""}。\n`
      };
    }
  }

  for (const w of packResult?.stats?.warnings || []) {
    yield { kind: "progress", text: `⚠️ ${w}\n` };
  }

  for (const img of imageFiles) {
    if (img && fs.existsSync(img) && IMAGE_EXTS.has(path.extname(img).toLowerCase()) && !uploadFiles.includes(img)) {
      uploadFiles.push(img);
    }
  }

  // Avoid webSearch conflict when attaching a large local code bundle for internal analysis
  let effectiveWebSearch = Boolean(state?.webSearch);
  if (
    effectiveWebSearch &&
    roleId !== "research" &&
    Number(packResult?.stats?.bundleBytes || 0) >= 250 * 1024 &&
    !EXTERNAL_SEARCH_INTENT_RE.test(String(promptText || ""))
  ) {
    effectiveWebSearch = false;
    yield {
      kind: "progress",
      text: "💡 检测到随附大体积本地材料包且提问聚焦内部实现，已自动关闭本次联网搜索以防触发谷歌网页端秒拒。\n"
    };
  }

  // Auto-supplement latest valid plan/result context for short or subjectless follow-up prompts
  let autoLatestContext = "";
  const rawPromptTrimmed = String(promptText || "").trim();
  const compactPromptLen = rawPromptTrimmed.replace(/\s+/g, "").length;
  const isShortOrSubjectless = compactPromptLen <= 45 || SHORT_FOLLOWUP_PREFIX_RE.test(rawPromptTrimmed);
  if (!resolvedContinueUrl && !cleanHistoryContext && cwd && isShortOrSubjectless) {
    const latestRec = readLatestIndex(cwd)?.latest;
    const latestSnippet = extractLatestBodySnippet(latestRec, 600);
    if (latestSnippet) {
      const latestTitle = String(latestRec?.title || "").trim();
      autoLatestContext = [
        "【前序方案背景（自动补齐，供理解当前追问语境）】",
        ...(latestTitle ? [`主题：${latestTitle}`] : []),
        latestSnippet,
        ""
      ].join("\n");
    }
  }

  const wrappedPrompt = wrapPromptWithRole(promptText, roleId, {
    hasAttachedMaterials: uploadFiles.length > 0
  });
  const needsFreeChatGuardrail =
    roleId === "none" &&
    (uploadFiles.length > 0 ||
      Boolean(cleanHistoryContext) ||
      Boolean(autoLatestContext) ||
      FREE_CHAT_RISK_ACTION_RE.test(rawPromptTrimmed));

  const finalPromptParts = [];
  if (needsFreeChatGuardrail) {
    finalPromptParts.push(FREE_CHAT_ADVISOR_GUARDRAIL);
  }
  if (cleanHistoryContext && !resolvedContinueUrl) {
    finalPromptParts.push(`【前文对话背景（仅供参考，请重点回答下方的当前问题）】\n${cleanHistoryContext}\n`);
  } else if (autoLatestContext) {
    finalPromptParts.push(autoLatestContext);
  }
  finalPromptParts.push(wrappedPrompt);
  const desktopPrompt = finalPromptParts.join("\n").trim();
  if (uploadFiles.length > 0) {
    const names = uploadFiles.map((f) => path.basename(f)).join("、");
    finalPromptParts.push(`\n（已随附上传本地脱敏文件：${names}，请直接基于随附文件内容作答）`);
  }
  const finalPrompt = finalPromptParts.join("\n").trim();

  // Step 2: Acquire per-account serial queue slot & connect BrowserOS neo MCP
  const mcpUrl = serverUrl || resolveBrowserOsMcpUrl(mcpConfigPath);
  const projectLabel = path.basename(cwd || "") || "自由对话";
  const taskLabel = `${projectLabel} · ${targetDesc}`;

  let queueSlot = null;
  let slotGen = null;
  const queueOutcome = { touchedBrowser: false, isRefusal: false };

  try {
    if (!bypassQueue && serialQueue && typeof serialQueue.acquire === "function") {
      slotGen = serialQueue.acquire({
        key: mcpUrl,
        label: taskLabel,
        signal,
        writeLog
      });
      for (;;) {
        const step = await slotGen.next();
        if (step.done) {
          queueSlot = step.value;
          slotGen = null;
          break;
        }
        if (step.value) {
          yield step.value;
        }
      }
    }

    const execStartedAt = Date.now();
    let channel = "web";
    let fallbackReason = "";
    let desktopOk = null;
    let client = null;
    let pageId = null;
    let actualLabel = parseActualModelLabel("", modelName, thinkingLabel);
    let finalBody = "";
    let finalUrl = "";
    let finalThinkingLabel = thinkingLabel;
    let extractMethod = "";
    let done = false;
    let finalWebSearch = effectiveWebSearch;
    let finalKeepHistory = effectiveKeepHistory;
    let finalContinueUrl = resolvedContinueUrl;
    let streamedEmitted = "";
    const STREAM_UNLOCK_MIN_CHARS = 60;
    const emitSafeDelta = (snapshotText) => {
      if (!streamChunks) return null;
      const cleanedSnap = cleanExtractedGeminiBody(snapshotText || "", []);
      if (cleanedSnap.length < STREAM_UNLOCK_MIN_CHARS || isGenericWebGeminiRefusal(cleanedSnap)) return null;
      const { delta, emitted } = computeSafeStreamDelta(streamedEmitted, cleanedSnap);
      if (delta) {
        streamedEmitted = emitted;
        return delta;
      }
      return null;
    };

    // ── 通道一：官方桌面端 Gemini.app（auto 优先 / desktop 强制），失败时 auto 平滑回退网页版 ──
    if (transportMode !== "web") {
      let desktopFailReason = "";
      let desktopHardFail = false;
      if (resolvedContinueUrl) {
        desktopFailReason = "指定了网页续聊链接，官方桌面端无法按链接精确定位续聊";
      } else {
        let avail = null;
        try {
          avail = await desktopChecker({ execCua, signal });
        } catch (err) {
          avail = { available: false, reason: err instanceof Error ? err.message : String(err) };
        }
        if (!avail?.available) desktopFailReason = avail?.reason || "官方桌面端当前不可用";
      }
      if (!desktopFailReason) {
        queueOutcome.touchedBrowser = true;
        if (state?.webSearch) {
          yield { kind: "progress", text: "ℹ️ 官方桌面端没有联网搜索开关，由 Gemini 按需自动联网，本次忽略「联网搜索」开关。\n" };
        }
        yield { kind: "progress", text: `🖥️ 正在通过官方桌面端 Gemini.app 纯后台执行（${effectiveKeepHistory ? "保留历史" : "无痕临时对话"}），配置 ${targetDesc}…\n` };
        let dres = null;
        try {
          for await (const dev of desktopRunner({
            promptText: desktopPrompt,
            model: state?.model || "neon",
            thinking: state?.thinking || "medium",
            keepHistory: effectiveKeepHistory,
            uploadFiles,
            redactText: (t) => redactSecrets(t).text,
            signal,
            ...(execCua ? { execCua } : {})
          })) {
            if (dev?.kind === "progress" && dev.text) yield { kind: "progress", text: dev.text };
            else if (dev?.kind === "partial" && dev.text) {
              const delta = emitSafeDelta(dev.text);
              if (delta) yield { kind: "delta", text: delta };
            } else if (dev?.kind === "result") dres = dev;
          }
        } catch (err) {
          if (signal?.aborted) throw err;
          dres = { ok: false, fallbackToWeb: true, reason: `桌面端异常：${err instanceof Error ? err.message : String(err)}` };
        }
        writeLog("web-gemini desktop result", { ok: dres?.ok, fallbackToWeb: dres?.fallbackToWeb, reason: dres?.reason });
        if (dres?.ok && dres.body) {
          const cleaned = cleanExtractedGeminiBody(dres.body, []);
          if (transportMode === "auto" && isGenericWebGeminiRefusal(cleaned)) {
            desktopFailReason = "官方桌面端返回了疑似罐头拒答";
          } else {
            desktopOk = dres;
            channel = "desktop";
            extractMethod = "desktop-ax";
            finalBody = cleaned || dres.body;
            actualLabel = dres.actualLabel || actualLabel;
            finalWebSearch = false;
            finalKeepHistory = effectiveKeepHistory;
            finalContinueUrl = "";
            done = true;
          }
        } else {
          desktopFailReason = dres?.reason || "官方桌面端未能返回结果";
          desktopHardFail = dres?.fallbackToWeb === false;
          if (dres?.partialBody) {
            desktopFailReason += `\n\n#### 已生成的部分正文（供参考，未写入 \`LATEST.json\`）\n\n${String(dres.partialBody).slice(0, 4000)}`;
          }
        }
      }
      if (!desktopOk) {
        if (transportMode === "desktop" || desktopHardFail) {
          yield {
            kind: "blocked",
            reason: `官方桌面端 Gemini.app 未能完成${transportMode === "desktop" ? "（当前为「仅桌面端」模式，不回退网页版）" : ""}：${desktopFailReason}。本次未消耗反重力额度。`,
            pageId: null,
            url: "",
            channel: "desktop"
          };
          return;
        }
        fallbackReason = desktopFailReason;
        yield { kind: "progress", text: `↩️ 官方桌面端暂不可用，自动回退到专属浏览器网页版：${desktopFailReason}\n` };
      }
    }

    if (channel === "web") {
    client = typeof clientFactory === "function"
      ? clientFactory({ serverUrl: mcpUrl })
      : new BrowserOsMcpClient({ serverUrl: mcpUrl });

    yield { kind: "progress", text: `🔌 正在连接本机专属浏览器（BrowserOS neo · ${mcpUrl}）…\n` };
    try {
      await client.initialize({ signal });
      try {
        await client.callTool(
          "name_session",
          { name: "web-gemini", category: "research", summary: "DSH direct Web Gemini free pool execution" },
          { signal, timeoutMs: 8_000 }
        );
      } catch {
        // Optional session naming
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      writeLog("web-gemini MCP connect failed", msg);
      yield {
        kind: "blocked",
        reason: `无法连接本机专属浏览器 BrowserOS neo（${mcpUrl}）：${msg}。\n\n请先确认电脑上的 **BrowserOS neo** 已打开并处于在线状态，然后重试；本次未消耗任何反重力额度。`,
        pageId: null,
        url: ""
      };
      return;
    }

    // Step 3 & Step 4: Submit & poll (with bounded silent retry on boilerplate refusal inside same queue slot)
    const retryBudget = Math.max(0, Number(maxRefusalRetries) || 0);
    const requestedModel = String(state?.model || "neon").toLowerCase();
    const effectiveWebHeliumFallback =
      allowWebHeliumFallback !== undefined ? Boolean(allowWebHeliumFallback) : Boolean(allowWebHydrogenFallback);
    const heliumFallbackEligible =
      effectiveWebHeliumFallback &&
      transportMode === "auto" &&
      (requestedModel === "carbon" || requestedModel === "neon");
    let heliumActive = false;
    let loopMax = retryBudget;

    for (let attempt = 0; attempt <= loopMax; attempt++) {
      const isRetry = attempt > 0;
      const attemptStartedAt = Date.now();
      const attemptContinueUrl = isRetry ? "" : resolvedContinueUrl;
      const attemptKeepHistory = isRetry ? Boolean(state?.keepHistory) : effectiveKeepHistory;
      const attemptWebSearch = isRetry ? false : effectiveWebSearch;
      const attemptPrompt = isRetry
        ? rewritePromptForRefusalRetry(
            finalPrompt.startsWith(FREE_CHAT_ADVISOR_GUARDRAIL)
              ? finalPrompt
              : `${FREE_CHAT_ADVISOR_GUARDRAIL}\n${finalPrompt}`
          )
        : finalPrompt;

      finalWebSearch = attemptWebSearch;
      finalKeepHistory = attemptKeepHistory;
      finalContinueUrl = attemptContinueUrl;

      yield {
        kind: "progress",
        text: `🧭 正在后台打开 ${attemptContinueUrl ? "原网页对话续聊" : "gemini.google.com"}（${attemptKeepHistory ? "保留网页记录" : "无痕临时对话"}），配置 ${targetDesc}${uploadFiles.length > 0 ? ` 并静默上传 ${uploadFiles.length} 份附件` : ""}…\n`
      };

      queueOutcome.touchedBrowser = true;
      let setupRes;
      try {
        setupRes = await client.runScript(
          buildSetupAndSendRunCode({
            model: heliumActive ? "helium" : (state?.model || "neon"),
            thinking: heliumActive ? "high" : (state?.thinking || "medium"),
            webSearch: attemptWebSearch,
            keepHistory: attemptKeepHistory,
            continueUrl: attemptContinueUrl,
            uploadFiles,
            promptText: attemptPrompt
          }),
          { timeout: 55_000, maxChars: 60_000, signal }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        writeLog("web-gemini setup run failed", msg);
        yield {
          kind: "blocked",
          reason: `后台操作网页双子星失败：${msg}。本次未消耗反重力额度，可检查 BrowserOS neo 后重试。`,
          pageId: null,
          url: ""
        };
        return;
      }

      if (!setupRes?.ok || setupRes?.blocked) {
        writeLog("web-gemini setup blocked", setupRes);
        yield {
          kind: "blocked",
          reason: setupRes?.reason || "网页双子星未能提交请求，已保留后台标签页供排查。",
          pageId: setupRes?.pageId ?? null,
          url: setupRes?.url || "",
          canFallbackNewChat: Boolean(setupRes?.canFallbackNewChat)
        };
        return;
      }

      pageId = setupRes.pageId;
      actualLabel = heliumActive
        ? parseActualModelLabel(setupRes.actualPickerLine, "Helium", "高")
        : parseActualModelLabel(setupRes.actualPickerLine, modelName, thinkingLabel);
      if (heliumActive) finalThinkingLabel = "高";
      const expectedModelForVerify = heliumActive ? "helium" : (state?.model || "neon");
      const expectedThinkForVerify = heliumActive ? "high" : (state?.thinking || "medium");
      const modelVerified = setupRes.modelVerified !== undefined
        ? Boolean(setupRes.modelVerified)
        : (!setupRes.actualPickerLine || doesPickerLineMatchTarget(setupRes.actualPickerLine, expectedModelForVerify, expectedThinkForVerify));
      writeLog("web-gemini submitted", {
        pageId,
        attempt,
        role: roleId,
        continueUrl: attemptContinueUrl || "(new)",
        webSearch: attemptWebSearch,
        actualLabel,
        modelVerified,
        uploaded: setupRes.uploadedNames,
        notes: setupRes.notes
      });

      yield {
        kind: "progress",
        text: `🚀 已成功提交给网页双子星（实测生效：**${actualLabel}**${!modelVerified ? " · ⚠️ 与预期档位有偏差，请留意" : ""}${roleId !== "none" ? ` · 角色：${roleInfo.label}` : ""}${setupRes.uploadedNames?.length ? ` · 已挂载附件：${setupRes.uploadedNames.join("、")}` : ""}），正在等待网页端思考与输出…\n`
      };

      finalBody = "";
      finalUrl = "";
      extractMethod = "";
      done = false;
      streamedEmitted = "";

      let totalRounds = maxPollRounds;
      let extendedStreaming = false;
      let streamErrorRetries = 0;
      const streamRetryBudget = Math.max(0, Number(maxStreamErrorRetries) || 0);
      const stalledPartialLimit = Math.max(0, Number(maxStalledPartialRounds) || 0);
      let lastPartialLen = 0;
      let stalledPartialRounds = 0;
      let lastProgressGrew = false;
      let lastThoughtReported = "";
      let lastThoughtFull = "";
      let thoughtHeaderSent = false;
      let lastHeartbeatAt = Date.now();
      const maxWallMs = Math.max(180_000, (maxPollRounds + extraStreamingRounds + 2) * pollWindowMs);
      const formatPartialNote = (rawPartial) => {
        const cleaned = cleanExtractedGeminiBody(rawPartial || "", setupRes.uploadedNames);
        if (!cleaned) return { partialBody: "", snippet: "" };
        const preview = cleaned.length > 4000
          ? `${cleaned.slice(0, 4000)}\n\n…（已截断，完整半截正文共 ${cleaned.length} 字，可在后台标签页查看）`
          : cleaned;
        return {
          partialBody: cleaned,
          snippet: `\n\n#### 已生成的部分正文（供参考，未写入 \`LATEST.json\`）\n\n${preview}`
        };
      };
      try {
        let round = 0;
        while (round < totalRounds && Date.now() - attemptStartedAt < maxWallMs) {
          if (signal?.aborted) {
            throw signal.reason ?? new Error("aborted");
          }
          const pollRes = await client.runScript(
            buildPollAndExtractRunCode({
              pageId,
              baselineCount: setupRes.baselineCount ?? 0,
              maxWaitMs: pollWindowMs,
              streamChunkMs: streamChunks ? streamChunkMs : 0,
              lastReportedLen: lastPartialLen,
              lastThought: lastThoughtReported,
              lastThoughtLen: lastThoughtFull.length
            }),
            { timeout: Math.min(58_000, pollWindowMs + 14_000), maxChars: 145_000, signal }
          );
          if (pollRes?.blocked) {
            yield {
              kind: "blocked",
              reason: pollRes.reason || "网页端需要人工确认，已保留后台标签页。",
              pageId,
              url: pollRes.url || ""
            };
            return;
          }
          if (pollRes?.done && pollRes.text) {
            finalBody = cleanExtractedGeminiBody(pollRes.text, setupRes.uploadedNames);
            finalUrl = pollRes.url || "";
            extractMethod = String(pollRes.extractMethod || "dom-markdown");
            done = true;
            break;
          }
          if (pollRes?.streaming && pollRes.thinkingHeartbeat) {
            const thoughtFull = String(pollRes.thoughtFull || "").trim();
            const thoughtText = String(pollRes.thoughtPreview || "").trim();
            let thoughtDelta = "";
            if (thoughtFull && thoughtFull !== lastThoughtFull) {
              if (lastThoughtFull && thoughtFull.startsWith(lastThoughtFull)) {
                thoughtDelta = thoughtFull.slice(lastThoughtFull.length);
              } else if (!lastThoughtFull) {
                thoughtDelta = thoughtFull;
              } else {
                // Fallback: find longest suffix/prefix overlap or emit tail delta
                let overlap = 0;
                const maxProbe = Math.min(lastThoughtFull.length, thoughtFull.length, 240);
                for (let k = maxProbe; k >= 12; k--) {
                  if (thoughtFull.startsWith(lastThoughtFull.slice(-k))) {
                    overlap = k;
                    break;
                  }
                }
                thoughtDelta = overlap > 0 ? thoughtFull.slice(overlap) : `\n${thoughtFull.slice(-400)}`;
              }
              lastThoughtFull = thoughtFull;
            }
            const hasNewThought = Boolean(thoughtDelta.trim() || (thoughtText && thoughtText !== lastThoughtReported));
            if (thoughtText) lastThoughtReported = thoughtText;
            if (thoughtDelta.trim()) {
              lastHeartbeatAt = Date.now();
              const prefix = thoughtHeaderSent ? "" : `🧠 网页版 ${actualLabel} 实时思考过程：\n`;
              thoughtHeaderSent = true;
              const cleanDelta = thoughtDelta.endsWith("\n") ? thoughtDelta : `${thoughtDelta}\n`;
              yield {
                kind: "progress",
                text: `${prefix}${cleanDelta}`
              };
            } else if (hasNewThought || Date.now() - lastHeartbeatAt >= 10_000) {
              lastHeartbeatAt = Date.now();
              const elapsedSec = Math.round((Date.now() - execStartedAt) / 1000);
              yield {
                kind: "progress",
                text: hasNewThought && thoughtText
                  ? `🧠 网页版 ${actualLabel} 思考中（${elapsedSec}s）：${thoughtText.slice(0, 72)}\n`
                  : `⏳ 网页版 ${actualLabel} 深度思考中（已用时 ${elapsedSec} 秒）…\n`
              };
            }
            continue;
          }
          if (pollRes?.streaming && pollRes.partialText) {
            const cleanedPartial = cleanExtractedGeminiBody(pollRes.partialText, setupRes.uploadedNames);
            const curLen = cleanedPartial.length || Number(pollRes.partialLen || 0);
            if (curLen > lastPartialLen) {
              lastPartialLen = curLen;
              stalledPartialRounds = 0;
              lastProgressGrew = true;
            }
            const delta = emitSafeDelta(cleanedPartial);
            if (delta) {
              yield { kind: "delta", text: delta };
              lastHeartbeatAt = Date.now();
            } else if (Date.now() - lastHeartbeatAt >= 8_000) {
              lastHeartbeatAt = Date.now();
              const elapsedSec = Math.round((Date.now() - execStartedAt) / 1000);
              yield {
                kind: "progress",
                text: `✍️ 网页版 ${actualLabel} 正在吐字（已用时 ${elapsedSec} 秒 · 已生成约 ${curLen} 字）…\n`
              };
            }
            continue;
          }
          round += 1;
          if (pollRes?.streamError) {
            const errPartialLen = Number(pollRes?.partialLen || 0);
            if (pollRes.hasRetryButton && streamErrorRetries < streamRetryBudget) {
              streamErrorRetries += 1;
              yield {
                kind: "progress",
                text: `⚠️ 检测到网页端中途报错中断（${errPartialLen > 0 ? `已输出约 ${errPartialLen} 字` : "尚无正文"}${pollRes.isGenerating ? "，停止按钮处于假死状态" : ""}），正在自动点击页面「重试」按钮尝试挽回（第 ${streamErrorRetries}/${streamRetryBudget} 次）…\n`
              };
              let retryClick = null;
              try {
                retryClick = await client.runScript(
                  buildClickRetryButtonRunCode(pageId, { disableWebSearch: true }),
                  { timeout: 15_000, signal }
                );
              } catch {}
              if (retryClick?.ok && retryClick.clicked) {
                writeLog("web-gemini mid-stream error retry clicked", {
                  pageId,
                  attempt,
                  retry: streamErrorRetries,
                  errPartialLen,
                  disabledSearch: Boolean(retryClick.disabledSearch)
                });
                lastPartialLen = 0;
                stalledPartialRounds = 0;
                lastProgressGrew = false;
                yield {
                  kind: "progress",
                  text: `🔄 已触发页面「重试」${retryClick.disabledSearch ? "（并已顺手取消联网搜索）" : ""}，继续等待完整输出…\n`
                };
                continue;
              }
            }
            const { partialBody, snippet } = formatPartialNote(pollRes.partialText);
            writeLog("web-gemini mid-stream error stopped", {
              pageId,
              attempt,
              streamErrorRetries,
              partialLen: partialBody.length || errPartialLen,
              isGenerating: Boolean(pollRes.isGenerating),
              hasRetryButton: Boolean(pollRes.hasRetryButton)
            });
            yield {
              kind: "blocked",
              reason: `Google 网页端本次生成中途报错中断（${pollRes.isGenerating ? "检测到「停止回答」按钮假死滞留，但页面已弹出报错/重试提示" : "页面已弹出报错提示"}，${streamErrorRetries > 0 ? `已自动点击「重试」${streamErrorRetries} 次仍未恢复` : "已立即止损避免白等与长期占锁"}）。建议关闭「联网搜索」后重新发起，或在后台标签页手动点「重试」。${snippet}`,
              pageId,
              url: pollRes.url || "",
              partialBody,
              resultFile: packResult?.resultFile || ""
            };
            return;
          }
          if (pollRes?.stalledEmpty) {
            yield {
              kind: "progress",
              text: `🔎 检测到网页端停止按钮已消失且正文为空（${pollRes.stuckSearching ? "停留在「正在搜索网络」" : "可能发生静默断流"}），正在刷新核验一次…\n`
            };
            let reloadCheck = null;
            try {
              reloadCheck = await client.runScript(buildReloadAndCheckRunCode(pageId), { timeout: 20_000, signal });
            } catch {}
            if (reloadCheck?.ok && !reloadCheck.hasRetryButton && !reloadCheck.errorBanner && (reloadCheck.textLen > 0 || reloadCheck.hasStop)) {
              yield { kind: "progress", text: `✅ 刷新后恢复检测到输出，继续抓取完整正文…\n` };
              continue;
            }
            const curUrl = reloadCheck?.url || pollRes.url || "";
            const noChatIdCreated = !/\/app\/[a-z0-9]+/i.test(curUrl);
            const failReason = pollRes.stuckSearching
              ? "Google 网页端在「正在搜索网络」阶段发生静默断流（刷新后无输出，历史记录可能显示审核失败）。建议**关闭「联网搜索」开关**后重试，审核本地大项目时通常无需联网。"
              : (!effectiveWebSearch && noChatIdCreated
                ? "Google 网页端本次请求在深度思考阶段被服务端静默掐断（未生成对话记录且刷新后无正文；本次已关闭联网，大概率因随附材料体积过大或含高敏词条触发网页端超时/风控）。建议精简附带文件或改走官方桌面端。"
                : "Google 网页端本次请求发生静默中断（停止按钮已消失且刷新后无正文），已立即止损避免白等。建议重试或关闭「联网搜索」后再发。");
            yield {
              kind: "blocked",
              reason: failReason,
              pageId,
              url: reloadCheck?.url || pollRes.url || "",
              resultFile: packResult?.resultFile || ""
            };
            return;
          }
          const curPartialLen = Number(pollRes?.partialLen || 0);
          if (curPartialLen > 0) {
            if (curPartialLen === lastPartialLen) {
              stalledPartialRounds += 1;
              lastProgressGrew = false;
            } else {
              lastPartialLen = curPartialLen;
              stalledPartialRounds = 0;
              lastProgressGrew = true;
            }
          } else {
            lastPartialLen = 0;
            stalledPartialRounds = 0;
            lastProgressGrew = false;
          }
          if (stalledPartialLimit > 0 && curPartialLen > 0 && stalledPartialRounds >= stalledPartialLimit) {
            yield {
              kind: "progress",
              text: `🔎 检测到网页端正文连续 ${stalledPartialRounds + 1} 轮停在约 ${curPartialLen} 字不再增长，正在刷新核验是否已中断或假死…\n`
            };
            let reloadCheck = null;
            try {
              reloadCheck = await client.runScript(buildReloadAndCheckRunCode(pageId), { timeout: 20_000, signal });
            } catch {}
            const reloadedLen = Number(reloadCheck?.textLen || 0);
            const reloadHasError = Boolean(reloadCheck?.hasRetryButton || reloadCheck?.errorBanner);
            if (reloadCheck?.ok && !reloadHasError && reloadedLen > curPartialLen) {
              lastPartialLen = reloadedLen;
              stalledPartialRounds = 0;
              lastProgressGrew = true;
              yield { kind: "progress", text: `✅ 刷新后正文已推进至约 ${reloadedLen} 字，继续抓取完整正文…\n` };
              continue;
            }
            if (reloadCheck?.ok && !reloadHasError && !reloadCheck.hasStop && reloadedLen > 0) {
              stalledPartialRounds = 0;
              yield { kind: "progress", text: `✅ 刷新后确认网页端已停止生成（约 ${reloadedLen} 字），立即提取完整正文…\n` };
              continue;
            }
            const { partialBody, snippet } = formatPartialNote(reloadCheck?.partialText || pollRes?.partialText || "");
            writeLog("web-gemini stalled partial stopped", {
              pageId,
              attempt,
              curPartialLen,
              reloadedLen,
              reloadHasError,
              stalledPartialRounds
            });
            yield {
              kind: "blocked",
              reason: `Google 网页端输出停滞在约 ${curPartialLen} 字长时间不再增长${reloadHasError ? "（刷新后确认页面已报错中断）" : "（刷新后仍无新输出，疑似断流或停止按钮假死）"}，已主动止损释放排队锁。${snippet}`,
              pageId,
              url: reloadCheck?.url || pollRes.url || "",
              partialBody,
              resultFile: packResult?.resultFile || ""
            };
            return;
          }
          if (pollRes?.partialText) {
            const delta = emitSafeDelta(cleanExtractedGeminiBody(pollRes.partialText, setupRes.uploadedNames));
            if (delta) {
              yield { kind: "delta", text: delta };
              lastHeartbeatAt = Date.now();
            }
          }
          if (round === totalRounds && !extendedStreaming && curPartialLen > 0 && lastProgressGrew && extraStreamingRounds > 0) {
            totalRounds += extraStreamingRounds;
            extendedStreaming = true;
          }
          const elapsedSec = Math.round((Date.now() - execStartedAt) / 1000);
          const thoughtSnippet = String(pollRes?.thoughtPreview || "").trim();
          const thoughtNote = thoughtSnippet && thoughtSnippet !== lastThoughtReported
            ? `（${thoughtSnippet.slice(0, 48)}）`
            : "";
          if (thoughtSnippet) lastThoughtReported = thoughtSnippet;
          const statusDetail = curPartialLen > 0
            ? `已生成约 ${curPartialLen} 字${stalledPartialRounds > 0 ? `（停滞 ${stalledPartialRounds} 轮）` : ""}`
            : (pollRes?.thinkingActive ? `深度思考推演中${thoughtNote}` : `正在生成中${thoughtNote}`);
          yield {
            kind: "progress",
            text: `⏳ 网页版 ${actualLabel} 仍在运行（第 ${round}/${totalRounds} 轮 · 已用时 ${elapsedSec} 秒 · ${statusDetail}）…\n`
          };
        }
      } catch (err) {
        if (signal?.aborted) {
          if (!attemptKeepHistory && pageId != null) {
            try {
              await client.runScript(buildClosePageRunCode(pageId), { timeout: 8_000 });
            } catch {}
          }
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        writeLog("web-gemini poll error", msg);
        yield {
          kind: "blocked",
          reason: `等待网页双子星回答时发生异常：${msg}。已保留后台标签页（pageId=${pageId}），你可以直接在 BrowserOS neo 中查看已生成内容。`,
          pageId,
          url: ""
        };
        return;
      }

      if (!done || !finalBody) {
        yield {
          kind: "blocked",
          reason: `网页版 ${actualLabel} 思考时间超过预期（已守候 ${Math.round((Date.now() - execStartedAt) / 1000)} 秒仍未完全结束）。已为你保留 BrowserOS neo 后台标签页（pageId=${pageId}），稍后直接发送 \`/web fetch ${pageId}\` 即可一键把写完的正文拉回当前对话并归档。`,
          pageId,
          url: finalUrl,
          resultFile: packResult?.resultFile || ""
        };
        return;
      }

      const attemptElapsedSec = Math.max(1, Math.round((Date.now() - attemptStartedAt) / 1000));
      const isLongThinkingTier = requestedModel === "carbon" || String(state?.thinking || "").toLowerCase() === "high";
      const refusalWindowSec = isLongThinkingTier ? 900 : 450;
      if (attempt < retryBudget && attemptElapsedSec <= refusalWindowSec && isGenericWebGeminiRefusal(finalBody)) {
        if (!attemptContinueUrl && pageId != null) {
          try {
            await client.runScript(buildClosePageRunCode(pageId), { timeout: 10_000, signal });
          } catch {}
        }
        writeLog("web-gemini refusal detected, retrying once in fresh chat", {
          attempt,
          attemptElapsedSec,
          wasContinue: Boolean(attemptContinueUrl),
          bodyPreview: finalBody.slice(0, 80)
        });
        yield {
          kind: "progress",
          text: attemptContinueUrl
            ? `🔄 检测到原网页续聊返回罐头拒答（耗时 ${attemptElapsedSec} 秒），正在自动脱离老对话并新开干净对话 + 纯文本顾问护栏静默重试一次…\n`
            : `🔄 检测到网页端返回罐头拒答（耗时 ${attemptElapsedSec} 秒），正在自动切换「新对话 + 纯文本分析护栏 + 关闭联网搜索」静默重试一次…\n`
        };
        await sleepWithAbort(refusalRetryDelayMs, signal);
        continue;
      }

      if (
        heliumFallbackEligible &&
        !heliumActive &&
        attempt === retryBudget &&
        attemptElapsedSec <= refusalWindowSec &&
        isGenericWebGeminiRefusal(finalBody)
      ) {
        if (!attemptContinueUrl && !attemptKeepHistory && pageId != null) {
          try {
            await client.runScript(buildClosePageRunCode(pageId), { timeout: 10_000, signal });
          } catch {}
        }
        writeLog("web-gemini soft refusal on high-tier model, falling back to Helium", {
          attempt,
          attemptElapsedSec,
          requestedModel,
          bodyPreview: finalBody.slice(0, 80)
        });
        yield {
          kind: "progress",
          text: "🛟 网页版高阶模型触发软拒答，正在自动降级为网页端可用档位「Helium · 思考 高」做兜底执行…\n"
        };
        heliumActive = true;
        loopMax = retryBudget + 1;
        await sleepWithAbort(refusalRetryDelayMs, signal);
        continue;
      }

      break;
    }
    }

    // Step 5: Close temporary tab cleanly when finalKeepHistory is false
    if (channel === "web" && client && !finalKeepHistory && pageId != null) {
      try {
        await client.runScript(buildClosePageRunCode(pageId), { timeout: 10_000, signal });
      } catch {
        // Non-fatal
      }
    }

    const elapsedSec = Math.max(1, Math.round((Date.now() - execStartedAt) / 1000));
    const isRefusal = isGenericWebGeminiRefusal(finalBody);
    queueOutcome.isRefusal = isRefusal;
    const verdict = !isRefusal && (roleId === "review" || /\bVERDICT\s*[:：]/i.test(finalBody))
      ? extractReviewVerdict(finalBody)
      : "UNKNOWN";
    const qualityReport = evaluateOutputQuality(finalBody, {
      role: roleId,
      includedFiles: packResult?.stats?.includedFiles || packResult?.stats?.includedTopFiles || []
    });
    const savedUrl = finalKeepHistory ? (finalUrl || finalContinueUrl) : "";
    const resultFile = archiveWebGeminiResult({
      resultFile: packResult?.resultFile || "",
      bundleFile: packResult?.bundlePath || "",
      cwd,
      title: path.basename(cwd || "") || promptText.slice(0, 16),
      promptText,
      body: finalBody,
      role: roleId,
      verdict,
      sessionId,
      actualModel: actualLabel,
      actualThinking: finalThinkingLabel,
      webSearch: finalWebSearch,
      keepHistory: finalKeepHistory,
      url: savedUrl,
      elapsedSec,
      packStats: packResult?.stats || null,
      channel,
      extractMethod,
      qualityReport
    });
    const latestUpdated = Boolean(resultFile && !isRefusal);
    const latestIndexFile = latestUpdated ? resolveLatestIndexPath(cwd) : "";
    const qualityHint = qualityReport.status === "INCOMPLETE"
      ? ` · ⚠️ 门禁提醒：${qualityReport.warnings.join("；")}`
      : (qualityReport.status === "WARN" ? ` · 门禁提醒：${qualityReport.warnings[0]}` : "");

    yield {
      kind: "progress",
      text: isRefusal
        ? `⚠️ ${channel === "desktop" ? "桌面端" : "网页版"} ${actualLabel} 返回了疑似短时罐头拒答（耗时 ${elapsedSec} 秒），已跳过覆盖最新方案索引。\n`
        : `✅ ${channel === "desktop" ? "桌面端" : "网页版"} ${actualLabel} 已完成输出（共 ${finalBody.length} 字 · 耗时 ${elapsedSec} 秒${verdict !== "UNKNOWN" ? ` · 判定 ${verdict}` : ""}${extractMethod === "native-copy" ? " · 官方原生 Markdown" : ""}${qualityHint}）${resultFile ? "，已自动归档至本地" : ""}。\n`
    };

    yield {
      kind: "done",
      body: finalBody,
      role: roleId,
      verdict,
      qualityReport,
      extractMethod,
      streamedChars: streamedEmitted.length,
      isRefusal,
      latestUpdated,
      actualLabel,
      url: savedUrl,
      resultFile,
      bundleFile: packResult?.bundlePath || "",
      latestIndexFile,
      elapsedSec,
      waitedSec: queueSlot?.waitedMs ? Math.round(queueSlot.waitedMs / 1000) : 0,
      packStats: packResult?.stats || null,
      channel,
      ...(fallbackReason ? { fallbackReason } : {})
    };
  } finally {
    if (slotGen) {
      try {
        await slotGen.return();
      } catch {
        // Ignore generator return errors
      }
      slotGen = null;
    }
    if (queueSlot) {
      queueSlot.release(queueOutcome);
      queueSlot = null;
    }
  }
}

