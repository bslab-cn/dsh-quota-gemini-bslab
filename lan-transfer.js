import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const TICKET_TTL_MS = 5 * 60 * 1000;
const IDLE_SHUTDOWN_MS = 10 * 60 * 1000;
const MAX_ACTIVE_TICKETS = 64;

const BLOCKED_SEGMENTS = [
  "/.ssh/",
  "/.aws/",
  "/.gnupg/",
  "/library/keychains/",
  "/library/cookies/",
  "/.credentials",
];

const BLOCKED_BASENAMES = new Set([
  ".env",
  ".env.local",
  ".env.production",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  ".netrc",
  ".npmrc",
]);

function isPrivateLanIpv4(addr) {
  if (typeof addr !== "string") return false;
  if (addr.startsWith("192.168.")) return true;
  if (addr.startsWith("10.")) return true;
  const m = /^172\.(\d+)\./.exec(addr);
  if (m) {
    const n = Number(m[1]);
    return n >= 16 && n <= 31;
  }
  return false;
}

export function listLanIpv4Addresses() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    if (!Array.isArray(list)) continue;
    const lower = name.toLowerCase();
    // 跳过回环和虚拟 VPN 隧道网卡，优先 WiFi/以太网
    if (lower.startsWith("lo") || lower.startsWith("utun") || lower.startsWith("awdl") || lower.startsWith("llw") || lower.startsWith("bridge")) {
      continue;
    }
    for (const info of list) {
      if (!info || info.internal || info.family !== "IPv4") continue;
      if (!isPrivateLanIpv4(info.address)) continue;
      const priority = lower === "en0" ? 0 : lower.startsWith("en") ? 1 : 2;
      candidates.push({ address: info.address, priority });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority);
  return Array.from(new Set(candidates.map((c) => c.address)));
}

export function isBlockedSensitivePath(targetPath) {
  const normalized = String(targetPath || "").replaceAll("\\", "/");
  const lowerFull = normalized.toLowerCase();
  for (const seg of BLOCKED_SEGMENTS) {
    if (lowerFull.includes(seg)) {
      return true;
    }
  }
  const base = path.posix.basename(normalized).toLowerCase();
  return BLOCKED_BASENAMES.has(base);
}

export function validateTransferFilePath(rawPath) {
  const cleaned = String(rawPath || "").trim().replace(/^file:\/\//, "").split("#")[0];
  if (!cleaned || !path.isAbsolute(cleaned)) {
    return { ok: false, error: "仅支持绝对路径文件" };
  }
  let realPath;
  try {
    realPath = fs.realpathSync(cleaned);
  } catch {
    return { ok: false, error: "文件不存在或无法读取" };
  }
  const home = fs.realpathSync(os.homedir());
  const tmpDir = fs.realpathSync(os.tmpdir());
  const inAllowedRoot =
    realPath === home ||
    realPath.startsWith(home + path.sep) ||
    realPath.startsWith(tmpDir + path.sep) ||
    realPath.startsWith("/tmp/");
  if (!inAllowedRoot) {
    return { ok: false, error: "路径不在允许局域网直传的范围内" };
  }
  if (isBlockedSensitivePath(realPath)) {
    return { ok: false, error: "出于安全策略，禁止直传敏感凭据文件" };
  }
  let stat;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return { ok: false, error: "无法读取文件属性" };
  }
  if (!stat.isFile()) {
    return { ok: false, error: "目标不是普通文件" };
  }
  return { ok: true, realPath, size: stat.size, name: path.basename(realPath) };
}

export function createLanTransferServer() {
  /** @type {http.Server | null} */
  let server = null;
  let boundPort = 0;
  let idleTimer = null;
  /** @type {Map<string, { realPath: string, size: number, name: string, expiresAt: number }>} */
  const tickets = new Map();

  function pruneExpired() {
    const now = Date.now();
    for (const [token, entry] of tickets.entries()) {
      if (now > entry.expiresAt) tickets.delete(token);
    }
  }

  function touchIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      pruneExpired();
      if (tickets.size === 0 && server) {
        try {
          server.close();
        } catch {}
        server = null;
        boundPort = 0;
      }
    }, IDLE_SHUTDOWN_MS);
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  }

  function handleRequest(req, res) {
    touchIdleTimer();
    pruneExpired();
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    if (urlObj.pathname === "/ping") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (urlObj.pathname !== "/file") {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const token = urlObj.searchParams.get("token") || "";
    const entry = tickets.get(token);
    if (!entry || Date.now() > entry.expiresAt) {
      tickets.delete(token);
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    let stat;
    try {
      stat = fs.statSync(entry.realPath);
    } catch {
      res.writeHead(404);
      res.end("File Gone");
      return;
    }
    const total = stat.size;
    const rangeHeader = req.headers.range;
    if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
      const [startStr, endStr] = rangeHeader.replace("bytes=", "").split("-");
      const start = startStr ? Number(startStr) : 0;
      const end = endStr ? Math.min(Number(endStr), total - 1) : total - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || end >= total) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
      });
      const stream = fs.createReadStream(entry.realPath, { start, end });
      stream.on("error", () => { try { res.destroy(); } catch {} });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(total),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    });
    const stream = fs.createReadStream(entry.realPath);
    stream.on("error", () => { try { res.destroy(); } catch {} });
    stream.pipe(res);
  }

  async function ensureListening() {
    if (server && boundPort > 0) return boundPort;
    return await new Promise((resolve, reject) => {
      const srv = http.createServer(handleRequest);
      srv.on("error", reject);
      srv.listen(0, "0.0.0.0", () => {
        const addr = srv.address();
        boundPort = typeof addr === "object" && addr ? addr.port : 0;
        server = srv;
        touchIdleTimer();
        resolve(boundPort);
      });
    });
  }

  async function issueTicket(rawPath) {
    const checked = validateTransferFilePath(rawPath);
    if (!checked.ok) return { ok: false, error: checked.error };
    const ips = listLanIpv4Addresses();
    if (ips.length === 0) {
      return { ok: false, error: "电脑当前未检测到局域网 IPv4 地址" };
    }
    const port = await ensureListening();
    pruneExpired();
    if (tickets.size >= MAX_ACTIVE_TICKETS) {
      const oldestKey = tickets.keys().next().value;
      if (oldestKey) tickets.delete(oldestKey);
    }
    const token = crypto.randomBytes(24).toString("hex");
    tickets.set(token, {
      realPath: checked.realPath,
      size: checked.size,
      name: checked.name,
      expiresAt: Date.now() + TICKET_TTL_MS,
    });
    touchIdleTimer();
    const urls = ips.map((ip) => `http://${ip}:${port}/file?token=${token}`);
    return {
      ok: true,
      urls,
      size: checked.size,
      name: checked.name,
      expiresInSec: Math.floor(TICKET_TTL_MS / 1000),
    };
  }

  function dispose() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    tickets.clear();
    if (server) {
      try {
        server.close();
      } catch {}
      server = null;
      boundPort = 0;
    }
  }

  return { issueTicket, dispose };
}
