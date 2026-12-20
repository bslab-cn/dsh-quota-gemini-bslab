import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  WEB_GEMINI_ROLES,
  normalizeWebGeminiRole,
  getWebGeminiRoleInfo,
  isValidGeminiAppUrl,
  isGenericWebGeminiRefusal,
  sanitizeHistoryForWebGemini,
  readLatestIndex,
  redactSecrets,
  executeWebGeminiDirect,
  normalizeWebGeminiTransport,
  describeWebGeminiChannel,
  fetchWebGeminiPage,
  computeFinalStreamTail,
  getDefaultWebGeminiQueueStatus,
  diagnoseWebGeminiEnvironment
} from "./web-gemini-runner.js";

export {
  WEB_GEMINI_ROLES,
  normalizeWebGeminiRole,
  getWebGeminiRoleInfo,
  isGenericWebGeminiRefusal,
  sanitizeHistoryForWebGemini
};

export const OUTSOURCE_API_PATH = "/api/dsh-go-effort/outsource";
export const OUTSOURCE_PENDING_SESSION = "__pending__";
const PENDING_TTL_MS = 3 * 60_000;
const TICKET_TTL_MS = 5 * 60_000;
const PROBE_CACHE_TTL_MS = 3_000;

export const WEB_GEMINI_MODELS = Object.freeze([
  Object.freeze({ id: "carbon", name: "4 Carbon", shortName: "Carbon", menuMatch: "4 Carbon", desc: "代码与复杂工作" }),
  Object.freeze({ id: "neon", name: "4 Neon", shortName: "Neon", menuMatch: "4 Neon", desc: "更深入的分析" }),
  Object.freeze({ id: "helium", name: "Helium", shortName: "Helium", menuMatch: "Helium", desc: "高速日常处理" }),
  Object.freeze({ id: "auto", name: "自动", shortName: "自动", menuMatch: "自动", desc: "按需求自动匹配" })
]);

export const WEB_GEMINI_THINKING_LEVELS = Object.freeze([
  Object.freeze({ id: "low", label: "低", menuMatch: "低 快速、高效", desc: "快速、高效" }),
  Object.freeze({ id: "medium", label: "中", menuMatch: "中 深度适中", desc: "深度适中" }),
  Object.freeze({ id: "high", label: "高", menuMatch: "高 超级详尽", desc: "超级详尽" })
]);

const MODEL_MAP = new Map(WEB_GEMINI_MODELS.map((m) => [m.id, m]));
const THINKING_MAP = new Map(WEB_GEMINI_THINKING_LEVELS.map((t) => [t.id, t]));

const MODEL_ALIASES = new Map([
  ["carbon", "carbon"],
  ["4 carbon", "carbon"],
  ["4-carbon", "carbon"],
  ["gemini-4-carbon", "carbon"],
  ["neon", "neon"],
  ["4 neon", "neon"],
  ["4-neon", "neon"],
  ["gemini-4-neon", "neon"],
  ["helium", "helium"],
  ["4 helium", "helium"],
  ["4-helium", "helium"],
  ["gemini-helium", "helium"],
  ["gemini-4-helium", "helium"],
  ["hydrogen", "helium"],
  ["4 hydrogen", "helium"],
  ["4-hydrogen", "helium"],
  ["gemini-4-hydrogen", "helium"],
  ["auto", "auto"],
  ["自动", "auto"]
]);

const THINKING_ALIASES = new Map([
  ["low", "low"],
  ["低", "low"],
  ["medium", "medium"],
  ["med", "medium"],
  ["中", "medium"],
  ["high", "high"],
  ["高", "high"]
]);

// Workflow presets & backward-compatible legacy preset aliases
const PRESET_MAP = new Map([
  ["review", { enabled: true, role: "review", model: "carbon", thinking: "high", webSearch: false, attachProject: true, onceOnly: true }],
  ["research", { enabled: true, role: "research", model: "neon", thinking: "medium", webSearch: true, attachProject: false, onceOnly: true }],
  ["summary", { enabled: true, role: "none", model: "neon", thinking: "medium", webSearch: false }],
  ["plan", { enabled: true, role: "plan", model: "carbon", thinking: "high", webSearch: false, attachProject: true, onceOnly: true }],
  ["free", { enabled: true, role: "none" }],
  ["chat", { enabled: true, role: "none" }],
  ["custom", { enabled: true }]
]);

const COMBO_SHORTHANDS = new Map([
  ["ch", { enabled: true, model: "carbon", thinking: "high" }],
  ["cm", { enabled: true, model: "carbon", thinking: "medium" }],
  ["cl", { enabled: true, model: "carbon", thinking: "low" }],
  ["nh", { enabled: true, model: "neon", thinking: "high" }],
  ["nm", { enabled: true, model: "neon", thinking: "medium" }],
  ["nl", { enabled: true, model: "neon", thinking: "low" }],
  ["hh", { enabled: true, model: "hydrogen", thinking: "high" }],
  ["hm", { enabled: true, model: "hydrogen", thinking: "medium" }],
  ["hl", { enabled: true, model: "hydrogen", thinking: "low" }]
]);

export function normalizeWebGeminiModel(raw) {
  const key = String(raw ?? "").trim().toLowerCase();
  return MODEL_ALIASES.get(key) ?? null;
}

export function normalizeWebGeminiThinking(raw) {
  const key = String(raw ?? "").trim().toLowerCase();
  return THINKING_ALIASES.get(key) ?? null;
}

export function getWebGeminiModelInfo(modelId) {
  return MODEL_MAP.get(modelId) ?? MODEL_MAP.get("neon");
}

export function getWebGeminiThinkingInfo(thinkingId) {
  return THINKING_MAP.get(thinkingId) ?? THINKING_MAP.get("medium");
}

export function formatOutsourceShortBadge(state) {
  if (!state || !state.enabled) return "反重力池";
  const m = getWebGeminiModelInfo(state.model);
  const t = getWebGeminiThinkingInfo(state.thinking);
  const roleId = normalizeWebGeminiRole(state.role) || "none";
  if (roleId !== "none") {
    const r = getWebGeminiRoleInfo(roleId);
    const parts = ["网页", r.label, m.shortName];
    if (m.id !== "auto") parts.push(t.label);
    if (state.webSearch) parts.push("联网");
    if (state.attachProject) parts.push("带项目");
    if (state.continueChat) parts.push("续聊");
    return parts.join(" · ");
  }
  const parts = ["网页免费", m.shortName];
  if (m.id !== "auto") parts.push(t.label);
  if (state.webSearch) parts.push("联网");
  if (state.attachProject) parts.push("带项目");
  if (state.continueChat) parts.push("续聊");
  return parts.join(" · ");
}

export function resolveBrowserOsEndpoint(mcpConfigPath = path.join(os.homedir(), ".gemini", "config", "mcp_config.json")) {
  let host = "127.0.0.1";
  let port = 9010;
  let source = "default";
  try {
    if (mcpConfigPath && fs.existsSync(mcpConfigPath)) {
      const parsed = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
      const serverUrl = parsed?.mcpServers?.["browseros-neo"]?.serverUrl;
      if (typeof serverUrl === "string" && serverUrl.trim()) {
        const u = new URL(serverUrl.trim());
        host = u.hostname || host;
        port = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
        source = "mcp_config";
      }
    }
  } catch {
    // Fallback to default local BrowserOS neo MCP port
  }
  return { host, port, source };
}

export function probeTcpPort(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (connected, error = "") => {
      if (settled) return;
      settled = true;
      resolve({ connected, host, port, error, checkedAt: Date.now() });
    };
    const sock = net.createConnection({ host, port });
    sock.setTimeout(timeoutMs);
    sock.unref?.();
    sock.once("connect", () => {
      sock.destroy();
      finish(true);
    });
    sock.once("timeout", () => {
      sock.destroy();
      finish(false, "timeout");
    });
    sock.once("error", (err) => {
      sock.destroy();
      finish(false, err?.code || String(err));
    });
  });
}

export function probeDesktopProcess(timeoutMs = 1500) {
  if (process.platform !== "darwin") {
    return Promise.resolve({ available: false, reason: "非 macOS 平台", checkedAt: Date.now() });
  }
  return new Promise((resolve) => {
    execFile("pgrep", ["-f", "Gemini\\.app"], { timeout: timeoutMs }, (err, stdout) => {
      const running = !err && Boolean(String(stdout || "").trim());
      resolve({
        available: running,
        reason: running ? "Gemini.app 正在运行" : "Gemini.app 未启动",
        checkedAt: Date.now()
      });
    });
  });
}

