import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, execFile, execFileSync } from "node:child_process";
import { getDefaultWebGeminiQueueStatus } from "./web-gemini-runner.js";
import { createLanTransferServer } from "./lan-transfer.js";

export const HOST_OPS_API_PATH = "/api/dsh-go-effort/host-ops";
export const HOST_RELOAD_STREAM_PATH = "/api/dsh-go-effort/host-reload-stream";
export const DEFAULT_RESUME_QUEUE_PATH = path.join(os.homedir(), ".dsh", "cache", "host-ops-resume.json");
export const DEFAULT_AUTO_RESUME_CONFIG_PATH = path.join(os.homedir(), ".dsh", "cache", "host-ops-auto-resume.json");
export const DEFAULT_DISPLAY_SLEEP_CONFIG_PATH = path.join(os.homedir(), ".dsh", "cache", "host-ops-display-sleep.json");

const DEFAULT_APP_PATH = "/Applications/DeepSeek Harness.app";
const DEFAULT_UPDATER_CACHE_DIR = path.join(os.homedir(), "Library", "Caches", "@deepseek-aidsh-desktop-updater");
const DEFAULT_FEED_URL = "https://download.deepseek.com/dsh-desk/feeds/mac-arm64/";
const DEFAULT_CHANNEL = "stable";
const RESTART_COOLDOWN_MS = 15_000;
const DEFAULT_UPDATE_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_DRAIN_POLL_MS = 3_000;
const DEFAULT_DRAIN_QUIET_MS = 3_000;
const DEFAULT_DRAIN_MAX_WAIT_MS = 30 * 60_000;
const DEFAULT_RESUME_TTL_MS = 30 * 60_000;
const DEFAULT_RESUME_BOOT_DELAY_MS = 6_000;
const DEFAULT_RESUME_RETRY_DELAYS_MS = [6_000, 12_000, 18_000];
const DEFAULT_DISPLAY_SLEEP_IDLE_SEC = 45 * 60;
const DEFAULT_DISPLAY_SLEEP_MIN_DISPLAYS = 1;
const DEFAULT_DISPLAY_SLEEP_MODE = "lock"; // "lock" (keep video signal alive, dock/Studio Display safe) | "sleep" (pmset displaysleepnow)
const DEFAULT_DISPLAY_SLEEP_POLL_MS = 30_000;
const DEFAULT_DISPLAY_SLEEP_COOLDOWN_MS = 60_000;
const DEFAULT_DSH_GO_ACTIVITY_TTL_MS = 10 * 60_000;
const HOST_OPS_RESUME_SOURCE_KIND = "plugin:dsh-go-effort-resume";

let dshCreateUserMessage = null;
try {
  const mod = await import("@deepseek-ai/dsh-llm");
  if (typeof mod?.createUserMessage === "function") {
    dshCreateUserMessage = mod.createUserMessage;
  }
} catch {
  // Standalone test environment fallback
}

/**
 * Parse a semver-like version string such as "0.2.2-rc.5" or "0.2.3".
 */
export function parseVersion(raw) {
  const text = String(raw ?? "").trim().replace(/^v/i, "");
  const m = text.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  const prerelease = m[4]
    ? m[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
    raw: text
  };
}

/**
 * Compare two versions. Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) {
    const sa = String(a ?? "").trim();
    const sb = String(b ?? "").trim();
    if (sa === sb) return 0;
    return sa > sb ? 1 : -1;
  }
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x > y ? 1 : -1;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return String(x) > String(y) ? 1 : -1;
  }
  return 0;
}

/**
 * Parse electron-updater stable-mac.yml / latest-mac.yml content.
 */
export function parseUpdaterFeedYaml(yamlText) {
  const text = String(yamlText ?? "");
  if (!text.trim() || /^\s*<!doctype html/i.test(text) || /^\s*<html/i.test(text)) {
    return null;
  }
  const versionMatch = text.match(/^version:\s*['"]?([^\s'"#]+)['"]?/m);
  if (!versionMatch) return null;
  const releaseDateMatch = text.match(/^releaseDate:\s*['"]?([^'"\r\n]+)['"]?/m);
  const sizeMatch = text.match(/^\s*size:\s*(\d+)/m);
  const urlMatch = text.match(/https?:\/\/[^\s'"]+\.(?:zip|dmg)/i);
  return {
    version: versionMatch[1].trim(),
    releaseDate: releaseDateMatch ? releaseDateMatch[1].trim() : null,
    size: sizeMatch ? Number(sizeMatch[1]) : null,
    url: urlMatch ? urlMatch[0].trim() : null
  };
}

/**
 * Parse simple key: value lines from app-update.yml.
 */
export function parseAppUpdateYml(yamlText) {
  const out = {};
  for (const line of String(yamlText ?? "").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*['"]?(.+?)['"]?\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/**
 * Extract version from updater pending filename like deepseek-harness-0.2.2-rc.5-mac-arm64.zip.
 */
export function extractVersionFromFilename(fileName) {
  const cleaned = String(fileName ?? "").replace(/(?:-mac|-darwin|-arm64|-x64|-universal|\.(?:zip|dmg)).*$/i, "");
  const m = cleaned.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/);
  return m ? m[1] : null;
}

const infoPlistVersionCache = new Map();

function extractShortVersionFromPlistText(text) {
  const m = String(text ?? "").match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
  return m && m[1] ? m[1].trim() : null;
}

function readInfoPlistVersionCached(infoPlistPath, { execFileSyncFn = null, allowSubprocess = true } = {}) {
  if (!infoPlistPath || typeof infoPlistPath !== "string") return null;
  let st = null;
  try {
    st = fs.statSync(infoPlistPath);
  } catch {
    infoPlistVersionCache.delete(infoPlistPath);
    return null;
  }

  const hasCustomExec = typeof execFileSyncFn === "function";
  if (!hasCustomExec) {
    const cached = infoPlistVersionCache.get(infoPlistPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.version;
    }
  }

  if (hasCustomExec && allowSubprocess) {
    try {
      const out = execFileSyncFn("defaults", ["read", infoPlistPath, "CFBundleShortVersionString"], {
        encoding: "utf8",
        timeout: 3000
      });
      const trimmed = String(out ?? "").trim();
      if (trimmed) return trimmed;
    } catch {
      // Fall back to direct XML parsing when injected runner fails
    }
  }

  try {
    const xml = fs.readFileSync(infoPlistPath, "utf8");
    const parsed = extractShortVersionFromPlistText(xml);
    if (parsed) {
      if (!hasCustomExec) {
        infoPlistVersionCache.set(infoPlistPath, { mtimeMs: st.mtimeMs, size: st.size, version: parsed });
      }
      return parsed;
    }
  } catch {
    // Fall through to defaults subprocess for unreadable/binary plists
  }

  if (allowSubprocess && !hasCustomExec) {
    try {
      const out = execFileSync("defaults", ["read", infoPlistPath, "CFBundleShortVersionString"], {
        encoding: "utf8",
        timeout: 3000
      });
      const trimmed = String(out ?? "").trim();
      if (trimmed) {
        infoPlistVersionCache.set(infoPlistPath, { mtimeMs: st.mtimeMs, size: st.size, version: trimmed });
        return trimmed;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function clearInfoPlistVersionCache() {
  infoPlistVersionCache.clear();
}

export function readInstalledAppInfo(appPath = DEFAULT_APP_PATH, { execFileSyncFn = null } = {}) {
  let currentVersion = null;
  let feedUrl = DEFAULT_FEED_URL;
  let channel = DEFAULT_CHANNEL;
  let updaterCacheDirName = "@deepseek-aidsh-desktop-updater";

  const infoPlistPath = path.join(appPath, "Contents", "Info.plist");
  currentVersion = readInfoPlistVersionCached(infoPlistPath, { execFileSyncFn, allowSubprocess: true });

  const updateYmlPath = path.join(appPath, "Contents", "Resources", "app-update.yml");
  if (fs.existsSync(updateYmlPath)) {
    try {
      const parsed = parseAppUpdateYml(fs.readFileSync(updateYmlPath, "utf8"));
      if (parsed.url) feedUrl = parsed.url;
      if (parsed.channel) channel = parsed.channel;
      if (parsed.updaterCacheDirName) updaterCacheDirName = parsed.updaterCacheDirName;
    } catch {}
  }

  return {
    appPath,
    installed: fs.existsSync(appPath),
    currentVersion,
    feedUrl,
    channel,
    updaterCacheDirName
  };
}

export function readPendingUpdaterInfo(cacheDir = DEFAULT_UPDATER_CACHE_DIR, currentVersion = null) {
  const pendingInfoPath = path.join(cacheDir, "pending", "update-info.json");
  if (!fs.existsSync(pendingInfoPath)) {
    return { exists: false, fileName: null, version: null, readyToInstall: false };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(pendingInfoPath, "utf8"));
    const fileName = String(raw?.fileName ?? "").trim() || null;
    const filePath = fileName ? path.join(cacheDir, "pending", fileName) : null;
    const fileExists = Boolean(filePath && fs.existsSync(filePath));
    const version = extractVersionFromFilename(fileName);
    const isNewer = Boolean(version && currentVersion && compareVersions(version, currentVersion) > 0);
    return {
      exists: fileExists,
      fileName,
      version,
      readyToInstall: Boolean(fileExists && isNewer)
    };
  } catch {
    return { exists: false, fileName: null, version: null, readyToInstall: false };
  }
}

export async function fetchLatestOfficialUpdate({
  feedUrl = DEFAULT_FEED_URL,
  channel = DEFAULT_CHANNEL,
  timeoutMs = 6000,
  fetchImpl = globalThis.fetch
} = {}) {
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "当前运行环境不支持联网检查" };
  }
  const base = feedUrl.endsWith("/") ? feedUrl : `${feedUrl}/`;
  const candidates = [`${channel}-mac.yml`, "latest-mac.yml"];
  let lastError = "未获取到官方版本清单";

  for (const file of candidates) {
    const targetUrl = `${base}${file}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(targetUrl, {
        method: "GET",
        signal: controller.signal,
        headers: { "user-agent": "DeepSeek-Harness-HostOps/1.0" }
      });
      if (!resp.ok) {
        lastError = `HTTP ${resp.status}`;
        continue;
      }
      const body = await resp.text();
      const parsed = parseUpdaterFeedYaml(body);
      if (parsed?.version) {
        return { ok: true, sourceUrl: targetUrl, ...parsed };
      }
      lastError = "返回内容不是有效的版本清单";
    } catch (err) {
      lastError = err?.name === "AbortError" ? "检查超时" : String(err?.message || err);
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: lastError };
}

function isBusyStatusString(raw) {
  const status = String(raw ?? "").toLowerCase();
  return status === "running" || status === "streaming" || status === "busy" || status === "in_progress";
}

function extractSessionMeta(session, fallbackId = "") {
  const sid = String(session?.id ?? session?.sessionId ?? session?.header?.id ?? fallbackId ?? "").trim();
  const title = String(session?.title ?? session?.header?.title ?? "").trim().slice(0, 80);
  const cwd = String(session?.cwd ?? session?.header?.cwd ?? "").trim();
  return { sessionId: sid, title, cwd };
}

export function countActiveSessions(ctx, excludeSessionId = null, { includeWebGeminiQueue = true } = {}) {
  const exclude = excludeSessionId ? String(excludeSessionId).trim() : "";
  const map = new Map();

  try {
    const sessionsSvc = ctx?.get?.("sessions") ?? ctx?.sessions ?? null;
    let iterable = null;
    if (sessionsSvc) {
      if (typeof sessionsSvc.values === "function") iterable = sessionsSvc.values();
      else if (typeof sessionsSvc.list === "function") iterable = sessionsSvc.list();
      else if (sessionsSvc.sessions && typeof sessionsSvc.sessions.values === "function") {
        iterable = sessionsSvc.sessions.values();
      } else if (Array.isArray(sessionsSvc)) {
        iterable = sessionsSvc;
      }
    }
    if (iterable) {
      for (const s of iterable) {
        if (!s) continue;
        const meta = extractSessionMeta(s);
        if (exclude && meta.sessionId && meta.sessionId === exclude) continue;
        const busy =
          Boolean(s.isRunning || s.running || s.busy || s.streaming || s.activeTurn || s.agent?.isRunning || s.agent?.running) ||
          isBusyStatusString(s.status ?? s.state ?? s.runState ?? s.agent?.status);
        if (busy) {
          const key = meta.sessionId || `unknown-${map.size + 1}`;
          map.set(key, { ...meta, sessionId: key, source: "session" });
        }
      }
    }
  } catch {}

  try {
    const agentsSvc = ctx?.get?.("agents") ?? ctx?.agents ?? null;
    if (agentsSvc && typeof agentsSvc.entries === "function") {
      for (const [k, agent] of agentsSvc.entries()) {
        const sid = String(k ?? agent?.sessionId ?? agent?.session?.id ?? "").trim();
        if (!sid || (exclude && sid === exclude)) continue;
        const busy = Boolean(agent?.isRunning || agent?.running) || isBusyStatusString(agent?.status);
        if (busy && !map.has(sid)) {
          const sess = ctx?.get?.("sessions")?.get?.(sid) ?? ctx?.sessions?.get?.(sid) ?? agent?.session ?? null;
          const meta = extractSessionMeta(sess, sid);
          map.set(sid, { ...meta, sessionId: sid, source: "agent" });
        }
      }
    }
  } catch {}

  let webGeminiBusy = 0;
  if (includeWebGeminiQueue) {
    try {
      const q = getDefaultWebGeminiQueueStatus();
      if (q && (q.active || Number(q.queued || 0) > 0)) {
        webGeminiBusy = (q.active ? 1 : 0) + Number(q.queued || 0);
      }
    } catch {}
  }

  const items = Array.from(map.values());
  const ids = items.map((item) => item.sessionId);
  return {
    count: ids.length + (webGeminiBusy > 0 ? 1 : 0),
    sessionCount: ids.length,
    webGeminiBusy,
    ids,
    items
  };
}

function buildAutoResumePrompt(item) {
  if (item?.waitingApproval) {
    const parts = [
      "[电脑端 DSH 重启自动续跑] 刚才电脑端 DSH 发生了重启，重启前本会话正停在等待用户确认/批准的步骤。",
      "请直接向用户简明说明重启前待确认的事项与当前工作区现状，并重新请示用户确认，绝不擅自跳过确认执行高危或不可逆操作。"
    ];
    if (item?.cwd) {
      parts.push(`（原会话工作目录：${item.cwd}）`);
    }
    return parts.join("\n");
  }
  const parts = [
    "[电脑端 DSH 重启自动续跑] 刚才电脑端 DSH 发生了重启，本会话上一轮任务在重启时被中断。",
    "请按以下要求安全无缝接续：",
    "1. 先只读核对当前工作区已有文件改动、测试或落盘进度，跳过已完成且已生效的步骤，绝不重复执行已完成的写入或外部操作；",
    "2. 接着完成原任务尚未完成的剩余步骤，并在完成后验证汇报；",
    "3. 如果原任务停在等待用户确认/拍板或涉及高危操作，请直接向用户说明现状并请示，不要擅自执行。"
  ];
  if (item?.cwd) {
    parts.push(`（原会话工作目录：${item.cwd}）`);
  }
  return parts.join("\n");
}

export function loadAutoResumeConfig(filePath = DEFAULT_AUTO_RESUME_CONFIG_PATH) {
  const defaults = { enabled: true };
  if (!filePath) return defaults;
  try {
    if (!fs.existsSync(filePath)) return defaults;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return { enabled: raw?.enabled !== false };
  } catch {
    return defaults;
  }
}

export function saveAutoResumeConfig(filePath = DEFAULT_AUTO_RESUME_CONFIG_PATH, cfg = {}) {
  if (!filePath) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const payload = {
      enabled: cfg.enabled !== false,
      updatedAt: new Date().toISOString()
    };
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

function buildResumeUserMessage(text, summary) {
  if (typeof dshCreateUserMessage === "function") {
    try {
      return dshCreateUserMessage({
        content: [{ type: "text", text }],
        source: { kind: HOST_OPS_RESUME_SOURCE_KIND, form: "notice", summary }
      });
    } catch {}
  }
  return {
    id: `host-ops-resume-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: HOST_OPS_RESUME_SOURCE_KIND, form: "notice", summary },
    createdAt: Date.now()
  };
}

async function resolveSessionAgent(ctx, sessionId) {
  let lastError = null;
  try {
    const agents = ctx?.get?.("agents") ?? ctx?.agents ?? null;
    const live = agents?.get?.(sessionId);
    if (live && typeof live.followup === "function") return { agent: live, error: null };
  } catch (err) {
    lastError = String(err?.message || err);
  }
  try {
    const ctrl = ctx?.get?.("sessionController") ?? ctx?.sessionController ?? null;
    if (ctrl && typeof ctrl.resolveAgent === "function") {
      const res = await ctrl.resolveAgent(sessionId);
      if (res && typeof res === "object" && "error" in res && res.error) {
        lastError = String(res.error?.message || res.error);
      }
      const ag = res?.agent ?? res;
      if (ag && typeof ag.followup === "function") return { agent: ag, error: null };
    }
  } catch (err) {
    lastError = String(err?.message || err);
  }
  return { agent: null, error: lastError };
}

export function isShutdownInterruptEvent(event) {
  if (!event || typeof event !== "object") return false;
  const type = String(event.type || "").trim();
  if (type === "turn/end") {
    const reason = event.data?.reason ?? event.reason ?? null;
    if (!reason || typeof reason !== "object") return false;
    const kind = String(reason.kind ?? "").trim().toLowerCase();
    const innerKind = String(reason.reason?.kind ?? "").trim().toLowerCase();
    if (kind === "disposed" || kind === "shutdown" || kind === "process_exit") return true;
    if (kind === "aborted" && (innerKind === "disposed" || innerKind === "shutdown" || innerKind === "process_exit")) {
      return true;
    }
    return false;
  }
  if (type === "agent/error") {
    const err = event.data?.error ?? event.error ?? null;
    const msg = typeof err === "string"
      ? err
      : String(err?.message ?? err?.reason ?? err?.code ?? err?.kind ?? "").trim();
    const lower = msg.toLowerCase();
    return (
      lower.includes("disposed") ||
      lower.includes("shutdown") ||
      lower.includes("aborterror") ||
      lower.includes("initiator scope is disposed")
    );
  }
  return false;
}

export function saveRestartResumeCheckpoint(filePath, payload) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

export function consumeRestartResumeCheckpoint(filePath, { currentBootId = "", now = Date.now(), preserve = false } = {}) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    // A checkpoint written by this boot belongs to the live tracker, not to
    // the previous-process handoff. Leave it intact for the next restart.
    if (currentBootId && raw.prevBootId && raw.prevBootId === currentBootId) return null;
    // 消费即删，确保至多执行一次，彻底杜绝重复循环续跑
    if (!preserve) { try { fs.unlinkSync(filePath); } catch {} }
    if (typeof raw.expiresAt === "number" && now > raw.expiresAt) return null;
    const sessions = Array.isArray(raw.sessions)
      ? raw.sessions.filter((s) => s && typeof s.sessionId === "string" && s.sessionId && !s.sessionId.startsWith("unknown"))
      : [];
    if (sessions.length === 0) return null;
    return { ...raw, sessions };
  } catch {
    try {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {}
    return null;
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function escapeAppleScriptString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function isAllowedHostOpsOrigin(req) {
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

function execFileText(file, args, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: "utf8", timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(String(stderr || err.message || err).trim()));
        return;
      }
      resolve(String(stdout ?? ""));
    });
  });
}

