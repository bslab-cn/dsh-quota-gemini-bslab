import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const FREEFALL_SCREEN_API_PATH = "/api/dsh-go-effort/freefall-screen";

const DEFAULT_FREEFALL_DIR = "/Users/leidai/Documents/computeruse/freefall";
const WORKER_IDLE_MS = 20_000;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Long-lived lightweight Python helper script using Freefall's native
 * ScreenCaptureKit backend + Brain Unix socket bridge. Stays warm while
 * the phone is actively viewing, and auto-exits after idle to keep 0% idle cost.
 */
const HELPER_SCRIPT = String.raw`
import asyncio, base64, io, json, os, sys, time
from freefall.capture.backends import make_backend
from freefall.capture.displays import list_displays
from freefall.mcp import Bridge

backend = make_backend()
bridge = Bridge()

def pick_display_obj(display_id):
    displays = list_displays()
    if not displays:
        return None, []
    if display_id:
        for d in displays:
            if d.display_id == display_id:
                return d, displays
    # Prefer secondary / virtual display first so main screen stays private by default.
    non_main = [d for d in displays if not getattr(d, "is_main", False)]
    chosen = non_main[0] if non_main else displays[0]
    return chosen, displays

def serialize_displays(displays):
    out = []
    for idx, d in enumerate(displays):
        out.append({
            "index": idx + 1,
            "displayId": int(d.display_id),
            "width": int(d.width_pt),
            "height": int(d.height_pt),
            "x": int(d.x),
            "y": int(d.y),
            "scale": float(getattr(d, "scale", 1.0)),
            "isMain": bool(getattr(d, "is_main", idx == 0)),
        })
    return out

async def handle(req):
    action = req.get("action")
    if action == "status":
        chosen, displays = pick_display_obj(req.get("displayId"))
        brain_ok = False
        mode = None
        try:
            tasks = await bridge.call("tasks")
            brain_ok = True
        except Exception:
            tasks = []
        return {
            "ok": True,
            "brainRunning": brain_ok,
            "defaultDisplayId": int(chosen.display_id) if chosen else None,
            "displays": serialize_displays(displays),
            "tasksCount": len(tasks) if isinstance(tasks, list) else 0,
            "mode": mode,
        }

    if action == "frame":
        t0 = time.monotonic()
        display_id = req.get("displayId")
        max_edge = max(360, min(1920, int(req.get("maxEdge") or 1080)))
        quality = max(35, min(92, int(req.get("quality") or 72)))
        chosen, displays = pick_display_obj(display_id)
        if chosen is None:
            return {"ok": False, "error": "no active display"}
        img = backend.grab(chosen, max_edge)
        buf = io.BytesIO()
        img.convert("RGB").save(buf, format="JPEG", quality=quality, optimize=False)
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        return {
            "ok": True,
            "displayId": int(chosen.display_id),
            "width": int(chosen.width_pt),
            "height": int(chosen.height_pt),
            "originX": int(chosen.x),
            "originY": int(chosen.y),
            "frameMs": elapsed_ms,
            "jpegBase64": base64.b64encode(buf.getvalue()).decode("ascii"),
        }

    if action == "tap":
        x = int(round(float(req["x"])))
        y = int(round(float(req["y"])))
        if req.get("rightClick"):
            cmd = f"right_click {x} {y}"
        elif req.get("doubleTap"):
            cmd = f"double_click {x} {y}"
        else:
            cmd = f"click {x} {y}"
        res = await bridge.call("act", lines=[cmd])
        return {"ok": True, "command": cmd, "result": res}

    if action == "type":
        text = str(req.get("text") or "")
        if not text:
            return {"ok": False, "error": "empty text"}
        escaped = json.dumps(text, ensure_ascii=False)
        lines = [f"type {escaped}"]
        if req.get("submit"):
            lines.append("press return")
        res = await bridge.call("act", lines=lines)
        return {"ok": True, "result": res}

    if action == "key":
        key = str(req.get("key") or "").strip()
        if not key or len(key) > 32:
            return {"ok": False, "error": "invalid key"}
        res = await bridge.call("act", lines=[f"press {key}"])
        return {"ok": True, "result": res}

    if action == "stop":
        res = await bridge.call("stop")
        return {"ok": True, "result": res}

    if action == "set_mode":
        mode = str(req.get("mode") or "").strip()
        if mode not in ("dry_run", "background", "live"):
            return {"ok": False, "error": "invalid mode"}
        res = await bridge.call("set_mode", mode=mode)
        return {"ok": True, "mode": mode, "result": res}

    if action == "run_task":
        text = str(req.get("text") or "").strip()
        if not text:
            return {"ok": False, "error": "empty task text"}
        res = await bridge.call("run_task", text=text)
        return {"ok": True, "result": res}

    return {"ok": False, "error": f"unknown action: {action}"}

async def main():
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=32 << 20)
    protocol = asyncio.StreamReaderProtocol(reader)
    await loop.connect_read_pipe(lambda: protocol, sys.stdin)
    while True:
        raw = await reader.readline()
        if not raw:
            break
        line = raw.decode("utf-8", errors="replace").strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            out = await handle(req)
        except Exception as e:
            out = {"ok": False, "error": str(e)}
        out["id"] = req_id
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        sys.stdout.flush()

asyncio.run(main())
`;