export function createOutsourceStore(options = {}) {
  const sessions = new Map();
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();
  const mcpConfigPath = options.mcpConfigPath ?? path.join(os.homedir(), ".gemini", "config", "mcp_config.json");
  const probeFn = typeof options.probeFn === "function"
    ? options.probeFn
    : (host, port) => probeTcpPort(host, port, 800);
  const desktopProbeFn = typeof options.desktopProbeFn === "function"
    ? options.desktopProbeFn
    : () => probeDesktopProcess(1500);

  let cachedProbe = null;
  let cachedDesktopProbe = null;
  const lastPendingPages = new Map();
  const lastArtifacts = new Map();
  const sessionCwds = new Map();

  function rememberPendingPage(sessionId, info) {
    const key = normalizeSessionKey(sessionId);
    if (info && info.pageId) {
      lastPendingPages.set(key, { ...info, savedAt: nowFn() });
      lastPendingPages.set(OUTSOURCE_PENDING_SESSION, { ...info, savedAt: nowFn() });
    }
  }

  function getLastPendingPage(sessionId) {
    const key = normalizeSessionKey(sessionId);
    return lastPendingPages.get(key) ?? lastPendingPages.get(OUTSOURCE_PENDING_SESSION) ?? null;
  }

  function setSessionCwd(sessionId, cwd) {
    const key = normalizeSessionKey(sessionId);
    const clean = String(cwd ?? "").trim();
    if (clean) sessionCwds.set(key, clean);
  }

  function getSessionCwd(sessionId) {
    const key = normalizeSessionKey(sessionId);
    return sessionCwds.get(key) || lastArtifacts.get(key)?.cwd || "";
  }

  function setLastArtifact(sessionId, artifact) {
    if (!artifact || !artifact.resultFile) return null;
    const key = normalizeSessionKey(sessionId);
    const entry = {
      role: normalizeWebGeminiRole(artifact.role) || "none",
      resultFile: String(artifact.resultFile || "").trim(),
      bundleFile: String(artifact.bundleFile || "").trim(),
      actualLabel: String(artifact.actualLabel || "").trim(),
      verdict: String(artifact.verdict || "UNKNOWN"),
      charCount: Number(artifact.charCount || 0),
      url: String(artifact.url || "").trim(),
      cwd: String(artifact.cwd || "").trim(),
      createdAt: artifact.createdAt || new Date(nowFn()).toISOString(),
      deliveredToAgy: Boolean(artifact.deliveredToAgy)
    };
    lastArtifacts.set(key, entry);
    if (key !== OUTSOURCE_PENDING_SESSION) {
      lastArtifacts.set(OUTSOURCE_PENDING_SESSION, entry);
    }
    if (entry.cwd) setSessionCwd(key, entry.cwd);
    if (isValidGeminiAppUrl(entry.url)) {
      const cur = sessions.get(key);
      if (cur) {
        sessions.set(key, { ...cur, lastChatUrl: entry.url });
      } else {
        sessions.set(key, { ...defaultState(), lastChatUrl: entry.url, updatedAt: nowFn() });
      }
    }
    return { ...entry };
  }

  function getLastArtifact(sessionId) {
    const key = normalizeSessionKey(sessionId);
    const entry = lastArtifacts.get(key);
    return entry ? { ...entry } : null;
  }

  function consumePendingDeliveryNote(sessionId) {
    const key = normalizeSessionKey(sessionId);
    const entry = lastArtifacts.get(key);
    if (!entry || entry.deliveredToAgy) return null;
    if (!entry.resultFile || !fs.existsSync(entry.resultFile)) return null;
    entry.deliveredToAgy = true;
    return { ...entry };
  }

  function defaultState() {
    return {
      enabled: false,
      role: "none",
      model: "neon",
      thinking: "medium",
      webSearch: false,
      onceOnly: true,
      keepHistory: false,
      attachProject: false,
      continueChat: false,
      lastChatUrl: "",
      transport: "",
      updatedAt: 0,
      lastTriggeredAt: 0
    };
  }

  function normalizeSessionKey(sessionId) {
    const clean = String(sessionId ?? "").trim();
    return clean || OUTSOURCE_PENDING_SESSION;
  }

  function getRaw(sessionId) {
    const key = normalizeSessionKey(sessionId);
    const existing = sessions.get(key);
    return existing ? { ...existing } : defaultState();
  }

  function getEffective(sessionId) {
    const key = normalizeSessionKey(sessionId);
    const direct = sessions.get(key);
    if (direct) return { ...direct, sourceKey: key };
    if (key !== OUTSOURCE_PENDING_SESSION) {
      const pending = sessions.get(OUTSOURCE_PENDING_SESSION);
      if (pending && pending.enabled && nowFn() - pending.updatedAt <= PENDING_TTL_MS) {
        return { ...pending, sourceKey: OUTSOURCE_PENDING_SESSION };
      }
    }
    return { ...defaultState(), sourceKey: key };
  }

  function update(sessionId, patch = {}) {
    const key = normalizeSessionKey(sessionId);
    const prev = getRaw(key);
    const next = { ...prev };

    if (patch.enabled !== undefined) {
      next.enabled = Boolean(patch.enabled);
    }
    if (patch.role !== undefined) {
      const r = normalizeWebGeminiRole(patch.role);
      if (!r) throw new Error(`不支持的工作流角色：${patch.role}`);
      next.role = r;
    }
    if (patch.model !== undefined) {
      const m = normalizeWebGeminiModel(patch.model);
      if (!m) throw new Error(`不支持的网页模型：${patch.model}`);
      next.model = m;
    }
    if (patch.thinking !== undefined) {
      const t = normalizeWebGeminiThinking(patch.thinking);
      if (!t) throw new Error(`不支持的思考强度：${patch.thinking}`);
      next.thinking = t;
    }
    if (patch.webSearch !== undefined) {
      next.webSearch = Boolean(patch.webSearch);
    }
    if (patch.onceOnly !== undefined) {
      next.onceOnly = Boolean(patch.onceOnly);
    }
    if (patch.keepHistory !== undefined) {
      next.keepHistory = Boolean(patch.keepHistory);
    }
    if (patch.attachProject !== undefined) {
      next.attachProject = Boolean(patch.attachProject);
    }
    if (patch.continueChat !== undefined) {
      next.continueChat = Boolean(patch.continueChat);
    }
    if (patch.transport !== undefined) {
      const rawTransport = String(patch.transport ?? "").trim();
      const tr = rawTransport ? normalizeWebGeminiTransport(rawTransport) : "";
      if (rawTransport && !tr) throw new Error(`不支持的通道：${patch.transport}（可选：auto / desktop / web）`);
      next.transport = tr;
    }
    if (patch.lastChatUrl !== undefined) {
      const rawUrl = String(patch.lastChatUrl ?? "").trim();
      if (rawUrl && !isValidGeminiAppUrl(rawUrl)) {
        throw new Error(`非法的 Gemini 网页链接：${rawUrl}`);
      }
      next.lastChatUrl = rawUrl;
    }

    next.updatedAt = nowFn();
    sessions.set(key, next);
    if (key !== OUTSOURCE_PENDING_SESSION) {
      sessions.delete(OUTSOURCE_PENDING_SESSION);
    }
    return { ...next };
  }

  function consumeForTurn(sessionId) {
    const eff = getEffective(sessionId);
    if (!eff || !eff.enabled) return null;
    const triggeredAt = nowFn();
    const key = normalizeSessionKey(sessionId);
    const roleId = normalizeWebGeminiRole(eff.role) || "none";
    const consumedState = {
      enabled: true,
      role: roleId,
      roleInfo: getWebGeminiRoleInfo(roleId),
      model: eff.model,
      thinking: eff.thinking,
      webSearch: eff.webSearch,
      onceOnly: eff.onceOnly,
      keepHistory: eff.keepHistory,
      attachProject: Boolean(eff.attachProject),
      continueChat: Boolean(eff.continueChat),
      lastChatUrl: String(eff.lastChatUrl || ""),
      transport: String(eff.transport || ""),
      modelInfo: getWebGeminiModelInfo(eff.model),
      thinkingInfo: getWebGeminiThinkingInfo(eff.thinking),
      triggeredAt
    };

    const nextStored = {
      enabled: !eff.onceOnly,
      role: roleId,
      model: eff.model,
      thinking: eff.thinking,
      webSearch: eff.webSearch,
      onceOnly: eff.onceOnly,
      keepHistory: eff.keepHistory,
      attachProject: Boolean(eff.attachProject),
      continueChat: Boolean(eff.continueChat),
      lastChatUrl: String(eff.lastChatUrl || ""),
      transport: String(eff.transport || ""),
      updatedAt: triggeredAt,
      lastTriggeredAt: triggeredAt
    };

    if (eff.sourceKey === OUTSOURCE_PENDING_SESSION && key !== OUTSOURCE_PENDING_SESSION) {
      sessions.delete(OUTSOURCE_PENDING_SESSION);
      sessions.set(key, nextStored);
    } else {
      sessions.set(eff.sourceKey, nextStored);
    }
    return consumedState;
  }

  async function probeBrowser(force = false) {
    const now = nowFn();
    if (!force && cachedProbe && now - cachedProbe.checkedAt < PROBE_CACHE_TTL_MS) {
      return { ...cachedProbe };
    }
    const ep = resolveBrowserOsEndpoint(mcpConfigPath);
    const res = await probeFn(ep.host, ep.port);
    cachedProbe = {
      connected: Boolean(res?.connected),
      host: ep.host,
      port: ep.port,
      source: ep.source,
      error: res?.error || "",
      checkedAt: res?.checkedAt || now
    };
    return { ...cachedProbe };
  }

  async function probeDesktop(force = false) {
    const now = nowFn();
    if (!force && cachedDesktopProbe && now - cachedDesktopProbe.checkedAt < PROBE_CACHE_TTL_MS * 3) {
      return { ...cachedDesktopProbe };
    }
    try {
      const res = await desktopProbeFn();
      cachedDesktopProbe = {
        available: Boolean(res?.available),
        reason: String(res?.reason || ""),
        checkedAt: res?.checkedAt || now
      };
    } catch (err) {
      cachedDesktopProbe = {
        available: false,
        reason: err instanceof Error ? err.message : String(err),
        checkedAt: now
      };
    }
    return { ...cachedDesktopProbe };
  }

  return {
    mcpConfigPath,
    getRaw,
    getEffective,
    update,
    consumeForTurn,
    probeBrowser,
    probeDesktop,
    rememberPendingPage,
    getLastPendingPage,
    setSessionCwd,
    getSessionCwd,
    setLastArtifact,
    getLastArtifact,
    consumePendingDeliveryNote
  };
}