export function normalizeDisplaySleepMode(rawMode) {
  const s = String(rawMode ?? "").trim().toLowerCase();
  if (s === "sleep" || s === "displaysleep" || s === "pmset") return "sleep";
  return "lock";
}

export function loadDisplaySleepConfig(filePath = DEFAULT_DISPLAY_SLEEP_CONFIG_PATH) {
  const defaults = {
    enabled: true,
    idleThresholdSec: DEFAULT_DISPLAY_SLEEP_IDLE_SEC,
    minDisplayCount: DEFAULT_DISPLAY_SLEEP_MIN_DISPLAYS,
    mode: DEFAULT_DISPLAY_SLEEP_MODE
  };
  if (!filePath) return defaults;
  try {
    if (!fs.existsSync(filePath)) return defaults;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const idle = Number(raw?.idleThresholdSec);
    const minDisplays = Number(raw?.minDisplayCount);
    return {
      enabled: raw?.enabled !== false,
      idleThresholdSec: Number.isFinite(idle) && idle >= 0 ? Math.round(idle) : defaults.idleThresholdSec,
      minDisplayCount: Number.isFinite(minDisplays) && minDisplays >= 1 ? Math.round(minDisplays) : defaults.minDisplayCount,
      mode: raw?.mode ? normalizeDisplaySleepMode(raw.mode) : defaults.mode
    };
  } catch {
    return defaults;
  }
}