function resolveFreefallPython(freefallDir = DEFAULT_FREEFALL_DIR) {
  const venvPy = path.join(freefallDir, ".venv", "bin", "python");
  if (fs.existsSync(venvPy)) return venvPy;
  return null;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("request body too large");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

export function createFreefallScreenController({
  freefallDir = DEFAULT_FREEFALL_DIR,
  writeLog = () => {},
} = {}) {
  let proc = null;
  let stdoutBuf = "";
  let nextId = 1;
  let idleTimer = null;
  const pending = new Map();

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleShutdown() {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      if (pending.size === 0 && proc) {
        try {
          proc.kill("SIGTERM");
        } catch {}
        proc = null;
      }
    }, WORKER_IDLE_MS);
  }

  function rejectAllPending(err) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  function ensureWorker() {
    if (proc && !proc.killed && proc.exitCode === null) {
      return proc;
    }
    const py = resolveFreefallPython(freefallDir);
    if (!py) {
      throw new Error(`Freefall Python venv not found under ${freefallDir}`);
    }
    stdoutBuf = "";
    const child = spawn(py, ["-u", "-c", HELPER_SCRIPT], {
      cwd: freefallDir,
      env: { ...process.env, FREEFALL_PORT: process.env.FREEFALL_PORT || "8765" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          const entry = pending.get(msg.id);
          if (entry) {
            pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.resolve(msg);
          }
        } catch (err) {
          writeLog("freefall-screen: malformed helper stdout", { error: String(err) });
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) writeLog("freefall-screen helper stderr", { text: text.slice(0, 300) });
    });
    child.on("exit", (code) => {
      if (proc === child) proc = null;
      rejectAllPending(new Error(`freefall-screen helper exited (${code ?? "signal"})`));
    });
    proc = child;
    return child;
  }

  function callWorker(payload, timeoutMs = REQUEST_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = ensureWorker();
      } catch (err) {
        reject(err);
        return;
      }
      clearIdleTimer();
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("freefall-screen request timeout"));
      }, timeoutMs);
      pending.set(id, {
        resolve: (val) => {
          scheduleIdleShutdown();
          resolve(val);
        },
        reject: (err) => {
          scheduleIdleShutdown();
          reject(err);
        },
        timer,
      });
      try {
        child.stdin.write(JSON.stringify({ ...payload, id }) + "\n");
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async function handleHttpRequest(req, res) {
    try {
      const url = new URL(req.url || FREEFALL_SCREEN_API_PATH, "http://127.0.0.1");
      if (req.method === "GET") {
        const action = url.searchParams.get("action") || "status";
        const displayParam = url.searchParams.get("display");
        const displayId = displayParam ? Number(displayParam) : undefined;
        if (action === "frame") {
          const maxEdge = Number(url.searchParams.get("maxEdge") || 1080);
          const quality = Number(url.searchParams.get("quality") || 72);
          const result = await callWorker({ action: "frame", displayId, maxEdge, quality });
          if (!result?.ok || !result.jpegBase64) {
            return sendJson(res, 502, { ok: false, error: result?.error || "capture failed" });
          }
          const jpeg = Buffer.from(result.jpegBase64, "base64");
          res.writeHead(200, {
            "Content-Type": "image/jpeg",
            "Content-Length": String(jpeg.length),
            "Cache-Control": "no-store",
            "X-Display-Id": String(result.displayId ?? ""),
            "X-Screen-Width": String(result.width ?? ""),
            "X-Screen-Height": String(result.height ?? ""),
            "X-Screen-Origin-X": String(result.originX ?? 0),
            "X-Screen-Origin-Y": String(result.originY ?? 0),
            "X-Frame-Ms": String(result.frameMs ?? 0),
          });
          res.end(jpeg);
          return;
        }
        const status = await callWorker({ action: "status", displayId });
        return sendJson(res, status?.ok ? 200 : 502, status);
      }

      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const action = String(body?.action || "").trim();
        if (!action) return sendJson(res, 400, { ok: false, error: "missing action" });
        const result = await callWorker({ ...body, action });
        return sendJson(res, result?.ok ? 200 : 400, result);
      }

      return sendJson(res, 405, { ok: false, error: "method not allowed" });
    } catch (err) {
      writeLog("freefall-screen HTTP error", { error: String(err?.message || err) });
      return sendJson(res, 500, { ok: false, error: String(err?.message || err) });
    }
  }

  function dispose() {
    clearIdleTimer();
    rejectAllPending(new Error("freefall-screen disposed"));
    if (proc) {
      try {
        proc.kill("SIGTERM");
      } catch {}
      proc = null;
    }
  }

  return {
    handleHttpRequest,
    callWorker,
    dispose,
  };
}