export function extractMessageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content.trim();
  if (Array.isArray(message.content)) {
    return message.content
      .filter((b) => {
        if (!b || typeof b !== "object") return false;
        const t = typeof b.type === "string" ? b.type.toLowerCase() : "";
        if (t && t !== "text" && t !== "output_text" && t !== "input_text") {
          return false;
        }
        return typeof b.text === "string" && b.text.length > 0;
      })
      .map((b) => String(b.text || ""))
      .join("\n")
      .trim();
  }
  return "";
}

function stripInternalWebGeminiFooter(text) {
  const s = String(text || "").replace(/\r\n/g, "\n");
  const idx = s.search(/\n---\n>\s*(?:🌐|⚠️)/);
  return (idx >= 0 ? s.slice(0, idx) : s).trim();
}

function extractImagePathsFromMessage(message, ctx) {
  const out = [];
  if (!message || !Array.isArray(message.content)) return out;
  for (const b of message.content) {
    if (!b || typeof b !== "object") continue;
    const src = (b.attachment && typeof b.attachment === "object" ? b.attachment : null) ?? b;
    let p = typeof src.path === "string" ? src.path : "";
    if (!p && b.type === "image" && src.attachmentId && ctx?.get) {
      try {
        p = ctx.get("attachments")?.fileHostPath?.(src) || "";
      } catch {}
    }
    if (p && fs.existsSync(p) && !out.includes(p)) {
      out.push(p);
    }
  }
  return out;
}

export function isRealUserMessage(m) {
  if (!m || m.role !== "user") return false;
  const kind = m.source?.kind;
  if (kind !== "user" && kind !== "human") return false;
  if (Array.isArray(m.content)) return m.content.length > 0;
  return typeof m.content === "string" && m.content.trim().length > 0;
}

export function hasRealUserInput(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  return messages.some(isRealUserMessage);
}

function findLastRealUserMessage(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isRealUserMessage(messages[i])) return messages[i];
  }
  return null;
}

export function buildCompactHistoryContext(messages, currentUserMsgId, maxChars = 3200) {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const pairs = [];
  for (const m of messages) {
    if (!m) continue;
    if (currentUserMsgId && m.id === currentUserMsgId) continue;
    if (m.role === "user" && isRealUserMessage(m)) {
      const t = sanitizeHistoryForWebGemini(extractMessageText(m)).trim();
      if (t) pairs.push(`用户：${t.slice(0, 600)}`);
    } else if (m.role === "assistant") {
      const rawAssistant = stripInternalWebGeminiFooter(extractMessageText(m));
      if (rawAssistant && !isGenericWebGeminiRefusal(rawAssistant)) {
        const t = sanitizeHistoryForWebGemini(rawAssistant).trim();
        if (t) pairs.push(`助手：${t.slice(0, 900)}`);
      }
    }
  }
  if (pairs.length === 0) return "";
  const recent = pairs.slice(-6);
  let acc = "";
  for (let i = recent.length - 1; i >= 0; i--) {
    const next = acc ? `${recent[i]}\n\n${acc}` : recent[i];
    if (next.length > maxChars) break;
    acc = next;
  }
  return acc;
}

function isAuxiliaryTitleRequest(llmOptions) {
  const sys = String(llmOptions?.system || "");
  if (/create a concise title|session-title|title-llm|生成.*标题/i.test(sys)) return true;
  if (Array.isArray(llmOptions?.messages)) {
    for (const m of llmOptions.messages) {
      if (m?.source?.kind === "dsh-session-title-llm") return true;
    }
  }
  return false;
}

export function createDirectTurnQueue(options = {}) {
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();
  const tickets = [];

  function prune() {
    const now = nowFn();
    for (let i = tickets.length - 1; i >= 0; i--) {
      if (now - tickets[i].createdAt > TICKET_TTL_MS) {
        tickets.splice(i, 1);
      }
    }
  }

  function enqueue(ticket) {
    prune();
    // Replace any stale unconsumed ticket for the same session
    if (ticket.sessionId) {
      for (let i = tickets.length - 1; i >= 0; i--) {
        if (tickets[i].sessionId === ticket.sessionId) {
          tickets.splice(i, 1);
        }
      }
    }
    const entry = {
      id: crypto.randomUUID(),
      createdAt: nowFn(),
      ...ticket
    };
    tickets.push(entry);
    return entry;
  }

  function takeMatching(llmOptions) {
    prune();
    if (tickets.length === 0) return null;
    if (isAuxiliaryTitleRequest(llmOptions)) return null;

    const reqSessionId = String(llmOptions?.sessionId ?? "").trim();
    const msgs = Array.isArray(llmOptions?.messages) ? llmOptions.messages : [];
    const msgIds = new Set(msgs.map((m) => m?.id).filter(Boolean));
    const lastUser = findLastRealUserMessage(msgs);
    const lastUserText = lastUser ? extractMessageText(lastUser) : "";

    // Pass 1: exact match on userMessageId (globally unique UUID)
    for (let i = tickets.length - 1; i >= 0; i--) {
      const t = tickets[i];
      if (t.userMessageId && msgIds.has(t.userMessageId)) {
        if (!reqSessionId || !t.sessionId || reqSessionId === t.sessionId) {
          tickets.splice(i, 1);
          return t;
        }
      }
    }

    // Pass 2: match on sessionId + same latest user text (handles hosts where message ids differ)
    if (reqSessionId) {
      for (let i = tickets.length - 1; i >= 0; i--) {
        const t = tickets[i];
        if (t.sessionId === reqSessionId) {
          if (!lastUserText || !t.userText || lastUserText === t.userText) {
            tickets.splice(i, 1);
            return t;
          }
        }
      }
    }

    return null;
  }

  function size() {
    prune();
    return tickets.length;
  }

  return { enqueue, takeMatching, size };
}