export function saveDisplaySleepConfig(filePath = DEFAULT_DISPLAY_SLEEP_CONFIG_PATH, cfg = {}) {
  if (!filePath) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const payload = {
      enabled: cfg.enabled !== false,
      idleThresholdSec: Number.isFinite(Number(cfg.idleThresholdSec))
        ? Math.max(0, Math.round(Number(cfg.idleThresholdSec)))
        : DEFAULT_DISPLAY_SLEEP_IDLE_SEC,
      minDisplayCount: Number.isFinite(Number(cfg.minDisplayCount))
        ? Math.max(1, Math.round(Number(cfg.minDisplayCount)))
        : DEFAULT_DISPLAY_SLEEP_MIN_DISPLAYS,
      mode: normalizeDisplaySleepMode(cfg.mode || DEFAULT_DISPLAY_SLEEP_MODE),
      updatedAt: new Date().toISOString()
    };
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

export async function probeMacDisplayState() {
  if (process.platform !== "darwin") {
    return { ok: false, count: 0, anyAwake: false, screenLocked: false, displays: [], error: "unsupported_platform" };
  }
  const jxa = [
    'ObjC.import("Foundation");',
    'ObjC.import("AppKit");',
    'ObjC.import("CoreGraphics");',
    "const screens = $.NSScreen.screens;",
    "const n = Number(screens.count);",
    "const list = [];",
    "for (let i = 0; i < n; i++) {",
    "  const s = screens.objectAtIndex(i);",
    '  const did = Number(s.deviceDescription.objectForKey($("NSScreenNumber")).unsignedIntValue);',
    "  list.push({",
    "    id: did,",
    '    name: String(ObjC.unwrap(s.localizedName) || ""),',
    "    asleep: Boolean($.CGDisplayIsAsleep(did)),",
    "    builtin: Boolean($.CGDisplayIsBuiltin(did)),",
    "    main: Boolean($.CGDisplayIsMain(did))",
    "  });",
    "}",
    "let screenLocked = false;",
    "try {",
    "  const rawSession = $.CGSessionCopyCurrentDictionary();",
    "  if (rawSession) {",
    "    const sessionDict = ObjC.deepUnwrap(ObjC.castRefToObject(rawSession));",
    "    screenLocked = Boolean(sessionDict && sessionDict.CGSSessionScreenIsLocked);",
    "  }",
    "} catch {}",
    "JSON.stringify({ count: n, anyAwake: list.some(x => !x.asleep), screenLocked, displays: list });"
  ].join("\n");
  try {
    const out = await execFileText("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa], 4000);
    const parsed = JSON.parse(out.trim());
    const displays = Array.isArray(parsed?.displays) ? parsed.displays : [];
    const count = Number.isFinite(Number(parsed?.count)) ? Number(parsed.count) : displays.length;
    const anyAwake = typeof parsed?.anyAwake === "boolean" ? parsed.anyAwake : displays.some((d) => !d.asleep);
    const screenLocked = Boolean(parsed?.screenLocked);
    return { ok: true, count, anyAwake, screenLocked, displays };
  } catch (err) {
    return { ok: false, count: 0, anyAwake: false, screenLocked: false, displays: [], error: String(err?.message || err) };
  }
}

export async function probeMacHidIdleSec() {
  if (process.platform !== "darwin") return null;
  try {
    const out = await execFileText("/usr/sbin/ioreg", ["-c", "IOHIDSystem"], 3000);
    const m = out.match(/"HIDIdleTime"\s*=\s*(\d+)/);
    if (!m) return null;
    const ns = Number(m[1]);
    return Number.isFinite(ns) && ns >= 0 ? ns / 1e9 : null;
  } catch {
    return null;
  }
}

export async function probeMacRemoteDesktopActive() {
  if (process.platform !== "darwin") return { active: false, reason: null };
  try {
    const out = await execFileText("/usr/bin/pmset", ["-g", "assertions"], 3000);
    if (/UURemoteServer.*UURemote Disable Display Sleep/i.test(out)) {
      return { active: true, reason: "UURemote" };
    }
    if (/(?:screensharingd|AppleVNCServer|RustDesk|DeskIn|ToDesk).*(?:PreventUserIdleDisplaySleep|NoDisplaySleepAssertion)/i.test(out)) {
      return { active: true, reason: "RemoteDesktop" };
    }
    return { active: false, reason: null };
  } catch {
    return { active: false, reason: null };
  }
}

export async function triggerMacDisplayWakeNow() {
  if (process.platform !== "darwin") {
    return { ok: false, action: "wake-display", message: "仅支持 macOS 宿主机亮屏唤醒。" };
  }
  try {
    await execFileText("/usr/bin/caffeinate", ["-u", "-t", "2"], 4000);
    return { ok: true, action: "wake-display", message: "已唤醒电脑屏幕亮屏。" };
  } catch (err) {
    return { ok: false, action: "wake-display", message: `唤醒屏幕失败：${String(err?.message || err)}` };
  }
}

export async function triggerMacScreenLockNow() {
  if (process.platform !== "darwin") {
    return { ok: false, mode: "lock", message: "仅支持 macOS 宿主机锁屏。" };
  }
  try {
    await execFileText(
      "/usr/bin/python3",
      [
        "-c",
        'import ctypes; ctypes.CDLL("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login").SACLockScreenImmediate()'
      ],
      4000
    );
    return {
      ok: true,
      mode: "lock",
      message: "已锁屏（不断显示器视频信号，扩展坞与后台任务保持在线，回来敲键盘秒亮）。"
    };
  } catch (primaryErr) {
    try {
      await execFileText(
        "/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession",
        ["-suspend"],
        4000
      );
      return {
        ok: true,
        mode: "lock",
        message: "已锁屏（不断显示器视频信号，扩展坞与后台任务保持在线，回来敲键盘秒亮）。"
      };
    } catch (fallbackErr) {
      return {
        ok: false,
        mode: "lock",
        message: `锁屏指令执行失败：${String(primaryErr?.message || primaryErr)} / ${String(fallbackErr?.message || fallbackErr)}`
      };
    }
  }
}

export async function triggerMacDisplaySleepNow({ mode = DEFAULT_DISPLAY_SLEEP_MODE } = {}) {
  const normalized = normalizeDisplaySleepMode(mode);
  if (normalized === "lock") {
    return triggerMacScreenLockNow();
  }
  if (process.platform !== "darwin") {
    return { ok: false, mode: "sleep", message: "仅支持 macOS 宿主机息屏。" };
  }
  try {
    await execFileText("/usr/bin/pmset", ["displaysleepnow"], 4000);
    return { ok: true, mode: "sleep", message: "已将电脑屏幕息屏（后台任务与网络继续运行）。" };
  } catch (err) {
    return { ok: false, mode: "sleep", message: `息屏指令执行失败：${String(err?.message || err)}` };
  }
}

/**
 * Resolve the exact main Electron application PID (excluding helper/MCP child processes
 * such as `DeepSeek Harness .../mcp-sanitize.mjs`).
 */
export function resolveMainAppPid({ appPath = DEFAULT_APP_PATH, appName = "DeepSeek Harness", ppid = process.ppid } = {}) {
  if (process.platform !== "darwin") return null;
  const exactBin = `${String(appPath ?? DEFAULT_APP_PATH).replace(/\/+$/, "")}/Contents/MacOS/${String(appName ?? "DeepSeek Harness").trim()}`;
  try {
    // With a C locale macOS ps escapes non-ASCII bytes in application paths.
    const out = execFileSync("/bin/ps", ["-eo", "pid=,args="], {
      encoding: "utf8", timeout: 2500, env: { ...process.env, LC_ALL: "en_US.UTF-8" }
    });
    const candidates = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const args = m[2];
      if (args === exactBin) {
        candidates.push(pid);
      }
    }
    if (candidates.length === 0) return null;
    if (ppid && candidates.includes(Number(ppid))) return Number(ppid);
    return candidates[0];
  } catch {
    return null;
  }
}

// macOS open passes its environment on to the application, including on -n.
// The DSH plugin runs inside an Electron Node child. Its runtime mode and IPC
// channel belong to that child only, never to a new desktop application.
function desktopRestartEnvironment() {
  const env = { ...process.env };
  for (const key of [
    "ELECTRON_RUN_AS_NODE", "ELECTRON_NO_ASAR", "NODE_CHANNEL_FD",
    "NODE_CHANNEL_SERIALIZATION_MODE", "NODE_UNIQUE_ID", "DSH_CLIENT_VERSION"
  ]) delete env[key];
  return env;
}

/**
 * Build a detached shell script that gracefully quits DeepSeek Harness and
 * reliably relaunches it (without confusing MCP/Electron-as-Node child processes
 * for the main app process).
 */
export function buildDetachedRestartScript({
  appPath = DEFAULT_APP_PATH,
  appName = "DeepSeek Harness",
  mainPid = null,
  delaySec = 1,
  quitWaitHalfSecs = 16,
  relaunchPauseSec = 1.5,
  verifyDelaySec = 5
} = {}) {
  const rawAppPath = String(appPath ?? "").trim();
  if (!rawAppPath || rawAppPath.startsWith("-") || /[\0\r\n]/.test(rawAppPath)) {
    throw new Error("非法的重启应用路径");
  }
  const rawAppName = String(appName ?? "").trim();
  if (!rawAppName || rawAppName.startsWith("-") || /[\0\r\n]/.test(rawAppName)) {
    throw new Error("非法的重启应用名称");
  }
  const safeMainPid = Number.isInteger(Number(mainPid)) && Number(mainPid) > 1 ? Number(mainPid) : null;
  const safeDelay = Math.min(60, Math.max(0.1, Number.isFinite(Number(delaySec)) ? Number(delaySec) : 1));
  const safeQuitWait = Math.min(120, Math.max(1, Math.round(Number.isFinite(Number(quitWaitHalfSecs)) ? Number(quitWaitHalfSecs) : 16)));
  const safeRelaunchPause = Math.min(60, Math.max(0.1, Number.isFinite(Number(relaunchPauseSec)) ? Number(relaunchPauseSec) : 1.5));
  const safeVerifyDelay = Math.min(60, Math.max(0.1, Number.isFinite(Number(verifyDelaySec)) ? Number(verifyDelaySec) : 5));
  const exactBin = `${rawAppPath.replace(/\/+$/, "")}/Contents/MacOS/${rawAppName}`;
  const qPath = shellQuote(rawAppPath);
  const qExactBin = shellQuote(exactBin);
  const appleScriptName = escapeAppleScriptString(rawAppName);
  return [
    `EXACT_BIN=${qExactBin}`,
    `[ -x /usr/bin/open ] && [ -f "$EXACT_BIN" ] && [ -x "$EXACT_BIN" ] || exit 1`,
    `find_main_pids() { LC_ALL=en_US.UTF-8 /bin/ps -eo pid=,args= | /usr/bin/awk -v bin="$EXACT_BIN" '{ pid=$1; sub(/^[[:space:]]*[0-9]+[[:space:]]+/, ""); if ($0 == bin) print pid }'; }`,
    `sleep ${safeDelay}`,
    safeMainPid
      ? `TARGET_PIDS="${safeMainPid}"`
      : `TARGET_PIDS="$(find_main_pids)"`,
    `osascript -e ${shellQuote(`tell application "${appleScriptName}" to quit`)} >/dev/null 2>&1 || true`,
    `for p in $TARGET_PIDS; do kill -TERM "$p" >/dev/null 2>&1 || true; done`,
    `i=0`,
    `while [ "$i" -lt ${safeQuitWait} ]; do`,
    `  ALIVE=""`,
    `  for p in $TARGET_PIDS; do`,
    `    if kill -0 "$p" >/dev/null 2>&1; then ALIVE="1"; fi`,
    `  done`,
    `  [ -z "$ALIVE" ] && break`,
    `  sleep 0.5`,
    `  i=$((i+1))`,
    `done`,
    `for p in $TARGET_PIDS; do`,
    `  if kill -0 "$p" >/dev/null 2>&1; then`,
    `    kill -KILL "$p" >/dev/null 2>&1 || true`,
    `  fi`,
    `done`,
    `sleep ${safeRelaunchPause}`,
    `/usr/bin/open -g -a ${qPath} >/dev/null 2>&1 || /usr/bin/logger -t dsh-host "Desktop launch request failed"`,
    `sleep ${safeVerifyDelay}`,
    `if [ -z "$(find_main_pids)" ]; then`,
    `  /usr/bin/open -g -n -a ${qPath} >/dev/null 2>&1 || /usr/bin/logger -t dsh-host "Desktop retry request failed"`,
    `  sleep ${safeVerifyDelay}`,
    `  if [ -z "$(find_main_pids)" ]; then`,
    `    /usr/bin/logger -t dsh-host "Desktop main process missing after two launch attempts"`,
    `    exit 1`,
    `  fi`,
    `fi`
  ].join("\n");
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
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
      total += buf.length;
      if (total > maxBytes) {
        fail("Request body too large", 413);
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
      } catch (err) {
        fail(`Invalid JSON: ${err.message}`, 400);
      }
    });
    req.on("error", (err) => fail(err instanceof Error ? err.message : "Read failed", 400));
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store"
  });
  res.end(body);
}

// A controller is recreated during plugin reloads, the desktop process is not.
const PROCESS_BOOT_ID_KEY = Symbol.for("dsh-go-effort.host-ops.processBootId");
function getProcessBootId() {
  if (!process[PROCESS_BOOT_ID_KEY]) {
    Object.defineProperty(process, PROCESS_BOOT_ID_KEY, { value: crypto.randomBytes(12).toString("hex") });
  }
  return process[PROCESS_BOOT_ID_KEY];
}

function readCurrentVersionNoSubprocess(appPath = DEFAULT_APP_PATH) {
  if (!appPath || typeof appPath !== "string") return null;
  const infoPlistPath = path.join(appPath, "Contents", "Info.plist");
  return readInfoPlistVersionCached(infoPlistPath, { allowSubprocess: false });
}