export function buildOutsourceSystemReminder(consumed) {
  const m = consumed.modelInfo ?? getWebGeminiModelInfo(consumed.model);
  const t = consumed.thinkingInfo ?? getWebGeminiThinkingInfo(consumed.thinking);
  return [
    `【直通 Gemini 网页免费池】模型：${m.name}`,
    ...(m.id === "auto" ? [] : [`思考强度：${t.label}`]),
    `联网：${consumed.webSearch ? "开启" : "关闭"}`,
    `记录：${consumed.keepHistory ? "保留" : "临时"}`,
    `附带项目：${consumed.attachProject ? "开启" : "按需自动"}`
  ].join(" · ");
}

function resolveSessionCwd(payload, ctx, sessionId) {
  const candidates = [
    payload?.agent?.session?.header?.cwd,
    payload?.agent?.session?.cwd,
    payload?.agent?.cwd,
    payload?.cwd
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  if (sessionId && ctx) {
    try {
      const sess = ctx.get?.("sessions")?.get?.(sessionId) ?? ctx.sessions?.get?.(sessionId);
      const cwd = sess?.header?.cwd ?? sess?.cwd;
      if (typeof cwd === "string" && cwd.trim()) return cwd.trim();
    } catch {}
  }
  return "";
}

export function extractRecentTestSummary(messages, maxChars = 4000) {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const snippets = [];
  const start = Math.max(0, messages.length - 16);
  for (let i = messages.length - 1; i >= start; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "tool") {
      const t = extractMessageText(m);
      if (t) snippets.unshift(t);
    } else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "tool-result" || b.type === "tool_result" || b.type === "command-output") {
          const raw = typeof b.output === "string"
            ? b.output
            : (typeof b.text === "string" ? b.text : (typeof b.content === "string" ? b.content : ""));
          if (raw && raw.trim()) snippets.unshift(raw.trim());
        }
      }
    }
    if (snippets.length >= 3) break;
  }
  if (snippets.length === 0) return "";
  const joined = redactSecrets(snippets.join("\n\n---\n\n")).text.trim();
  if (joined.length <= maxChars) return joined;
  return `...（测试输出前部已略过）\n${joined.slice(joined.length - maxChars)}`;
}

function injectHandoverNoteToMessages(messages, note) {
  if (!Array.isArray(messages) || !note) return messages;
  let targetIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isRealUserMessage(messages[i])) {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx === -1) return messages;
  const target = messages[targetIdx];
  const next = messages.slice();
  if (typeof target.content === "string") {
    next[targetIdx] = { ...target, content: `${note}\n\n${target.content}` };
    return next;
  }
  if (Array.isArray(target.content)) {
    const blocks = target.content.slice();
    const textIdx = blocks.findIndex((b) => b && (b.type === "text" || typeof b.text === "string"));
    if (textIdx >= 0) {
      blocks[textIdx] = { ...blocks[textIdx], text: `${note}\n\n${blocks[textIdx].text || ""}` };
    } else {
      blocks.unshift({ type: "text", text: note });
    }
    next[targetIdx] = { ...target, content: blocks };
    return next;
  }
  return messages;
}

function buildHandoverNoteText(artifact) {
  const roleInfo = getWebGeminiRoleInfo(artifact.role);
  const verdictStr = artifact.verdict && artifact.verdict !== "UNKNOWN" ? artifact.verdict : "无";
  const charText = artifact.charCount > 0 ? `（约 ${artifact.charCount} 字）` : "";
  return [
    `【网页双子星交接便签】上一轮已完成「${roleInfo.name}」（${artifact.actualLabel || "网页双子星"}），结论：${verdictStr}，成品已落盘：${artifact.resultFile}${charText}。`,
    `为节省上下文此处未附全文，如本轮需要请直接用文件读取工具按需查阅。`
  ].join("\n");
}

/**
 * Stage 1 hook (`agent/pre-step`):
 * - When Web Gemini free pool is enabled on step === 1 with real user input: consume
 *   state and enqueue a direct-execution ticket.
 * - When falling back to AGY on step === 1 and an undelivered Web Gemini artifact exists:
 *   attach a minimal 2-line path handover note into the current user message (never full body,
 *   never synthetic `<system-reminder>` messages that dsh-agy-link strips).
 */
export function installOutsourcePreStepHook(ctx, store, writeLog = () => {}, directQueue = null) {
  if (!ctx || typeof ctx.on !== "function") return () => {};
  const queue = directQueue || createDirectTurnQueue();

  const off = ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    if (!decision || decision.kind === "reject" || payload?.signal?.aborted) {
      return decision;
    }
    const step = Number(payload?.step ?? 0);
    if (step !== 1) return decision;
    const incoming = Array.isArray(decision.messages) && decision.messages.length > 0
      ? decision.messages
      : (Array.isArray(payload?.messages) ? payload.messages : []);
    if (!hasRealUserInput(incoming)) return decision;

    const sessionId = String(
      payload?.agent?.session?.id ??
      payload?.agent?.sessionId ??
      payload?.sessionId ??
      ""
    ).trim();
    const cwd = resolveSessionCwd(payload, ctx, sessionId);
    if (cwd) store.setSessionCwd?.(sessionId, cwd);

    const consumed = store.consumeForTurn(sessionId);
    if (!consumed) {
      return decision;
    }

    const lastUserMsg = findLastRealUserMessage(incoming);
    const userText = extractMessageText(lastUserMsg);
    const userMessageId = String(lastUserMsg?.id ?? "").trim();
    const imageFiles = extractImagePathsFromMessage(lastUserMsg, ctx);
    const allHistoryMsgs = Array.isArray(payload?.messages) ? payload.messages : [];
    const historyContext = buildCompactHistoryContext(allHistoryMsgs, userMessageId);
    const testSummary = consumed.role === "review" ? extractRecentTestSummary(allHistoryMsgs) : "";

    const ticket = queue.enqueue({
      sessionId,
      userMessageId,
      userText,
      cwd,
      imageFiles,
      historyContext,
      testSummary,
      consumed
    });

    writeLog("web-gemini direct turn queued", {
      ticketId: ticket.id,
      sessionId: sessionId || "(pending)",
      userMessageId: userMessageId || "(none)",
      cwd: cwd || "(none)",
      role: consumed.role,
      model: consumed.model,
      thinking: consumed.thinking,
      webSearch: consumed.webSearch,
      attachProject: consumed.attachProject,
      onceOnly: consumed.onceOnly,
      keepHistory: consumed.keepHistory,
      continueChat: consumed.continueChat
    });

    return decision;
  });

  return typeof off === "function" ? off : () => {};
}

function splitTextForStreaming(text, chunkSize = 180) {
  const out = [];
  const s = String(text || "");
  for (let i = 0; i < s.length; i += chunkSize) {
    out.push(s.slice(i, i + chunkSize));
  }
  return out;
}

export async function* streamDirectWebGeminiTurn(ticket, llmOptions, deps = {}) {
  const signal = llmOptions?.signal;
  const writeLog = typeof deps.writeLog === "function" ? deps.writeLog : () => {};
  const runner = typeof deps.executeRunner === "function" ? deps.executeRunner : executeWebGeminiDirect;

  const fallbackUser = findLastRealUserMessage(llmOptions?.messages);
  const promptText = (ticket.userText || extractMessageText(fallbackUser) || "").trim();
  const historyContext = ticket.historyContext || buildCompactHistoryContext(llmOptions?.messages, ticket.userMessageId);

  let blockIdx = 0;
  let reasoningAcc = "";
  let reasoningOpen = false;
  let textBlockOpen = false;
  let streamedBodyAcc = "";

  const openReasoning = () => {
    reasoningOpen = true;
    return { type: "block-start", index: blockIdx, blockType: "reasoning" };
  };
  const closeReasoning = () => {
    if (!reasoningOpen) return null;
    reasoningOpen = false;
    const chunk = {
      type: "block-end",
      index: blockIdx,
      block: { type: "reasoning", text: reasoningAcc }
    };
    blockIdx += 1;
    return chunk;
  };
  const ensureTextBlockOpen = () => {
    if (textBlockOpen) return null;
    textBlockOpen = true;
    return { type: "block-start", index: blockIdx, blockType: "text" };
  };

  let finalOutput = "";
  let finalFooterBlock = "";
  let completedOk = false;
  let finalDoneBody = "";

  try {
    yield openReasoning();

    const gen = runner({
      promptText,
      historyContext,
      cwd: ticket.cwd,
      state: ticket.consumed,
      sessionId: ticket.sessionId || llmOptions?.sessionId || "",
      testSummary: ticket.testSummary || "",
      imageFiles: ticket.imageFiles || [],
      mcpConfigPath: deps.mcpConfigPath,
      serverUrl: deps.serverUrl,
      clientFactory: deps.clientFactory,
      signal,
      writeLog
    });

    for await (const ev of gen) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("aborted");
      }
      if (ev.kind === "progress" && ev.text) {
        if (!textBlockOpen) {
          reasoningAcc += ev.text;
          yield { type: "reasoning-delta", index: blockIdx, text: ev.text };
        }
      } else if (ev.kind === "delta" && ev.text) {
        const endR = closeReasoning();
        if (endR) yield endR;
        const startT = ensureTextBlockOpen();
        if (startT) yield startT;
        streamedBodyAcc += ev.text;
        for (const part of splitTextForStreaming(ev.text, 40)) {
          yield { type: "text-delta", index: blockIdx, text: part };
        }
      } else if (ev.kind === "done") {
        completedOk = true;
        finalDoneBody = String(ev.body || "");
        const roleId = normalizeWebGeminiRole(ev.role || ticket.consumed?.role) || "none";
        const verdict = ev.verdict || "UNKNOWN";
        const isRefusal = Boolean(ev.isRefusal) || isGenericWebGeminiRefusal(ev.body);
        if (!isRefusal) {
          deps.store?.setLastArtifact?.(ticket.sessionId, {
            role: roleId,
            resultFile: ev.resultFile || "",
            bundleFile: ev.bundleFile || "",
            actualLabel: ev.actualLabel || "",
            verdict,
            charCount: String(ev.body || "").length,
            url: ev.url || "",
            cwd: ticket.cwd || ""
          });
        }
        const channelLabel = ev.channel === "desktop" ? "官方桌面端 Gemini.app" : "Gemini 网页免费池";
        const footerParts = [
          `${ev.channel === "desktop" ? "🖥️" : "🌐"} 由 **${channelLabel}（${ev.actualLabel}）** 完成`,
          ...(verdict && verdict !== "UNKNOWN" ? [`判定：**${verdict}**`] : []),
          ...(ev.extractMethod === "native-copy" ? ["官方原版 Markdown"] : []),
          `耗时 ${ev.elapsedSec} 秒`,
          `反重力额度消耗：**0**`
        ];
        if (ev.packStats && ev.packStats.includedCount > 0) {
          footerParts.push(`随附脱敏文件 ${ev.packStats.includedCount} 个`);
        }
        const extraLines = [];
        if (ev.qualityReport && (ev.qualityReport.status === "INCOMPLETE" || ev.qualityReport.status === "WARN")) {
          extraLines.push(`> ⚠️ **质量门禁提醒（${ev.qualityReport.status}）**：${(ev.qualityReport.warnings || []).join("；")}`);
        }
        if (isRefusal) {
          extraLines.push(
            `> ⚠️ **温馨提示**：这是谷歌网页版 Gemini 常见的短时服务端波动或静默风控罐头语（并非你的问题不能做）。建议稍等几分钟重试，或打开下方网页记录点「重新生成」；本次**未消耗反重力额度**，也**未覆盖**之前存好的最新方案。`
          );
          if (ev.resultFile) {
            const base = path.basename(ev.resultFile);
            extraLines.push(`> 本次留痕：[${base}](<file://${ev.resultFile}>)（未写入 \`LATEST.json\`）`);
          }
        } else if (ev.resultFile) {
          const base = path.basename(ev.resultFile);
          extraLines.push(`> 已自动存盘：[${base}](<file://${ev.resultFile}>)（新开线程直接说“按刚才网页聊的做”即可接续）`);
        }
        if (ev.url) {
          extraLines.push(`> 网页记录：${ev.url}`);
        }
        finalFooterBlock = ["", "---", `> ${footerParts.join(" · ")}`, ...extraLines].join("\n");
        finalOutput = [ev.body, finalFooterBlock].join("\n");
      } else if (ev.kind === "blocked") {
        if (ev.pageId && deps.store?.rememberPendingPage) {
          deps.store.rememberPendingPage(ticket.sessionId, {
            pageId: ev.pageId,
            cwd: ticket.cwd || "",
            resultFile: ev.resultFile || "",
            url: ev.url || ""
          });
        }
        finalOutput = [
          `### ⚠️ Gemini 网页免费池未能完成本次直通执行`,
          "",
          ev.reason || "网页端执行受阻，请检查 BrowserOS neo 后台标签页。",
          ...(ev.url ? ["", `- 相关页面：${ev.url}`] : []),
          ...(ev.pageId ? ["", `- 一键补抓：待网页写完后直接发 \`/web-gemini fetch ${ev.pageId}\` 即可抓回并归档`] : []),
          "",
          `> 本次严格绕开反重力，**未消耗任何反重力额度**。`
        ].join("\n");
      }
    }

    const endReasoning = closeReasoning();
    if (endReasoning) yield endReasoning;

    if (!finalOutput) {
      finalOutput = "⚠️ Gemini 网页免费池未返回有效正文，请检查 BrowserOS neo 后重试（本次未消耗反重力额度）。";
    }

    if (textBlockOpen) {
      const remaining = completedOk
        ? `${computeFinalStreamTail(streamedBodyAcc, finalDoneBody)}\n${finalFooterBlock}`
        : `\n\n${finalOutput}`;
      if (remaining) {
        for (const part of splitTextForStreaming(remaining, 240)) {
          yield { type: "text-delta", index: blockIdx, text: part };
        }
      }
      const fullStreamedText = `${streamedBodyAcc}${remaining}`;
      yield {
        type: "block-end",
        index: blockIdx,
        block: { type: "text", text: fullStreamedText }
      };
      finalOutput = fullStreamedText;
    } else {
      yield { type: "block-start", index: blockIdx, blockType: "text" };
      for (const part of splitTextForStreaming(finalOutput, 240)) {
        yield { type: "text-delta", index: blockIdx, text: part };
      }
      yield {
        type: "block-end",
        index: blockIdx,
        block: { type: "text", text: finalOutput }
      };
    }

    yield {
      type: "usage",
      usage: { inputTokens: 0, outputTokens: 0 }
    };
    yield {
      type: "finish",
      reason: { kind: "stop" }
    };
    writeLog("web-gemini direct turn finished", {
      sessionId: ticket.sessionId || "(pending)",
      completedOk,
      outputLen: finalOutput.length
    });
  } catch (err) {
    const endReasoning = closeReasoning();
    if (endReasoning) yield endReasoning;

    if (signal?.aborted) {
      writeLog("web-gemini direct turn aborted", { sessionId: ticket.sessionId || "(pending)" });
      yield {
        type: "finish",
        reason: { kind: "aborted" }
      };
      return;
    }

    const msg = err instanceof Error ? err.message : String(err);
    writeLog("web-gemini direct turn failed", { sessionId: ticket.sessionId || "(pending)", error: msg });
    const errText = `⚠️ Gemini 网页免费池直通执行异常：${msg}\n\n> 本次未消耗任何反重力额度。`;
    yield { type: "block-start", index: blockIdx, blockType: "text" };
    yield { type: "text-delta", index: blockIdx, text: errText };
    yield { type: "block-end", index: blockIdx, block: { type: "text", text: errText } };
    yield { type: "usage", usage: { inputTokens: 0, outputTokens: 0 } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

/**
 * Stage 2 hook (`llm/stream` waterfall): intercepts ANY provider (antigravity,
 * 00-effort-direct, etc.) when a direct Web Gemini ticket was queued for this turn.
 * Completely short-circuits `next()` so AGY is NEVER invoked and consumes 0 quota.
 */
export function installOutsourceLlmStreamHook(ctx, store, directQueue, deps = {}) {
  if (!ctx || typeof ctx.on !== "function") return () => {};
  const writeLog = typeof deps.writeLog === "function" ? deps.writeLog : () => {};

  const handler = (llmOptions, next) => {
    const ticket = directQueue?.takeMatching?.(llmOptions);
    if (!ticket) {
      return next();
    }
    writeLog("llm/stream intercepted -> direct Web Gemini (0 AGY quota)", {
      ticketId: ticket.id,
      sessionId: ticket.sessionId || llmOptions?.sessionId || "(none)",
      bypassedProvider: llmOptions?.provider || "(unknown)",
      bypassedModel: llmOptions?.model || "(unknown)",
      webModel: ticket.consumed?.model,
      webThinking: ticket.consumed?.thinking
    });
    return streamDirectWebGeminiTurn(ticket, llmOptions, {
      ...deps,
      store,
      mcpConfigPath: deps.mcpConfigPath ?? store?.mcpConfigPath,
      writeLog
    });
  };

  const off = ctx.on("llm/stream", handler, { global: true });
  return typeof off === "function" ? off : () => {};
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store"
  });
  res.end(body);
}