export function createHostOpsController({
  ctx = null,
  writeLog = () => {},
  appPath = DEFAULT_APP_PATH,
  cacheDir = null,
  resumeQueuePath = DEFAULT_RESUME_QUEUE_PATH,
  autoResumeConfigPath = DEFAULT_AUTO_RESUME_CONFIG_PATH,
  displaySleepConfigPath = DEFAULT_DISPLAY_SLEEP_CONFIG_PATH,
  spawnImpl = spawn,
  fetchImpl = globalThis.fetch,
  nowFn = () => Date.now(),
  drainPollMs = DEFAULT_DRAIN_POLL_MS,
  drainQuietMs = DEFAULT_DRAIN_QUIET_MS,
  drainMaxWaitMs = DEFAULT_DRAIN_MAX_WAIT_MS,
  resumeBootDelayMs = DEFAULT_RESUME_BOOT_DELAY_MS,
  resumeRetryDelaysMs = DEFAULT_RESUME_RETRY_DELAYS_MS,
  resumeTtlMs = DEFAULT_RESUME_TTL_MS,
  includeWebGeminiQueue = true,
  displaySleepPollMs = DEFAULT_DISPLAY_SLEEP_POLL_MS,
  displaySleepCooldownMs = DEFAULT_DISPLAY_SLEEP_COOLDOWN_MS,
  dshGoActivityTtlMs = DEFAULT_DSH_GO_ACTIVITY_TTL_MS,
  probeDisplayStateFn = probeMacDisplayState,
  probeHidIdleSecFn = probeMacHidIdleSec,
  probeRemoteDesktopActiveFn = probeMacRemoteDesktopActive,
  sleepDisplaysFn = triggerMacDisplaySleepNow,
  wakeDisplaysFn = triggerMacDisplayWakeNow,
  resolveMainAppPidFn = resolveMainAppPid
} = {}) {
  const bootId = crypto.randomBytes(6).toString("hex");
  const processBootId = getProcessBootId();
  const startedAtMs = nowFn();
  const reloadClients = new Map();
  const lanTransfer = createLanTransferServer();
  let reloadSeq = 0;
  let lastRestartTriggeredAt = 0;
  let lastUpdateCache = null;
  let lastUpdateCachedAt = 0;
  let inFlightUpdateCheck = null;
  let pendingRestart = null; // { requestedAt, excludeSessionId, maxWaitMs, quietSinceMs, timer, offEvent, lastActive }
  let lastResumeReport = null;
  let resumeBootTimer = null;
  let autoResumeCfg = loadAutoResumeConfig(autoResumeConfigPath);
  const liveActiveSessions = new Map(); // sessionId -> { sessionId, title, cwd, startedAt, waitingApproval }
  let pendingBootResumePayload = null;
  let resumeRunInFlight = null;
  let bootResumeAttempt = 0;
  let offLiveSessionTracker = null;
  let shuttingDown = false;
  let disposed = false;

  const markShuttingDown = () => {
    shuttingDown = true;
  };
  const shutdownSignals = ["SIGTERM", "SIGINT", "disconnect"];
  if (resumeQueuePath && typeof process?.on === "function") {
    for (const sig of shutdownSignals) {
      try {
        process.on(sig, markShuttingDown);
      } catch {}
    }
  }

  // Display guard / auto-fallback state (45m idle + remote-desktop aware)
  let displaySleepCfg = loadDisplaySleepConfig(displaySleepConfigPath);
  let activeDshGoSessions = 0;
  let lastDshGoActivityAt = 0;
  let lastDisplaySleepAt = 0;
  let lastDisplaySleepReason = null;
  let lastDisplayProbe = null;
  let lastHidIdleSec = null;
  let lastRemoteDesktop = { active: false, reason: null };
  let displaySleepEvalPromise = null;
  let displaySleepTimer = null;

  function resolveCacheDir(appInfo) {
    if (cacheDir) return cacheDir;
    return path.join(os.homedir(), "Library", "Caches", appInfo.updaterCacheDirName || "@deepseek-aidsh-desktop-updater");
  }

  function clearPendingRestartState() {
    if (!pendingRestart) return;
    if (pendingRestart.timer) clearInterval(pendingRestart.timer);
    if (typeof pendingRestart.offEvent === "function") {
      try {
        pendingRestart.offEvent();
      } catch {}
    }
    pendingRestart = null;
  }

  function getPendingRestartSnapshot(now = nowFn()) {
    if (!pendingRestart) {
      return {
        active: false,
        requestedAt: null,
        waitedSec: 0,
        remainingActiveCount: 0,
        activeIds: [],
        maxWaitSec: Math.floor(drainMaxWaitMs / 1000)
      };
    }
    const active = countActiveSessions(ctx, pendingRestart.excludeSessionId, { includeWebGeminiQueue });
    pendingRestart.lastActive = active;
    return {
      active: true,
      requestedAt: new Date(pendingRestart.requestedAt).toISOString(),
      waitedSec: Math.max(0, Math.floor((now - pendingRestart.requestedAt) / 1000)),
      remainingActiveCount: active.count,
      activeIds: active.ids,
      maxWaitSec: Math.floor(pendingRestart.maxWaitMs / 1000)
    };
  }

  function executeRestartNow({ force = false, excludeSessionId = null, dryRun = false, autoResume = true } = {}) {
    const now = nowFn();
    const activeSessions = countActiveSessions(ctx, excludeSessionId, { includeWebGeminiQueue });
    let savedResumeCount = 0;

    if (!dryRun && autoResume && autoResumeCfg.enabled && resumeQueuePath) {
      const mergedMap = new Map();
      for (const item of liveActiveSessions.values()) {
        if (excludeSessionId && item.sessionId === String(excludeSessionId).trim()) continue;
        mergedMap.set(item.sessionId, {
          sessionId: item.sessionId,
          title: item.title || "",
          cwd: item.cwd || "",
          waitingApproval: Boolean(item.waitingApproval)
        });
      }
      for (const item of activeSessions.items) {
        if (!item?.sessionId || item.sessionId.startsWith("unknown")) continue;
        if (!mergedMap.has(item.sessionId)) {
          mergedMap.set(item.sessionId, {
            sessionId: item.sessionId,
            title: item.title || "",
            cwd: item.cwd || "",
            waitingApproval: false
          });
        }
      }
      const sessionsToSave = Array.from(mergedMap.values());
      if (sessionsToSave.length > 0) {
        const checkpoint = {
          version: 2,
          source: "explicit-restart",
          prevBootId: bootId,
          createdAt: now,
          expiresAt: now + resumeTtlMs,
          sessions: sessionsToSave
        };
        if (saveRestartResumeCheckpoint(resumeQueuePath, checkpoint)) {
          savedResumeCount = checkpoint.sessions.length;
          writeLog("host-ops: saved auto-resume checkpoint before restart", {
            count: savedResumeCount,
            ids: checkpoint.sessions.map((s) => s.sessionId)
          });
        }
      }
    }

    const mainPid = typeof resolveMainAppPidFn === "function" ? resolveMainAppPidFn({ appPath }) : null;
    const script = buildDetachedRestartScript({ appPath, mainPid });
    if (!dryRun) {
      shuttingDown = true;
      lastRestartTriggeredAt = now;
      clearPendingRestartState();
      const child = spawnImpl("/bin/sh", ["-c", script], {
        detached: true,
        stdio: "ignore",
        env: desktopRestartEnvironment()
      });
      child?.unref?.();
    }
    writeLog("host-ops: restart scheduled", {
      force,
      dryRun,
      bootId,
      activeCount: activeSessions.count,
      savedResumeCount
    });
    const resumeHint = savedResumeCount > 0
      ? `（已为 ${savedResumeCount} 个在途对话保存断点，重启醒来后将自动续跑）`
      : "";
    return {
      ok: true,
      action: "restart",
      scheduled: true,
      dryRun,
      bootId,
      savedResumeCount,
      script: dryRun ? script : undefined,
      message: `已安排电脑端安全重启${resumeHint}，连接会短暂断开约 10～20 秒，请稍候自动重连。`
    };
  }

  function evaluateDrainTick() {
    if (!pendingRestart || disposed) return;
    const now = nowFn();
    if (now - pendingRestart.requestedAt >= pendingRestart.maxWaitMs) {
      writeLog("host-ops: pending drain restart timed out; cancelled without interrupting active tasks", {
        waitedMs: now - pendingRestart.requestedAt
      });
      clearPendingRestartState();
      return;
    }

    const active = countActiveSessions(ctx, pendingRestart.excludeSessionId, { includeWebGeminiQueue });
    pendingRestart.lastActive = active;
    if (active.count > 0) {
      pendingRestart.quietSinceMs = null;
      return;
    }

    if (pendingRestart.quietSinceMs === null) {
      pendingRestart.quietSinceMs = now;
      if (drainQuietMs > 0) return;
    }

    if (now - pendingRestart.quietSinceMs >= drainQuietMs) {
      const exId = pendingRestart.excludeSessionId;
      writeLog("host-ops: all active tasks drained cleanly; executing deferred restart");
      executeRestartNow({ force: false, excludeSessionId: exId, dryRun: false, autoResume: false });
    }
  }

  function scheduleDrainRestart({ excludeSessionId = null, maxWaitMs = drainMaxWaitMs } = {}) {
    const now = nowFn();
    const active = countActiveSessions(ctx, excludeSessionId, { includeWebGeminiQueue });
    if (active.count === 0) {
      return executeRestartNow({ force: false, excludeSessionId, dryRun: false, autoResume: false });
    }
    if (pendingRestart) {
      return {
        ok: true,
        action: "restart",
        queued: true,
        alreadyQueued: true,
        bootId,
        activeSessions: active,
        pendingRestart: getPendingRestartSnapshot(now),
        message: `已在排队等待空闲后自动重启（当前剩余 ${active.count} 个在途任务，完成后将自动重启，可发 /dsh-host cancel 取消）。`
      };
    }

    let offEvent = null;
    if (typeof ctx?.on === "function") {
      try {
        offEvent = ctx.on("session/event", (_sid, event) => {
          if (event?.type === "turn/end") {
            evaluateDrainTick();
          }
        });
      } catch {}
    }

    const timer = setInterval(() => evaluateDrainTick(), Math.max(50, drainPollMs));
    timer.unref?.();

    pendingRestart = {
      requestedAt: now,
      excludeSessionId,
      maxWaitMs,
      quietSinceMs: null,
      timer,
      offEvent,
      lastActive: active
    };
    writeLog("host-ops: drain restart queued", {
      activeCount: active.count,
      activeIds: active.ids,
      maxWaitMs
    });
    return {
      ok: true,
      action: "restart",
      queued: true,
      bootId,
      activeSessions: active,
      pendingRestart: getPendingRestartSnapshot(now),
      message: `已开启「不打断排队重启」：当前有 ${active.count} 个在途任务，等全部自然收尾并稳定空闲后将自动重启（期间绝不中断任何任务，随时可发 /dsh-host cancel 取消）。`
    };
  }

  function cancelPendingRestart() {
    if (!pendingRestart) {
      return {
        ok: true,
        action: "cancel-restart",
        cancelled: false,
        message: "当前没有正在排队的重启计划。"
      };
    }
    clearPendingRestartState();
    writeLog("host-ops: pending drain restart cancelled by user");
    return {
      ok: true,
      action: "cancel-restart",
      cancelled: true,
      message: "已取消排队的自动重启计划，电脑端将继续保持运行。"
    };
  }

  function persistLiveActiveSessions() {
    if (!resumeQueuePath || disposed) return;
    const pending = pendingBootResumePayload?.sessions || [];
    if (!autoResumeCfg.enabled || (liveActiveSessions.size === 0 && pending.length === 0)) {
      try {
        if (fs.existsSync(resumeQueuePath)) {
          const raw = JSON.parse(fs.readFileSync(resumeQueuePath, "utf8"));
          if (!raw?.prevBootId || raw.prevBootId === bootId) {
            fs.unlinkSync(resumeQueuePath);
          }
        }
      } catch {}
      return;
    }
    const now = nowFn();
    const merged = new Map(pending.map((item) => [item.sessionId, item]));
    for (const item of liveActiveSessions.values()) {
      const previous = merged.get(item.sessionId);
      merged.set(item.sessionId, previous?.deliveryState === "unknown" ? { ...item, ...previous } : item);
    }
    const sessions = Array.from(merged.values()).map((item) => ({
      sessionId: item.sessionId,
      title: item.title || "",
      cwd: item.cwd || "",
      waitingApproval: Boolean(item.waitingApproval || item.pendingApprovalIds?.length),
      ...(item.pendingApprovalIds?.length ? { pendingApprovalIds: item.pendingApprovalIds } : {}),
      ...(item.deliveryState === "unknown" ? { deliveryState: "unknown" } : {})
    }));
    saveRestartResumeCheckpoint(resumeQueuePath, {
      version: 2,
      source: "live-tracker",
      prevBootId: bootId,
      createdAt: now,
      expiresAt: now + resumeTtlMs,
      sessions
    });
  }

  function handleLiveSessionEvent(sessionOrId, event) {
    if (disposed || !event || typeof event !== "object") return;
    const type = String(event.type || "").trim();
    if (!type) return;
    let sessionId = "";
    let sessionObj = null;
    if (typeof sessionOrId === "string" || typeof sessionOrId === "number") {
      sessionId = String(sessionOrId).trim();
    } else if (sessionOrId && typeof sessionOrId === "object") {
      sessionObj = sessionOrId;
      sessionId = String(sessionOrId.header?.id ?? sessionOrId.id ?? sessionOrId.sessionId ?? "").trim();
    }
    if (!sessionId || sessionId.startsWith("unknown")) return;

    if (type === "turn/start" || type === "tool/call") {
      const existing = liveActiveSessions.get(sessionId);
      const meta = sessionObj
        ? extractSessionMeta(sessionObj, sessionId)
        : existing || { sessionId, title: "", cwd: "" };
      const next = {
        sessionId,
        title: meta.title || existing?.title || "",
        cwd: meta.cwd || existing?.cwd || "",
        startedAt: existing?.startedAt || nowFn(),
        waitingApproval: Boolean(existing?.pendingApprovalIds?.length),
        pendingApprovalIds: existing?.pendingApprovalIds || []
      };
      const changed =
        !existing ||
        existing.waitingApproval !== next.waitingApproval ||
        existing.title !== next.title ||
        existing.cwd !== next.cwd;
      liveActiveSessions.set(sessionId, next);
      if (changed) persistLiveActiveSessions();
      return;
    }

    if (type === "approval/asked") {
      const existing = liveActiveSessions.get(sessionId);
      const meta = sessionObj
        ? extractSessionMeta(sessionObj, sessionId)
        : existing || { sessionId, title: "", cwd: "" };
      liveActiveSessions.set(sessionId, {
        sessionId,
        title: meta.title || existing?.title || "",
        cwd: meta.cwd || existing?.cwd || "",
        startedAt: existing?.startedAt || nowFn(),
        waitingApproval: true,
        pendingApprovalIds: [...new Set([...(existing?.pendingApprovalIds || []), String(event.data?.callId ?? event.callId ?? event.data?.requestId ?? event.requestId ?? `unknown:${nowFn()}`)])]
      });
      persistLiveActiveSessions();
      return;
    }

    if (type === "tool/result") {
      const existing = liveActiveSessions.get(sessionId);
      if (existing && existing.waitingApproval) {
        const callId = event.data?.callId ?? event.callId ?? event.data?.requestId ?? event.requestId;
        existing.pendingApprovalIds = (existing.pendingApprovalIds || []).filter((id) => callId ? id !== String(callId) : !id.startsWith("unknown:"));
        existing.waitingApproval = existing.pendingApprovalIds.length > 0;
        persistLiveActiveSessions();
      }
      return;
    }

    if (type === "turn/end" || type === "agent/error" || type === "session/deleted") {
      if (type !== "session/deleted" && (shuttingDown || isShutdownInterruptEvent(event))) {
        writeLog("host-ops: preserved active resume checkpoint during shutdown interrupt", {
          sessionId,
          type,
          shuttingDown
        });
        return;
      }
      if (liveActiveSessions.delete(sessionId)) {
        persistLiveActiveSessions();
      }
      if (pendingBootResumePayload?.sessions) {
        pendingBootResumePayload.sessions = pendingBootResumePayload.sessions.filter((item) => item.sessionId !== sessionId);
        persistLiveActiveSessions();
      }
    }
  }

  function getAutoResumeStatus() {
    return {
      enabled: Boolean(autoResumeCfg.enabled),
      trackedActiveCount: liveActiveSessions.size,
      trackedIds: Array.from(liveActiveSessions.keys()),
      pendingRetryCount: pendingBootResumePayload?.sessions?.length || 0,
      lastResumeReport
    };
  }

  function setAutoResumeEnabled(enabled) {
    const nextEnabled = Boolean(enabled);
    autoResumeCfg = { enabled: nextEnabled };
    saveAutoResumeConfig(autoResumeConfigPath, autoResumeCfg);
    persistLiveActiveSessions();
    writeLog("host-ops: auto-resume config updated", autoResumeCfg);
    return {
      ok: true,
      action: "auto-resume",
      autoResume: getAutoResumeStatus(),
      message: nextEnabled
        ? "已开启「全场景重启自动续跑」（无论手动重启、更新重启还是异常退出，醒来后都会自动接回未完成的对话）。"
        : "已关闭「重启自动续跑」，重启后不再自动向中断对话发送续跑指令。"
    };
  }

  // 在挂载本代实时追踪之前，先认领上一代进程遗留的断点文件，防止启动瞬间被覆盖
  if (resumeQueuePath && resumeBootDelayMs >= 0) {
    const claimed = consumeRestartResumeCheckpoint(resumeQueuePath, {
      currentBootId: bootId,
      now: nowFn(),
      preserve: true
    });
    if (claimed) {
      pendingBootResumePayload = claimed;
      // Claim into memory but keep a durable copy until delivery is confirmed;
      // a crash during the default six-second startup window must not lose it.
      saveRestartResumeCheckpoint(resumeQueuePath, { ...claimed, prevBootId: bootId });
      writeLog("host-ops: claimed previous boot resume checkpoint", {
        prevBootId: claimed.prevBootId || null,
        source: claimed.source || "unknown",
        count: claimed.sessions.length,
        ids: claimed.sessions.map((s) => s.sessionId)
      });
    }
  }

  // 实时追踪本代所有在途会话（覆盖 Cmd+Q / 菜单重启 / 更新重启 / DSH Go 重启 / 闪退）
  if (typeof ctx?.on === "function") {
    try {
      offLiveSessionTracker = ctx.on("session/event", (sessionOrId, event) => {
        handleLiveSessionEvent(sessionOrId, event);
      });
    } catch {}
  }

  async function runPendingAutoResume() {
    if (resumeRunInFlight) return resumeRunInFlight;
    resumeRunInFlight = runPendingAutoResumeOnce();
    try { return await resumeRunInFlight; } finally { resumeRunInFlight = null; }
  }

  async function runPendingAutoResumeOnce() {
    if (disposed || !resumeQueuePath) return null;
    let payload = pendingBootResumePayload;
    if (!payload) {
      payload = consumeRestartResumeCheckpoint(resumeQueuePath, {
        currentBootId: bootId,
        now: nowFn()
      });
    }
    if (!payload || !Array.isArray(payload.sessions) || payload.sessions.length === 0) {
      pendingBootResumePayload = null;
      return null;
    }

    if (!autoResumeCfg.enabled) {
      pendingBootResumePayload = null;
      lastResumeReport = {
        at: new Date(nowFn()).toISOString(),
        prevBootId: payload.prevBootId || null,
        resumedCount: 0,
        resumed: [],
        skipped: payload.sessions.map((s) => ({ sessionId: s.sessionId, reason: "auto_resume_disabled" }))
      };
      writeLog("host-ops: post-restart auto-resume skipped because disabled", lastResumeReport);
      return lastResumeReport;
    }
    pendingBootResumePayload = payload;

    const resumed = [];
    const skipped = [];
    const retryable = [];
    const unknownDelivery = [];
    const workItems = [...payload.sessions];
    for (const item of workItems) {
      if (disposed) break;
      if (item.deliveryState === "unknown") {
        unknownDelivery.push(item);
        skipped.push({ sessionId: item.sessionId, reason: "delivery_result_unknown_manual_review" });
        continue;
      }
      try {
        const resolved = await resolveSessionAgent(ctx, item.sessionId);
        if (disposed) break;
        if (pendingBootResumePayload && !pendingBootResumePayload.sessions.some((pending) => pending.sessionId === item.sessionId)) {
          skipped.push({ sessionId: item.sessionId, reason: "completed_while_resolving" });
          continue;
        }
        const agent = resolved?.agent ?? null;
        if (!agent || typeof agent.followup !== "function") {
          skipped.push({
            sessionId: item.sessionId,
            reason: "agent_unavailable",
            ...(resolved?.error ? { detail: resolved.error } : {})
          });
          retryable.push(item);
          continue;
        }
        if (isBusyStatusString(agent.status) || agent.isRunning || agent.running) {
          skipped.push({ sessionId: item.sessionId, reason: "already_running" });
          pendingBootResumePayload.sessions = pendingBootResumePayload.sessions.filter((pending) => pending.sessionId !== item.sessionId);
          continue;
        }
        const nextTurn = agent.inbox?.nextTurn;
        if (Array.isArray(nextTurn) && nextTurn.some((m) => m?.source?.kind === HOST_OPS_RESUME_SOURCE_KIND)) {
          skipped.push({ sessionId: item.sessionId, reason: "already_queued" });
          pendingBootResumePayload.sessions = pendingBootResumePayload.sessions.filter((pending) => pending.sessionId !== item.sessionId);
          continue;
        }
        const text = buildAutoResumePrompt(item);
        const msg = buildResumeUserMessage(text, "host restart auto-resume");
        // Mark before crossing the host boundary: a crash/dispose while the
        // promise is unresolved has an unknown delivery outcome and must not
        // be automatically replayed on the next boot.
        const inFlightUnknown = { ...item, deliveryState: "unknown", deliveryError: "delivery_in_flight" };
        unknownDelivery.push(inFlightUnknown);
        pendingBootResumePayload.sessions = pendingBootResumePayload.sessions.map((pending) => pending.sessionId === item.sessionId ? inFlightUnknown : pending);
        persistLiveActiveSessions();
        await Promise.resolve(agent.followup(msg));
        if (disposed) continue;
        unknownDelivery.splice(unknownDelivery.indexOf(inFlightUnknown), 1);
        pendingBootResumePayload.sessions = pendingBootResumePayload.sessions.filter((pending) => pending.sessionId !== item.sessionId);
        resumed.push({ sessionId: item.sessionId, title: item.title || "" });
      } catch (err) {
        // A thrown delivery may have been accepted by the host. Preserve it
        // for inspection on disk, but never blindly replay an unknown result.
        skipped.push({ sessionId: item.sessionId, reason: String(err?.message || err) });
        const unknownItem = unknownDelivery.find((pending) => pending.sessionId === item.sessionId);
        if (unknownItem) unknownItem.deliveryError = String(err?.message || err);
        else unknownDelivery.push({ ...item, deliveryState: "unknown", deliveryError: String(err?.message || err) });
      }
    }

    if (disposed) return lastResumeReport;

    const prevResumed =
      lastResumeReport && lastResumeReport.prevBootId === (payload.prevBootId || null)
        ? lastResumeReport.resumed || []
        : [];
    const allResumed = [...prevResumed, ...resumed];
    lastResumeReport = {
      at: new Date(nowFn()).toISOString(),
      prevBootId: payload.prevBootId || null,
      resumedCount: allResumed.length,
      resumed: allResumed,
      skipped
    };

    persistLiveActiveSessions();
    if (retryable.length > 0 && Array.isArray(resumeRetryDelaysMs) && bootResumeAttempt < resumeRetryDelaysMs.length && !disposed) {
      const delayMs = Math.max(500, Number(resumeRetryDelaysMs[bootResumeAttempt]) || 6_000);
      bootResumeAttempt += 1;
      writeLog("host-ops: scheduling auto-resume retry for not-yet-ready sessions", {
        attempt: bootResumeAttempt,
        delayMs,
        remainingIds: retryable.map((s) => s.sessionId)
      });
      if (resumeBootTimer) clearTimeout(resumeBootTimer);
      resumeBootTimer = setTimeout(() => {
        resumeBootTimer = null;
        void runPendingAutoResume();
      }, delayMs);
      resumeBootTimer.unref?.();
    } else if (pendingBootResumePayload?.sessions.length === 0) pendingBootResumePayload = null;

    writeLog("host-ops: post-restart auto-resume finished", lastResumeReport);
    return lastResumeReport;
  }

  function isDshGoActive(now = nowFn()) {
    if (activeDshGoSessions > 0) return true;
    return lastDshGoActivityAt > 0 && now - lastDshGoActivityAt <= dshGoActivityTtlMs;
  }

  function getDisplaySleepStatus(now = nowFn()) {
    return {
      enabled: Boolean(displaySleepCfg.enabled),
      mode: normalizeDisplaySleepMode(displaySleepCfg.mode),
      idleThresholdSec: displaySleepCfg.idleThresholdSec,
      minDisplayCount: displaySleepCfg.minDisplayCount,
      dshGoActive: isDshGoActive(now),
      activeDshGoSessions,
      lastDshGoActivityAt: lastDshGoActivityAt ? new Date(lastDshGoActivityAt).toISOString() : null,
      lastDisplaySleepAt: lastDisplaySleepAt ? new Date(lastDisplaySleepAt).toISOString() : null,
      lastDisplaySleepReason,
      displayCount: lastDisplayProbe?.ok ? lastDisplayProbe.count : null,
      anyAwake: lastDisplayProbe?.ok ? lastDisplayProbe.anyAwake : null,
      screenLocked: lastDisplayProbe?.ok ? Boolean(lastDisplayProbe.screenLocked) : null,
      displays: lastDisplayProbe?.ok ? lastDisplayProbe.displays : [],
      hidIdleSec: lastHidIdleSec !== null ? Math.round(lastHidIdleSec) : null,
      remoteDesktopActive: Boolean(lastRemoteDesktop?.active),
      remoteDesktopReason: lastRemoteDesktop?.reason || null
    };
  }

  function setAutoDisplaySleep(enabled, { idleThresholdSec, mode } = {}) {
    const nextEnabled = Boolean(enabled);
    const nextIdle =
      idleThresholdSec !== undefined && Number.isFinite(Number(idleThresholdSec)) && Number(idleThresholdSec) >= 0
        ? Math.round(Number(idleThresholdSec))
        : displaySleepCfg.idleThresholdSec;
    const nextMode = mode !== undefined ? normalizeDisplaySleepMode(mode) : normalizeDisplaySleepMode(displaySleepCfg.mode);
    displaySleepCfg = {
      ...displaySleepCfg,
      enabled: nextEnabled,
      idleThresholdSec: nextIdle,
      mode: nextMode
    };
    saveDisplaySleepConfig(displaySleepConfigPath, displaySleepCfg);
    writeLog("host-ops: display auto-sleep config updated", displaySleepCfg);
    if (nextEnabled) {
      void evaluateAutoDisplaySleep();
    }
    const mins = Math.round((displaySleepCfg.idleThresholdSec / 60) * 10) / 10;
    const isLockMode = nextMode === "lock";
    return {
      ok: true,
      action: "auto-sleep",
      displaySleep: getDisplaySleepStatus(),
      message: nextEnabled
        ? isLockMode
          ? `已开启「${mins} 分钟无操作自动兜底（安全锁屏不断信号，自动避让 UU 远程等远程桌面）」。`
          : `已开启「${mins} 分钟无操作自动兜底息屏（自动避让 UU 远程等远程桌面，后台照常运行）」。`
        : "已关闭后台自动息屏/锁屏兜底，仅响应你的手动指令或按钮。"
    };
  }

  async function triggerDisplaySleep({ reason = "manual", manual = true, mode = displaySleepCfg.mode } = {}) {
    const effectiveMode = normalizeDisplaySleepMode(mode);
    const res = await sleepDisplaysFn({ mode: effectiveMode });
    if (res?.ok) {
      lastDisplaySleepAt = nowFn();
      lastDisplaySleepReason = reason;
      if (lastDisplayProbe?.ok) {
        if (effectiveMode === "lock") {
          lastDisplayProbe = {
            ...lastDisplayProbe,
            screenLocked: true
          };
        } else {
          lastDisplayProbe = {
            ...lastDisplayProbe,
            anyAwake: false,
            displays: lastDisplayProbe.displays.map((d) => ({ ...d, asleep: true }))
          };
        }
      }
      writeLog("host-ops: display sleep executed", { reason, manual, mode: effectiveMode });
    } else {
      writeLog("host-ops: display sleep failed", { reason, manual, mode: effectiveMode, error: res?.message || "unknown" });
    }
    return {
      ok: Boolean(res?.ok),
      action: "sleep-display",
      mode: effectiveMode,
      reason,
      manual,
      displaySleep: getDisplaySleepStatus(),
      message:
        res?.message ||
        (res?.ok
          ? effectiveMode === "lock"
            ? "已锁屏（不断显示器视频信号，后台继续运行）。"
            : "已将电脑屏幕息屏（后台继续运行）。"
          : effectiveMode === "lock"
            ? "锁屏失败。"
            : "屏幕息屏失败。")
    };
  }

  async function triggerDisplayWake({ reason = "manual", manual = true } = {}) {
    const res = await wakeDisplaysFn();
    if (res?.ok) {
      if (lastDisplayProbe?.ok) {
        lastDisplayProbe = {
          ...lastDisplayProbe,
          anyAwake: true,
          displays: lastDisplayProbe.displays.map((d) => ({ ...d, asleep: false }))
        };
      }
      writeLog("host-ops: display wake executed", { reason, manual });
    } else {
      writeLog("host-ops: display wake failed", { reason, manual, error: res?.message || "unknown" });
    }
    return {
      ok: Boolean(res?.ok),
      action: "wake-display",
      reason,
      manual,
      displaySleep: getDisplaySleepStatus(),
      message: res?.message || (res?.ok ? "已唤醒电脑屏幕亮屏。" : "唤醒屏幕失败。")
    };
  }

  async function evaluateAutoDisplaySleep({ forceProbe = false } = {}) {
    if (disposed) return { triggered: false, reason: "disposed" };
    if (displaySleepEvalPromise) return displaySleepEvalPromise;
    const now = nowFn();
    if (!forceProbe) {
      if (!displaySleepCfg.enabled) return { triggered: false, reason: "disabled" };
      if (lastDisplaySleepAt > 0 && now - lastDisplaySleepAt < displaySleepCooldownMs) {
        return { triggered: false, reason: "cooldown" };
      }
    }

    const task = (async () => {
      const [probe, idleSec, remoteDesktop] = await Promise.all([
        probeDisplayStateFn(),
        probeHidIdleSecFn(),
        Promise.resolve(probeRemoteDesktopActiveFn()).catch(() => ({ active: false, reason: null }))
      ]);
      lastDisplayProbe = probe;
      lastHidIdleSec = idleSec;
      lastRemoteDesktop = remoteDesktop && typeof remoteDesktop === "object"
        ? { active: Boolean(remoteDesktop.active), reason: remoteDesktop.reason || null }
        : { active: Boolean(remoteDesktop), reason: remoteDesktop ? "RemoteDesktop" : null };

      const mode = normalizeDisplaySleepMode(displaySleepCfg.mode);
      if (!displaySleepCfg.enabled) return { triggered: false, reason: "disabled", probe, idleSec, remoteDesktop: lastRemoteDesktop };
      if (lastRemoteDesktop.active) {
        return { triggered: false, reason: "remote_desktop_active", probe, idleSec, remoteDesktop: lastRemoteDesktop };
      }
      if (!probe?.ok) return { triggered: false, reason: "probe_failed", probe, idleSec, remoteDesktop: lastRemoteDesktop };
      if (probe.count < displaySleepCfg.minDisplayCount) {
        return { triggered: false, reason: "single_display", probe, idleSec, remoteDesktop: lastRemoteDesktop };
      }
      if (mode === "lock") {
        if (probe.screenLocked) {
          return { triggered: false, reason: "already_locked", probe, idleSec, remoteDesktop: lastRemoteDesktop };
        }
        if (!probe.anyAwake) {
          return { triggered: false, reason: "already_asleep", probe, idleSec, remoteDesktop: lastRemoteDesktop };
        }
      } else if (!probe.anyAwake) {
        return { triggered: false, reason: "already_asleep", probe, idleSec, remoteDesktop: lastRemoteDesktop };
      }
      if (idleSec === null || idleSec < displaySleepCfg.idleThresholdSec) {
        return { triggered: false, reason: "user_active_at_desk", probe, idleSec, remoteDesktop: lastRemoteDesktop };
      }
      if (lastDisplaySleepAt > 0 && nowFn() - lastDisplaySleepAt < displaySleepCooldownMs) {
        return { triggered: false, reason: "cooldown", probe, idleSec, remoteDesktop: lastRemoteDesktop };
      }

      const sleepRes = await triggerDisplaySleep({ reason: "idle-fallback-guard", manual: false, mode });
      return {
        triggered: Boolean(sleepRes.ok),
        reason: sleepRes.ok ? (mode === "lock" ? "locked" : "slept") : "sleep_failed",
        probe,
        idleSec,
        remoteDesktop: lastRemoteDesktop,
        sleepRes
      };
    })().finally(() => {
      if (displaySleepEvalPromise === task) displaySleepEvalPromise = null;
    });

    displaySleepEvalPromise = task;
    return task;
  }

  function recordDshGoActivity(source = "dsh-go") {
    if (disposed) return;
    lastDshGoActivityAt = nowFn();
    writeLog("host-ops: recorded DSH Go activity", { source, activeDshGoSessions });
    if (displaySleepCfg.enabled) {
      void evaluateAutoDisplaySleep();
    }
  }

  function markDshGoSession(active, source = "dsh-go") {
    if (disposed) return;
    if (active) {
      activeDshGoSessions += 1;
      lastDshGoActivityAt = nowFn();
      if (displaySleepCfg.enabled) {
        void evaluateAutoDisplaySleep();
      }
    } else {
      activeDshGoSessions = Math.max(0, activeDshGoSessions - 1);
      lastDshGoActivityAt = nowFn();
    }
    writeLog("host-ops: DSH Go session count updated", { source, activeDshGoSessions });
  }

  if (displaySleepPollMs > 0) {
    displaySleepTimer = setInterval(() => {
      if (displaySleepCfg.enabled) {
        void evaluateAutoDisplaySleep();
      }
    }, Math.max(1_000, displaySleepPollMs));
    displaySleepTimer.unref?.();
  }

  // 启动后自动检查是否有强重启前遗留的续跑断点
  if (resumeQueuePath && resumeBootDelayMs >= 0) {
    resumeBootTimer = setTimeout(() => {
      resumeBootTimer = null;
      void runPendingAutoResume();
    }, resumeBootDelayMs);
    resumeBootTimer.unref?.();
  }

  async function fetchUpdateSingleFlight(appInfo) {
    if (inFlightUpdateCheck) return inFlightUpdateCheck;
    const task = (async () => {
      const fetched = await fetchLatestOfficialUpdate({
        feedUrl: appInfo.feedUrl,
        channel: appInfo.channel,
        fetchImpl
      });
      const checkedAtMs = nowFn();
      const checkedAt = new Date(checkedAtMs).toISOString();
      if (fetched.ok) {
        const nextCache = { ...fetched, checkedAt };
        lastUpdateCache = nextCache;
        lastUpdateCachedAt = checkedAtMs;
        return nextCache;
      }
      return { ok: false, error: fetched.error, checkedAt };
    })().finally(() => {
      if (inFlightUpdateCheck === task) inFlightUpdateCheck = null;
    });
    inFlightUpdateCheck = task;
    return task;
  }

  async function getStatus({ checkUpdate = false, excludeSessionId = null } = {}) {
    const appInfo = readInstalledAppInfo(appPath);
    const pendingUpdate = readPendingUpdaterInfo(resolveCacheDir(appInfo), appInfo.currentVersion);
    const activeSessions = countActiveSessions(ctx, excludeSessionId, { includeWebGeminiQueue });
    const nowBeforeCheck = nowFn();
    const cacheExpired = !lastUpdateCache || nowBeforeCheck - lastUpdateCachedAt >= DEFAULT_UPDATE_CACHE_TTL_MS;

    let updateResult = lastUpdateCache;
    if (checkUpdate || cacheExpired) {
      const fetched = await fetchUpdateSingleFlight(appInfo);
      if (fetched.ok || checkUpdate) {
        updateResult = fetched;
      }
    }

    const latestVersion = updateResult?.ok ? updateResult.version : null;
    const hasUpdate = Boolean(
      latestVersion && appInfo.currentVersion && compareVersions(latestVersion, appInfo.currentVersion) > 0
    );

    const now = nowFn();
    try {
      const [probe, idleSec, remoteDesktop] = await Promise.all([
        probeDisplayStateFn(),
        probeHidIdleSecFn(),
        Promise.resolve(probeRemoteDesktopActiveFn()).catch(() => ({ active: false, reason: null }))
      ]);
      lastDisplayProbe = probe;
      lastHidIdleSec = idleSec;
      lastRemoteDesktop = remoteDesktop && typeof remoteDesktop === "object"
        ? { active: Boolean(remoteDesktop.active), reason: remoteDesktop.reason || null }
        : { active: Boolean(remoteDesktop), reason: remoteDesktop ? "RemoteDesktop" : null };
    } catch {}
    return {
      ok: true,
      bootId,
      reloadSeq,
      pid: process.pid,
      hostName: os.hostname(),
      platform: process.platform,
      uptimeSec: Math.max(0, Math.floor((now - startedAtMs) / 1000)),
      installed: appInfo.installed,
      currentVersion: appInfo.currentVersion,
      channel: appInfo.channel,
      latestVersion,
      releaseDate: updateResult?.ok ? updateResult.releaseDate : null,
      hasUpdate,
      updateCheckError: updateResult && !updateResult.ok ? updateResult.error : null,
      checkedAt: updateResult?.checkedAt ?? null,
      pendingUpdate,
      activeSessions,
      pendingRestart: getPendingRestartSnapshot(now),
      autoResume: getAutoResumeStatus(),
      lastResumeReport,
      connectedUiClients: reloadClients.size,
      displaySleep: getDisplaySleepStatus(now),
      restarting: lastRestartTriggeredAt > 0 && now - lastRestartTriggeredAt < RESTART_COOLDOWN_MS
    };
  }

  function triggerUiReload(reason = "remote") {
    reloadSeq += 1;
    const payload = JSON.stringify({ type: "reload", reason, seq: reloadSeq, ts: nowFn() });
    let notified = 0;
    for (const [res, keepAlive] of Array.from(reloadClients.entries())) {
      try {
        res.write(`event: reload\ndata: ${payload}\n\n`);
        notified += 1;
      } catch {
        clearInterval(keepAlive);
        reloadClients.delete(res);
      }
    }
    writeLog("host-ops: UI reload broadcast", { reason, reloadSeq, notified });
    return {
      ok: true,
      action: "reload",
      reloadSeq,
      notifiedClients: notified,
      message:
        notified > 0
          ? `已向电脑端 ${notified} 个界面窗口发送刷新指令（后台在途任务不受影响）。`
          : `已下发刷新信号（序号 #${reloadSeq}，若电脑端桌面窗口开着将在几秒内自动刷新；未开窗口时可直接点「立刻重启」）。`
    };
  }

  function triggerRestart({
    force = false,
    waitForIdle = false,
    autoResume = true,
    excludeSessionId = null,
    dryRun = false
  } = {}) {
    const appInfo = readInstalledAppInfo(appPath);
    if (!appInfo.installed) {
      return {
        ok: false,
        code: "APP_NOT_FOUND",
        message: `未找到电脑端应用：${appPath}`
      };
    }

    const now = nowFn();
    if (lastRestartTriggeredAt > 0 && now - lastRestartTriggeredAt < RESTART_COOLDOWN_MS) {
      return {
        ok: true,
        action: "restart",
        scheduled: true,
        alreadyScheduled: true,
        bootId,
        message: "电脑端重启已在执行中，请稍候约 10～20 秒等待自动重连。"
      };
    }

    if (waitForIdle && !force) {
      return scheduleDrainRestart({ excludeSessionId });
    }

    const activeSessions = countActiveSessions(ctx, excludeSessionId, { includeWebGeminiQueue });
    if (activeSessions.count > 0 && !force) {
      return {
        ok: false,
        blocked: true,
        code: "ACTIVE_SESSIONS",
        activeSessions,
        message: `检测到电脑端当前有 ${activeSessions.count} 个任务正在运行，已拦截立刻重启以免中断。推荐使用「等任务完后自动重启」（/dsh-host restart wait），或选择「强制重启并自动续跑」（/dsh-host restart force）。`
      };
    }

    return executeRestartNow({ force, excludeSessionId, dryRun, autoResume });
  }

  function handleReloadStream(req, res) {
    if ((req.method || "GET").toUpperCase() !== "GET") {
      return sendJson(res, 405, { ok: false, message: "仅支持 GET 请求" });
    }
    if (!isAllowedHostOpsOrigin(req)) {
      return sendJson(res, 403, { ok: false, message: "拒绝跨站访问" });
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive"
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ bootId, reloadSeq, ts: nowFn() })}\n\n`);
    const keepAlive = setInterval(() => {
      try {
        res.write(`: ping ${nowFn()}\n\n`);
      } catch {
        clearInterval(keepAlive);
        reloadClients.delete(res);
      }
    }, 25_000);
    keepAlive.unref?.();
    reloadClients.set(res, keepAlive);
    req.on("close", () => {
      clearInterval(keepAlive);
      reloadClients.delete(res);
    });
  }

  async function handleHttpRequest(req, res) {
    try {
      if (!isAllowedHostOpsOrigin(req)) {
        return sendJson(res, 403, { ok: false, message: "拒绝跨站访问" });
      }
      const method = String(req.method ?? "GET").toUpperCase();
      if (method === "GET") {
        const url = new URL(req.url || "/", "http://localhost");
        if (url.searchParams.get("ping") === "1" || url.searchParams.get("ping") === "true") {
          return sendJson(res, 200, { ok: true, bootId, reloadSeq, ts: nowFn() });
        }
        const checkUpdate = url.searchParams.get("checkUpdate") === "1" || url.searchParams.get("checkUpdate") === "true";
        const status = await getStatus({ checkUpdate });
        return sendJson(res, 200, status);
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const action = String(body?.action ?? "status").trim().toLowerCase();
        if (action === "status" || action === "check" || action === "check-update") {
          const status = await getStatus({ checkUpdate: action !== "status" || Boolean(body?.checkUpdate) });
          return sendJson(res, 200, status);
        }
        if (action === "reload" || action === "refresh") {
          const result = triggerUiReload(String(body?.reason ?? "dsh-go"));
          return sendJson(res, 200, result);
        }
        if (action === "sleep-display" || action === "sleep" || action === "screen-off" || action === "lock" || action === "lock-screen") {
          const result = await triggerDisplaySleep({
            reason: String(body?.reason ?? "http"),
            manual: true,
            mode:
              body?.mode ??
              (action === "lock" || action === "lock-screen"
                ? "lock"
                : action === "screen-off"
                  ? "sleep"
                  : displaySleepCfg.mode)
          });
          return sendJson(res, result.ok ? 200 : 500, result);
        }
        if (action === "wake-display" || action === "wake" || action === "screen-on") {
          const result = await triggerDisplayWake({
            reason: String(body?.reason ?? "http"),
            manual: true
          });
          return sendJson(res, result.ok ? 200 : 500, result);
        }
        if (action === "toggle-display" || action === "toggle-screen") {
          try {
            const probe = await probeDisplayStateFn();
            if (probe?.ok) lastDisplayProbe = probe;
          } catch {}
          const isAsleep = lastDisplayProbe?.ok && lastDisplayProbe.anyAwake === false;
          const result = isAsleep
            ? await triggerDisplayWake({ reason: String(body?.reason ?? "http-toggle"), manual: true })
            : await triggerDisplaySleep({
                reason: String(body?.reason ?? "http-toggle"),
                manual: true,
                mode: body?.mode ?? "sleep"
              });
          return sendJson(res, result.ok ? 200 : 500, result);
        }
        if (action === "auto-sleep" || action === "toggle-auto-sleep") {
          const nextEnabled =
            typeof body?.enabled === "boolean" ? body.enabled : !displaySleepCfg.enabled;
          const result = setAutoDisplaySleep(nextEnabled, {
            idleThresholdSec: body?.idleThresholdSec,
            mode: body?.mode
          });
          return sendJson(res, 200, result);
        }
        if (action === "auto-resume" || action === "toggle-auto-resume") {
          const nextEnabled =
            typeof body?.enabled === "boolean" ? body.enabled : !autoResumeCfg.enabled;
          const result = setAutoResumeEnabled(nextEnabled);
          return sendJson(res, 200, result);
        }
        if (action === "cancel-restart" || action === "cancel") {
          const result = cancelPendingRestart();
          return sendJson(res, 200, result);
        }
        if (action === "restart") {
          const mode = String(body?.mode ?? "").trim().toLowerCase();
          const waitForIdle = Boolean(body?.waitForIdle) || mode === "wait" || mode === "drain";
          const autoResume = body?.autoResume !== false;
          const result = triggerRestart({
            force: Boolean(body?.force),
            waitForIdle,
            autoResume,
            excludeSessionId: body?.excludeSessionId ?? null
          });
          return sendJson(res, result.ok ? 200 : result.blocked ? 409 : 400, result);
        }
        return sendJson(res, 400, { ok: false, message: `未知操作：${action}` });
      }
      return sendJson(res, 405, { ok: false, message: "仅支持 GET / POST" });
    } catch (err) {
      writeLog("host-ops HTTP error", String(err?.message || err));
      return sendJson(res, err?.status || 500, { ok: false, message: String(err?.message || err) });
    }
  }

  async function handleSlashCommand(invocation) {
    const rawOriginal = String(invocation?.rawInput ?? invocation?.input ?? "").trim();
    const raw = rawOriginal.toLowerCase();
    const parts = raw ? raw.split(/\s+/) : [];
    const sub = parts[0] || "status";
    const sessionId = invocation?.sessionId ?? invocation?.session?.id ?? null;

    // Maintenance from a phone can run alongside an existing turn in the calling session.
    // Keep the usual interactive slash-command behavior unless the client opts into counting it.
    const excludeSessionId = parts.includes("--all-sessions") ? null : sessionId;

    if (sub === "lan-ticket" || sub === "lan-file") {
      const targetPath = rawOriginal.replace(/^\S+\s*/, "").trim();
      const ticket = await lanTransfer.issueTicket(targetPath);
      return { kind: ticket.ok ? "success" : "error", text: JSON.stringify(ticket) };
    }

    if (sub === "probe") {
      const now = nowFn();
      const activeSessions = countActiveSessions(ctx, excludeSessionId, { includeWebGeminiQueue });
      const pendingSnapshot = getPendingRestartSnapshot(now);
      const currentVersion = readCurrentVersionNoSubprocess(appPath);
      return {
        kind: "success",
        text: JSON.stringify({
          dshHostOps: 1,
          processBootId,
          currentVersion,
          reloadSeq,
          connectedUiClients: reloadClients.size,
          restarting: lastRestartTriggeredAt > 0 && now - lastRestartTriggeredAt < RESTART_COOLDOWN_MS,
          activeSessionsCount: activeSessions.count,
          pendingRestartActive: pendingSnapshot.active,
          pendingRestartWaitedSec: pendingSnapshot.waitedSec,
          pendingRestartRemainingCount: pendingSnapshot.remainingActiveCount,
          autoResumeEnabled: Boolean(autoResumeCfg.enabled)
        })
      };
    }

    if (sub === "reload" || sub === "refresh") {
      const res = triggerUiReload("slash-command");
      return { kind: "success", text: res.message };
    }
    if (sub === "sleep" || sub === "sleep-display" || sub === "screen-off" || sub === "息屏" || sub === "关屏") {
      const argMode = parts[1] === "lock" || parts[1] === "锁屏" ? "lock" : "sleep";
      const res = await triggerDisplaySleep({ reason: "slash-command", manual: true, mode: argMode });
      return { kind: res.ok ? "success" : "error", text: res.message };
    }
    if (sub === "lock" || sub === "lock-screen" || sub === "锁屏") {
      const res = await triggerDisplaySleep({ reason: "slash-command", manual: true, mode: "lock" });
      return { kind: res.ok ? "success" : "error", text: res.message };
    }
    if (sub === "wake" || sub === "wake-display" || sub === "screen-on" || sub === "亮屏" || sub === "开屏") {
      const res = await triggerDisplayWake({ reason: "slash-command", manual: true });
      return { kind: res.ok ? "success" : "error", text: res.message };
    }
    if (sub === "toggle-screen" || sub === "toggle-display") {
      try {
        const probe = await probeDisplayStateFn();
        if (probe?.ok) lastDisplayProbe = probe;
      } catch {}
      const isAsleep = lastDisplayProbe?.ok && lastDisplayProbe.anyAwake === false;
      const res = isAsleep
        ? await triggerDisplayWake({ reason: "slash-toggle", manual: true })
        : await triggerDisplaySleep({ reason: "slash-toggle", manual: true, mode: "sleep" });
      return { kind: res.ok ? "success" : "error", text: res.message };
    }
    if (sub === "screen-status") {
      try {
        const [probe, idleSec, remoteDesktop] = await Promise.all([
          probeDisplayStateFn(),
          probeHidIdleSecFn(),
          Promise.resolve(probeRemoteDesktopActiveFn()).catch(() => ({ active: false, reason: null }))
        ]);
        lastDisplayProbe = probe;
        lastHidIdleSec = idleSec;
        lastRemoteDesktop = remoteDesktop && typeof remoteDesktop === "object"
          ? { active: Boolean(remoteDesktop.active), reason: remoteDesktop.reason || null }
          : { active: Boolean(remoteDesktop), reason: remoteDesktop ? "RemoteDesktop" : null };
      } catch {}
      return { kind: "success", text: JSON.stringify({ ok: true, displaySleep: getDisplaySleepStatus() }) };
    }
    if (sub === "auto-sleep" || sub === "autosleep") {
      const arg = parts[1] || "";
      let nextEnabled = !displaySleepCfg.enabled;
      let nextIdleSec;
      if (arg === "on" || arg === "enable" || arg === "1" || arg === "true") nextEnabled = true;
      else if (arg === "off" || arg === "disable" || arg === "0" || arg === "false") nextEnabled = false;
      else if (/^\d+$/.test(arg)) {
        nextEnabled = true;
        nextIdleSec = Math.max(1, Number(arg)) * 60;
      }
      const res = setAutoDisplaySleep(nextEnabled, nextIdleSec !== undefined ? { idleThresholdSec: nextIdleSec } : {});
      return { kind: "success", text: res.message };
    }
    if (sub === "auto-resume" || sub === "autoresume") {
      const arg = parts[1] || "";
      let nextEnabled = !autoResumeCfg.enabled;
      if (arg === "on" || arg === "enable" || arg === "1" || arg === "true") nextEnabled = true;
      else if (arg === "off" || arg === "disable" || arg === "0" || arg === "false") nextEnabled = false;
      const res = setAutoResumeEnabled(nextEnabled);
      return { kind: "success", text: res.message };
    }
    if (sub === "cancel" || sub === "abort") {
      const res = cancelPendingRestart();
      return { kind: "success", text: res.message };
    }
    if (sub === "restart" || sub === "reboot") {
      if (parts.includes("cancel")) {
        const res = cancelPendingRestart();
        return { kind: "success", text: res.message };
      }
      const force = parts.includes("force") || parts.includes("-f") || parts.includes("--force");
      const waitForIdle = parts.includes("wait") || parts.includes("drain") || parts.includes("idle") || parts.includes("auto");
      const noResume = parts.includes("no-resume") || parts.includes("--no-resume");
      const res = triggerRestart({
        force,
        waitForIdle,
        autoResume: !noResume,
        excludeSessionId
      });
      return { kind: res.ok ? "success" : "error", text: res.message };
    }

    const st = await getStatus({ checkUpdate: true, excludeSessionId });
    const lines = [
      `**电脑端 DSH 状态（${st.hostName}）**`,
      `- 当前版本：\`${st.currentVersion || "未知"}\`（通道：${st.channel}）`,
      `- 官方最新：${
        st.latestVersion
          ? `\`${st.latestVersion}\`${st.hasUpdate ? "（🆕 有新版本可更新）" : "（已是最新）"}`
          : `检查失败（${st.updateCheckError || "网络不可达"}）`
      }`,
      `- 待安装缓存：${
        st.pendingUpdate?.readyToInstall
          ? `已就绪（${st.pendingUpdate.version || st.pendingUpdate.fileName}，重启即可生效）`
          : "无待安装新包"
      }`,
      `- 活跃任务：${st.activeSessions?.count || 0} 个 · 在线桌面窗口：${st.connectedUiClients} 个`,
      `- 屏幕保护：${
        st.displaySleep?.enabled
          ? `${st.displaySleep.mode === "lock" ? "自动兜底锁屏（不断信号）" : "自动兜底息屏"}已开（空闲 ${Math.round((st.displaySleep.idleThresholdSec || 2700) / 60)} 分钟 · 避让远程桌面）`
          : "后台自动兜底已关（仅手动控制）"
      }${
        st.displaySleep?.remoteDesktopActive ? ` · 远程桌面(${st.displaySleep.remoteDesktopReason || "活跃"})避让中` : ""
      }${
        st.displaySleep?.displayCount !== null && st.displaySleep?.displayCount !== undefined
          ? ` · 当前 ${st.displaySleep.displayCount} 块屏（${
              st.displaySleep.anyAwake === false ? "已息屏" : st.displaySleep.screenLocked ? "已锁屏" : "亮屏"
            }）`
          : ""
      }`,
      `- 重启自动续跑：${
        st.autoResume?.enabled
          ? `已开（实时追踪在途对话 ${st.autoResume.trackedActiveCount || 0} 个）`
          : "已关"
      }`
    ];
    if (st.pendingRestart?.active) {
      lines.push(
        `- ⏳ 排队重启中：已等待 ${st.pendingRestart.waitedSec} 秒，剩余 ${st.pendingRestart.remainingActiveCount} 个任务（发 \`/dsh-host cancel\` 可取消）`
      );
    }
    if (st.lastResumeReport?.resumedCount > 0) {
      lines.push(`- 🔁 上次重启自动续跑：已自动唤醒 ${st.lastResumeReport.resumedCount} 个会话`);
    }
    lines.push(
      `- 可用命令：\`/dsh-host status\`（查状态）、\`/screen-off\` / \`/dsh-host sleep\`（立即息屏）、\`/screen-on\` / \`/dsh-host wake\`（立即亮屏）、\`/dsh-host lock\`（安全锁屏不断信号）、\`/dsh-host auto-sleep on|off|45\`（自动兜底开关/分钟数）、\`/dsh-host reload\`（0打断刷界面）、\`/dsh-host restart wait|force\`（重启）、\`/dsh-host cancel\`（取消排队）`
    );
    return { kind: "success", text: lines.join("\n") };
  }

  function dispose() {
    shuttingDown = true;
    disposed = true;
    inFlightUpdateCheck = null;
    clearPendingRestartState();
    if (resumeQueuePath && typeof process?.off === "function") {
      for (const sig of shutdownSignals) {
        try {
          process.off(sig, markShuttingDown);
        } catch {}
      }
    }
    // 若本代尚有未完成续跑的上一代断点（例如启动不到 6 秒就再次重启），写回磁盘防止丢失
    if (resumeQueuePath && autoResumeCfg.enabled && pendingBootResumePayload?.sessions?.length > 0 && !fs.existsSync(resumeQueuePath)) {
      const now = nowFn();
      if (typeof pendingBootResumePayload.expiresAt !== "number" || now <= pendingBootResumePayload.expiresAt) {
        saveRestartResumeCheckpoint(resumeQueuePath, {
          ...pendingBootResumePayload,
          prevBootId: bootId
        });
      }
    }
    if (typeof offLiveSessionTracker === "function") {
      try {
        offLiveSessionTracker();
      } catch {}
      offLiveSessionTracker = null;
    }
    if (resumeBootTimer) {
      clearTimeout(resumeBootTimer);
      resumeBootTimer = null;
    }
    if (displaySleepTimer) {
      clearInterval(displaySleepTimer);
      displaySleepTimer = null;
    }
    for (const [res, keepAlive] of Array.from(reloadClients.entries())) {
      clearInterval(keepAlive);
      try {
        res.end();
      } catch {}
    }
    reloadClients.clear();
    lanTransfer.dispose();
  }

  return {
    bootId,
    getStatus,
    triggerUiReload,
    triggerRestart,
    cancelPendingRestart,
    getAutoResumeStatus,
    setAutoResumeEnabled,
    runPendingAutoResume,
    evaluateDrainTick,
    markDshGoSession,
    recordDshGoActivity,
    getDisplaySleepStatus,
    setAutoDisplaySleep,
    triggerDisplaySleep,
    triggerDisplayWake,
    evaluateAutoDisplaySleep,
    handleReloadStream,
    handleHttpRequest,
    handleSlashCommand,
    dispose
  };
}