function isAllowedOutsourceOrigin(req) {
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

function readJsonBody(req, maxBytes = 64 * 1024) {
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
        fail("invalid JSON body", 400);
      }
    });
    req.on("error", (err) => fail(err instanceof Error ? err.message : "read request failed", 400));
  });
}

function compactLatestRecord(rec) {
  if (!rec || typeof rec !== "object") return null;
  return {
    role: rec.role || "none",
    title: rec.title || "",
    verdict: rec.verdict || "UNKNOWN",
    resultFile: rec.resultFile || "",
    url: rec.url || "",
    actualLabel: rec.actualLabel || "",
    charCount: Number(rec.charCount || 0),
    createdAt: rec.createdAt || ""
  };
}

function buildLatestSummaryForApi(cwd) {
  if (!cwd) return null;
  const idx = readLatestIndex(cwd);
  if (!idx || !idx.latest) return null;
  return {
    updatedAt: idx.updatedAt || "",
    lastChatUrl: idx.lastChatUrl || "",
    latest: compactLatestRecord(idx.latest),
    byRole: {
      research: compactLatestRecord(idx.byRole?.research),
      plan: compactLatestRecord(idx.byRole?.plan),
      review: compactLatestRecord(idx.byRole?.review),
      none: compactLatestRecord(idx.byRole?.none)
    }
  };
}

function buildApiPayload(sessionId, state, browser, latestSummary = null, extra = {}) {
  return {
    ok: true,
    version: "0.8.0",
    directMode: true,
    sessionId: sessionId || "",
    state: {
      enabled: Boolean(state.enabled),
      role: normalizeWebGeminiRole(state.role) || "none",
      model: state.model,
      thinking: state.thinking,
      webSearch: Boolean(state.webSearch),
      onceOnly: Boolean(state.onceOnly),
      keepHistory: Boolean(state.keepHistory),
      attachProject: Boolean(state.attachProject),
      continueChat: Boolean(state.continueChat),
      lastChatUrl: String(state.lastChatUrl || ""),
      transport: String(state.transport || ""),
      updatedAt: state.updatedAt || 0,
      lastTriggeredAt: state.lastTriggeredAt || 0
    },
    badge: formatOutsourceShortBadge(state),
    roles: WEB_GEMINI_ROLES,
    models: WEB_GEMINI_MODELS,
    thinkingLevels: WEB_GEMINI_THINKING_LEVELS,
    browser,
    desktop: extra.desktop || { available: false, reason: "" },
    queue: extra.queue || getDefaultWebGeminiQueueStatus(),
    pendingPage: extra.pendingPage || null,
    latest: latestSummary
  };
}

export async function handleOutsourceHttpRequest(req, res, store, writeLog = () => {}, extra = {}) {
  try {
    if (!isAllowedOutsourceOrigin(req)) {
      return sendJson(res, 403, { ok: false, error: "forbidden cross-origin request" });
    }
    const method = String(req.method || "GET").toUpperCase();
    const parsedUrl = new URL(req.url || OUTSOURCE_API_PATH, "http://127.0.0.1");

    const resolveCwd = (sessionId, explicitCwd = "") => {
      const c = String(explicitCwd || "").trim();
      if (c) return c;
      const fromStore = store.getSessionCwd?.(sessionId) || "";
      if (fromStore) return fromStore;
      if (typeof extra.resolveCwdFn === "function") {
        try {
          const r = extra.resolveCwdFn(sessionId);
          if (r) return r;
        } catch {}
      }
      return store.getLastArtifact?.(sessionId)?.cwd || "";
    };

    if (method === "GET") {
      const sessionId = parsedUrl.searchParams.get("sessionId") || "";
      const refresh = parsedUrl.searchParams.get("refresh") === "1" || parsedUrl.searchParams.get("refresh") === "true";
      const explicitCwd = parsedUrl.searchParams.get("cwd") || "";
      const resolvedCwd = resolveCwd(sessionId, explicitCwd);
      if (explicitCwd && sessionId) store.setSessionCwd?.(sessionId, explicitCwd);
      const state = store.getEffective(sessionId);
      const [browser, desktop] = await Promise.all([
        store.probeBrowser(refresh),
        typeof store.probeDesktop === "function" ? store.probeDesktop(refresh) : Promise.resolve({ available: false, reason: "" })
      ]);
      const latestSummary = buildLatestSummaryForApi(resolvedCwd);
      const pendingPage = store.getLastPendingPage?.(sessionId) ?? null;
      return sendJson(res, 200, buildApiPayload(sessionId, state, browser, latestSummary, { desktop, pendingPage }));
    }

    if (method === "POST") {
      const body = await readJsonBody(req);
      const sessionId = String(body?.sessionId ?? parsedUrl.searchParams.get("sessionId") ?? "").trim();
      const explicitCwd = String(body?.cwd ?? parsedUrl.searchParams.get("cwd") ?? "").trim();
      if (explicitCwd && sessionId) store.setSessionCwd?.(sessionId, explicitCwd);
      const patch = {};
      if (body?.enabled !== undefined) patch.enabled = body.enabled;
      if (body?.role !== undefined) patch.role = body.role;
      if (body?.model !== undefined) patch.model = body.model;
      if (body?.thinking !== undefined) patch.thinking = body.thinking;
      if (body?.webSearch !== undefined) patch.webSearch = body.webSearch;
      if (body?.onceOnly !== undefined) patch.onceOnly = body.onceOnly;
      if (body?.keepHistory !== undefined) patch.keepHistory = body.keepHistory;
      if (body?.attachProject !== undefined) patch.attachProject = body.attachProject;
      if (body?.continueChat !== undefined) patch.continueChat = body.continueChat;
      if (body?.lastChatUrl !== undefined) patch.lastChatUrl = body.lastChatUrl;
      if (body?.transport !== undefined) patch.transport = body.transport;

      const updated = store.update(sessionId, patch);
      const [browser, desktop] = await Promise.all([
        store.probeBrowser(Boolean(body?.refresh)),
        typeof store.probeDesktop === "function" ? store.probeDesktop(Boolean(body?.refresh)) : Promise.resolve({ available: false, reason: "" })
      ]);
      const resolvedCwd = resolveCwd(sessionId, explicitCwd);
      const latestSummary = buildLatestSummaryForApi(resolvedCwd);
      const pendingPage = store.getLastPendingPage?.(sessionId) ?? null;
      writeLog("outsource state updated via HTTP", {
        sessionId: sessionId || OUTSOURCE_PENDING_SESSION,
        enabled: updated.enabled,
        role: updated.role,
        model: updated.model,
        thinking: updated.thinking,
        webSearch: updated.webSearch,
        attachProject: updated.attachProject,
        onceOnly: updated.onceOnly,
        keepHistory: updated.keepHistory,
        continueChat: updated.continueChat,
        transport: updated.transport
      });
      return sendJson(res, 200, buildApiPayload(sessionId, updated, browser, latestSummary, { desktop, pendingPage }));
    }

    return sendJson(res, 405, { ok: false, error: `Method ${method} not allowed` });
  } catch (err) {
    writeLog("outsource HTTP error", String(err));
    return sendJson(res, err?.status || 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

function parseBoolFlag(val) {
  const s = String(val ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "on" || s === "yes" || s === "开" || s === "是";
}

function isBoolToken(val) {
  const s = String(val ?? "").trim().toLowerCase();
  return s === "1" || s === "0" || s === "true" || s === "false" || s === "on" || s === "off" || s === "yes" || s === "no";
}

function formatStatusReply(st, browser, latestIdx = null) {
  const m = getWebGeminiModelInfo(st.model);
  const t = getWebGeminiThinkingInfo(st.thinking);
  const roleId = normalizeWebGeminiRole(st.role) || "none";
  const r = getWebGeminiRoleInfo(roleId);
  const channelText = st.enabled
    ? `**Gemini 网页免费池 · 真直通（0 消耗反重力）**（\`${m.name}\`${m.id === "auto" ? "" : ` · 思考：${t.label}`}${roleId !== "none" ? ` · 角色：${r.label}` : ""}${st.webSearch ? " · 联网" : ""}${st.attachProject ? " · 附带本项目" : ""}${st.continueChat ? " · 续聊原网页" : ""}）`
    : `**反重力模型池**（默认主模型）`;
  const continueUrlHint = st.lastChatUrl || latestIdx?.lastChatUrl || "";
  const continueLine = st.continueChat
    ? (continueUrlHint ? `\n- 原网页续聊目标：${continueUrlHint}` : `\n- 原网页续聊：已开启（当前尚无历史链接，发送时将自动降级为新开对话）`)
    : "";
  const tag = `[wg:v=6;enabled=${st.enabled ? 1 : 0};model=${st.model};thinking=${st.thinking};search=${st.webSearch ? 1 : 0};once=${st.onceOnly ? 1 : 0};keep=${st.keepHistory ? 1 : 0};proj=${st.attachProject ? 1 : 0};conn=${browser.connected ? 1 : 0}]`;
  return [
    `### 双池切换状态`,
    `- 当前通道：${channelText}`,
    `- 执行通道：${st.transport === "desktop" ? "仅官方桌面端 Gemini.app（不回退）" : st.transport === "web" ? "仅专属浏览器网页版" : "自动（官方桌面端 Gemini.app 优先，网页版备用）"}（切换：\`/web-gemini transport=desktop|web|auto\`）`,
    `- 专属浏览器（BrowserOS neo）：${browser.connected ? `🟢 已连接（${browser.host}:${browser.port}）` : `⚪ 未连接（${browser.host}:${browser.port}）`}`,
    `- 开关：角色=${r.label} · ${st.onceOnly ? "仅本次生效" : "持续生效"} · ${st.keepHistory ? "保留网页记录" : "无痕临时对话"} · ${st.attachProject ? "附带当前项目" : "项目按需自动附带"} · 续聊=${st.continueChat ? "开启" : "关闭"}${continueLine}`,
    `<!-- ${tag} -->`
  ].join("\n");
}

function formatLatestReply(cwd) {
  const idx = readLatestIndex(cwd);
  if (!idx || !idx.latest) {
    return {
      kind: "success",
      text: `当前目录（\`${cwd || "(未指定)"}\`）暂未生成 \`双子星外包成果/LATEST.json\` 记录。请先用网页双子星完成至少一次任务。`
    };
  }
  const lines = [
    `### 双子星跨线程最新成果索引（\`LATEST.json\`）`,
    `- 更新时间：${idx.updatedAt || "未知"}`,
    ...(idx.lastChatUrl ? [`- 可续聊网页链接：${idx.lastChatUrl}`] : []),
    ""
  ];
  const entries = [
    ["最新完成", idx.latest],
    ["最近规划 (plan)", idx.byRole?.plan],
    ["最近复核 (review)", idx.byRole?.review],
    ["最近调研 (research)", idx.byRole?.research]
  ];
  for (const [label, item] of entries) {
    if (!item || !item.resultFile) continue;
    const verdictStr = item.verdict && item.verdict !== "UNKNOWN" ? ` · 判定：**${item.verdict}**` : "";
    const urlStr = item.url ? ` · [网页链接](${item.url})` : "";
    lines.push(`- **${label}**：[${path.basename(item.resultFile)}](<file://${item.resultFile}>)（${item.actualLabel || "网页双子星"}${verdictStr} · ${item.charCount || 0} 字${urlStr}）`);
    lines.push(`  - 路径：\`${item.resultFile}\``);
  }
  return { kind: "success", text: lines.join("\n") };
}

export async function handleWebGeminiCommand(rawInput, sessionId, store, writeLog = () => {}, extra = {}) {
  const input = String(rawInput ?? "").trim();
  const tokens = input ? input.split(/\s+/).filter(Boolean) : [];
  const first = (tokens[0] || "").toLowerCase();
  const resolvedCwd = extra.cwd || store.getSessionCwd?.(sessionId) || "";
  if (extra.cwd && sessionId) store.setSessionCwd?.(sessionId, extra.cwd);

  if (first === "latest" || first === "最新" || first === "交接") {
    return formatLatestReply(resolvedCwd);
  }

  if (first === "doctor" || first === "体检" || first === "诊断") {
    const diagFn = typeof extra.diagnoseFn === "function" ? extra.diagnoseFn : diagnoseWebGeminiEnvironment;
    const report = await diagFn({
      cwd: resolvedCwd,
      mcpConfigPath: store?.mcpConfigPath
    });
    const q = report.queue || {};
    const qText = q.busy
      ? `🟡 占用中（${q.activeLabel || "运行中"} · 排队 ${q.waitingCount || 0}）`
      : (q.cooldownRemainMs > 0 ? `🫧 冷却中（剩余 ${Math.ceil(q.cooldownRemainMs / 1000)} 秒）` : "🟢 空闲就绪");
    const lines = [
      "### 🩺 Gemini 免费池双通道健康体检",
      `- 官方桌面端（Gemini.app）：${report.desktop?.available ? `🟢 就绪（${report.desktop.title || report.desktop.reason}）` : `⚪ 不可用（${report.desktop?.reason || "未运行"}）`}`,
      `- 专属浏览器（BrowserOS neo）：${report.web?.available ? `🟢 在线（${report.web.mcpUrl} · 延迟 ${report.web.latencyMs}ms · 已开 Gemini 标签 ${report.web.geminiTabCount} 个）` : `⚪ 离线（${report.web?.reason || "连接失败"}）`}`,
      `- 同账号防风控排队锁：${qText}`,
      ...(report.latest
        ? [`- 最近成品：${report.latest.actualLabel || "双子星"} · 门禁 **${report.latest.qualityStatus || "PASS"}** · ${report.latest.charCount} 字 · [${path.basename(report.latest.resultFile)}](<file://${report.latest.resultFile}>)`]
        : []),
      "",
      ...((report.recommendations || []).map((r) => `> 💡 ${r}`))
    ];
    return { kind: report.ok ? "success" : "error", text: lines.join("\n") };
  }

  if (first === "fetch" || first === "pull" || first === "抓回" || first === "补抓") {
    const saved = store.getLastPendingPage?.(sessionId) ?? null;
    const rawPage = tokens[1] || (saved?.pageId ? String(saved.pageId) : "");
    const pageId = Number(rawPage);
    if (!Number.isFinite(pageId) || pageId <= 0) {
      return { kind: "error", text: "请提供要补抓的标签页编号，例如 `/web fetch 184`。" };
    }
    const fetchFn = typeof extra.fetchPageFn === "function" ? extra.fetchPageFn : fetchWebGeminiPage;
    try {
      const res = await fetchFn({
        pageId,
        cwd: resolvedCwd || saved?.cwd || "",
        resultFile: saved?.resultFile || "",
        mcpConfigPath: store?.mcpConfigPath
      });
      if (!res?.ok || res?.blocked) {
        return { kind: "error", text: `补抓失败（pageId=${pageId}）：${res?.reason || "页面受阻或已关闭"}。` };
      }
      if (!res.done) {
        if (res.streamError) {
          const preview = res.partialBody
            ? `\n\n#### 已生成的部分正文（供参考，未写入 \`LATEST.json\`）\n\n${res.partialBody.slice(0, 3000)}${res.partialBody.length > 3000 ? "\n\n…（已截断）" : ""}`
            : "";
          return {
            kind: "error",
            text: `⚠️ 后台标签页 \`pageId=${pageId}\` 生成中途报错中断（已输出约 ${res.partialLen || 0} 字${res.isGenerating ? "，停止按钮处于假死状态" : ""}），请在 BrowserOS neo 中点击「重试」或重新发起。${res.url ? `\n- 相关页面：${res.url}` : ""}${preview}`
          };
        }
        return {
          kind: "success",
          text: `⏳ 后台标签页 \`pageId=${pageId}\` 仍在思考/输出中（当前约 ${res.partialLen || 0} 字），请稍后再发 \`/web fetch ${pageId}\`。`
        };
      }
      const footer = [
        "",
        "---",
        `> 🌐 已从 **Gemini 网页免费池（pageId=${pageId}）** 补抓完整正文（共 ${res.body.length} 字 · 反重力额度消耗：**0**）`,
        ...(res.resultFile ? [`> 成品归档：[${path.basename(res.resultFile)}](<file://${res.resultFile}>)`] : []),
        ...(res.url ? [`> 网页记录：${res.url}`] : [])
      ].join("\n");
      writeLog("/web-gemini fetch succeeded", { pageId, len: res.body.length, resultFile: res.resultFile });
      return { kind: "success", text: `${res.body}${footer}` };
    } catch (err) {
      return { kind: "error", text: `补抓失败（pageId=${pageId}）：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  if (!first || first === "status" || first === "probe" || first === "状态") {
    const force = first === "probe";
    const st = store.getEffective(sessionId);
    const browser = await store.probeBrowser(force);
    const latestIdx = resolvedCwd ? readLatestIndex(resolvedCwd) : null;
    return { kind: "success", text: formatStatusReply(st, browser, latestIdx) };
  }

  const patch = {};
  let hasChange = false;
  let explicitEnabled = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const lower = tok.toLowerCase();
    const nextTok = tokens[i + 1];

    if (lower === "off" || lower === "close" || lower === "agy" || lower === "antigravity" || lower === "关闭" || lower === "反重力") {
      patch.enabled = false;
      explicitEnabled = true;
      hasChange = true;
      continue;
    }
    if (lower === "on" || lower === "web" || lower === "open" || lower === "开启" || lower === "网页") {
      patch.enabled = true;
      explicitEnabled = true;
      hasChange = true;
      continue;
    }
    if (PRESET_MAP.has(lower)) {
      Object.assign(patch, PRESET_MAP.get(lower));
      explicitEnabled = true;
      hasChange = true;
      continue;
    }
    if (COMBO_SHORTHANDS.has(lower)) {
      Object.assign(patch, COMBO_SHORTHANDS.get(lower));
      explicitEnabled = true;
      hasChange = true;
      continue;
    }
    if (lower === "continue" || lower === "续聊") {
      if (nextTok && isBoolToken(nextTok)) {
        patch.continueChat = parseBoolFlag(nextTok);
        i += 1;
      } else {
        patch.continueChat = true;
      }
      if (patch.continueChat) {
        patch.keepHistory = true;
        if (!explicitEnabled) patch.enabled = true;
      }
      hasChange = true;
      continue;
    }
    if (lower.startsWith("continue=")) {
      patch.continueChat = parseBoolFlag(lower.slice(9));
      if (patch.continueChat) patch.keepHistory = true;
      hasChange = true;
      continue;
    }
    if (lower.startsWith("role=")) {
      const r = normalizeWebGeminiRole(lower.slice(5));
      if (!r) return { kind: "error", text: `不支持的角色：\`${tok}\`（可选：none / research / plan / review）。` };
      patch.role = r;
      hasChange = true;
      continue;
    }
    if (lower === "role" && nextTok) {
      const r = normalizeWebGeminiRole(nextTok);
      if (!r) return { kind: "error", text: `不支持的角色：\`${nextTok}\`（可选：none / research / plan / review）。` };
      patch.role = r;
      i += 1;
      hasChange = true;
      continue;
    }
    if (lower.startsWith("transport=") || lower.startsWith("channel=") || lower.startsWith("通道=")) {
      const rawTr = lower.slice(lower.indexOf("=") + 1);
      const tr = normalizeWebGeminiTransport(rawTr);
      if (!tr) return { kind: "error", text: `不支持的通道：\`${tok}\`（可选：auto / desktop / web）。` };
      patch.transport = tr;
      hasChange = true;
      continue;
    }
    if ((lower === "transport" || lower === "channel" || lower === "通道") && nextTok) {
      const tr = normalizeWebGeminiTransport(nextTok);
      if (!tr) return { kind: "error", text: `不支持的通道：\`${nextTok}\`（可选：auto / desktop / web）。` };
      patch.transport = tr;
      i += 1;
      hasChange = true;
      continue;
    }
    if (lower === "desktop" || lower === "桌面" || lower === "桌面端") {
      patch.transport = "desktop";
      if (!explicitEnabled) patch.enabled = true;
      hasChange = true;
      continue;
    }
    if (lower.startsWith("enabled=")) {
      patch.enabled = parseBoolFlag(lower.slice(8));
      explicitEnabled = true;
      hasChange = true;
      continue;
    }
    if (lower.startsWith("model=")) {
      const m = normalizeWebGeminiModel(lower.slice(6));
      if (!m) return { kind: "error", text: `不支持的网页模型：\`${tok}\`（可选：carbon / neon / hydrogen / auto）。` };
      patch.model = m;
      hasChange = true;
      continue;
    }
    if (lower === "model" && nextTok) {
      const m = normalizeWebGeminiModel(nextTok);
      if (!m) return { kind: "error", text: `不支持的网页模型：\`${nextTok}\`（可选：carbon / neon / hydrogen / auto）。` };
      patch.model = m;
      i += 1;
      hasChange = true;
      continue;
    }
    if (lower.startsWith("thinking=") || lower.startsWith("effort=")) {
      const rawT = lower.includes("thinking=") ? lower.slice(9) : lower.slice(7);
      const t = normalizeWebGeminiThinking(rawT);
      if (!t) return { kind: "error", text: `不支持的思考强度：\`${tok}\`（可选：low / medium / high）。` };
      patch.thinking = t;
      hasChange = true;
      continue;
    }
    if ((lower === "thinking" || lower === "effort") && nextTok) {
      const t = normalizeWebGeminiThinking(nextTok);
      if (!t) return { kind: "error", text: `不支持的思考强度：\`${nextTok}\`（可选：low / medium / high）。` };
      patch.thinking = t;
      i += 1;
      hasChange = true;
      continue;
    }
    if (lower.startsWith("search=") || lower.startsWith("websearch=")) {
      const rawS = lower.includes("websearch=") ? lower.slice(10) : lower.slice(7);
      patch.webSearch = parseBoolFlag(rawS);
      hasChange = true;
      continue;
    }
    if ((lower === "search" || lower === "websearch") && nextTok && isBoolToken(nextTok)) {
      patch.webSearch = parseBoolFlag(nextTok);
      i += 1;
      hasChange = true;
      continue;
    }
    if (lower.startsWith("once=")) {
      patch.onceOnly = parseBoolFlag(lower.slice(5));
      hasChange = true;
      continue;
    }
    if (lower === "once" && nextTok && isBoolToken(nextTok)) {
      patch.onceOnly = parseBoolFlag(nextTok);
      i += 1;
      hasChange = true;
      continue;
    }
    if (lower.startsWith("keep=")) {
      patch.keepHistory = parseBoolFlag(lower.slice(5));
      hasChange = true;
      continue;
    }
    if (lower === "keep" && nextTok && isBoolToken(nextTok)) {
      patch.keepHistory = parseBoolFlag(nextTok);
      i += 1;
      hasChange = true;
      continue;
    }
    if (lower.startsWith("project=") || lower.startsWith("proj=") || lower.startsWith("attach=")) {
      const idx = lower.indexOf("=");
      patch.attachProject = parseBoolFlag(lower.slice(idx + 1));
      hasChange = true;
      continue;
    }
    if ((lower === "project" || lower === "proj" || lower === "attach") && nextTok && isBoolToken(nextTok)) {
      patch.attachProject = parseBoolFlag(nextTok);
      i += 1;
      hasChange = true;
      continue;
    }
    const maybeModel = normalizeWebGeminiModel(tok);
    if (maybeModel) {
      patch.model = maybeModel;
      if (!explicitEnabled) patch.enabled = true;
      hasChange = true;
      continue;
    }
    const maybeThink = normalizeWebGeminiThinking(tok);
    if (maybeThink) {
      patch.thinking = maybeThink;
      hasChange = true;
      continue;
    }
    return {
      kind: "error",
      text: `未识别参数 \`${tok}\`。用法示例：\`/web plan\`、\`/web research\`、\`/web review\`、\`/web ch\`、\`/web latest\`、\`/web continue\` 或 \`/web off\`。`
    };
  }

  if (!hasChange) {
    return { kind: "error", text: "请提供切换参数，例如 `/web plan`、`/web ch` 或 `/web off`。" };
  }

  const updated = store.update(sessionId, patch);
  const browser = await store.probeBrowser(false);
  const latestIdx = resolvedCwd ? readLatestIndex(resolvedCwd) : null;
  writeLog("/web-gemini updated", { sessionId: sessionId || OUTSOURCE_PENDING_SESSION, ...updated });
  return { kind: "success", text: formatStatusReply(updated, browser, latestIdx) };
}
