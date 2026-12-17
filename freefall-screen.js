import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FREEFALL_SCREEN_API_PATH = "/api/dsh-go-effort/freefall-screen";

function resolveDefaultFreefallDir() {
  const fromEnv = (process.env.DSH_FREEFALL_DIR || process.env.FREEFALL_DIR || "").trim();
  if (fromEnv) return fromEnv;
  const home = os.homedir();
  const candidates = [
    path.join(home, "Documents", "computeruse", "freefall"),
    path.join(home, "freefall"),
    path.join(home, ".freefall"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, ".venv", "bin", "python"))) return dir;
  }
  return path.join(home, "freefall");
}

const DEFAULT_FREEFALL_DIR = resolveDefaultFreefallDir();
const WORKER_IDLE_MS = 25_000;
const REQUEST_TIMEOUT_MS = 10_000;

export const VALID_FREEFALL_MODES = new Set(["dry-run", "background", "drive"]);

export function normalizeFreefallMode(rawMode) {
  const s = String(rawMode || "").trim().toLowerCase();
  if (s === "dry_run" || s === "dry-run") return "dry-run";
  if (s === "background") return "background";
  if (s === "live" || s === "drive") return "drive";
  return null;
}

/**
 * Long-lived lightweight Python helper using:
 * - Freefall's native ScreenCaptureKit backend (fast frame grab)
 * - Fast 48x27 frame fingerprint deduplication (zero-bandwidth idle frames)
 * - 4:4:4 (subsampling=0) sharp still-frame upgrade for crisp text/code
 * - Native macOS Quartz multi-display global coordinate input (click / double / right /
 *   scroll / Unicode type without touching clipboard / hotkey combos) with cursor restore
 * - Freefall Brain Unix socket bridge for AI task dispatch, status & emergency stop.
 */
const HELPER_SCRIPT = String.raw`
import asyncio, base64, hashlib, io, json, os, sys, time
import Quartz
from PIL import Image
from freefall.act.keys import KEY_CODES, MODIFIERS, flags_for, parse_combo
from freefall.capture.backends import make_backend
from freefall.capture.displays import list_displays
from freefall.mcp import Bridge
from freefall.server import socket_path

backend = make_backend()
_active_port = None
_active_bridge = None

def _candidate_ports():
    ports = []
    # Scan all existing Freefall control sockets first (e.g. control-8766.sock)
    try:
        sock_dir = os.path.dirname(socket_path(8765))
        if os.path.isdir(sock_dir):
            for name in sorted(os.listdir(sock_dir)):
                if name.startswith("control-") and name.endswith(".sock"):
                    num = name[len("control-"):-len(".sock")]
                    if num.isdigit():
                        p = int(num)
                        if p not in ports:
                            ports.append(p)
    except Exception:
        pass
    for p in range(8765, 8771):
        if p not in ports:
            ports.append(p)
    return ports

async def _probe_live_socket(port: int):
    sp = socket_path(port)
    if not os.path.exists(sp):
        return None
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(sp, limit=16 << 20), timeout=0.8)
    except Exception:
        return None
    try:
        writer.write(json.dumps({"op": "status"}).encode() + b"\n")
        await writer.drain()
        raw = await asyncio.wait_for(reader.readline(), timeout=1.0)
        if not raw:
            return None
        resp = json.loads(raw)
        if isinstance(resp, dict) and isinstance(resp.get("value"), dict):
            return resp["value"]
    except Exception:
        return None
    finally:
        try:
            writer.close()
        except Exception:
            pass
    return None

async def discover_bridge(force: bool = False):
    global _active_port, _active_bridge
    if not force and _active_port is not None:
        st = await _probe_live_socket(_active_port)
        if st is not None and not st.get("local", True):
            os.environ["FREEFALL_PORT"] = str(_active_port)
            if _active_bridge is None:
                _active_bridge = Bridge()
            return _active_bridge, _active_port
    fallback = None
    for port in _candidate_ports():
        st = await _probe_live_socket(port)
        if st is None:
            continue
        if not st.get("local", True):
            _active_port = port
            os.environ["FREEFALL_PORT"] = str(port)
            _active_bridge = Bridge()
            return _active_bridge, port
        if fallback is None:
            fallback = port
    chosen = fallback if fallback is not None else 8765
    _active_port = chosen
    os.environ["FREEFALL_PORT"] = str(chosen)
    _active_bridge = Bridge()
    return _active_bridge, chosen

async def bridge_call(op: str, **kwargs):
    br, port = await discover_bridge(force=False)
    os.environ["FREEFALL_PORT"] = str(port)
    try:
        return await br.call(op, **kwargs)
    except Exception:
        # Re-discover once in case Freefall.app restarted on another port (e.g. 8766)
        br2, port2 = await discover_bridge(force=True)
        os.environ["FREEFALL_PORT"] = str(port2)
        return await br2.call(op, **kwargs)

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

def compute_frame_hash(img: Image.Image) -> str:
    thumb = img.convert("L").resize((48, 27), Image.Resampling.NEAREST)
    return hashlib.blake2b(thumb.tobytes(), digest_size=8).hexdigest()

def get_cursor_pos():
    ev = Quartz.CGEventCreate(None)
    if ev is None:
        return None
    pt = Quartz.CGEventGetLocation(ev)
    return (float(pt.x), float(pt.y))

def move_cursor(x: float, y: float):
    ev = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (x, y), Quartz.kCGMouseButtonLeft)
    if ev is not None:
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)

def quartz_click(x: float, y: float, *, right_click: bool = False, double_tap: bool = False, restore_cursor: bool = True):
    prev = get_cursor_pos() if restore_cursor else None
    pt = (float(x), float(y))
    move_cursor(pt[0], pt[1])
    time.sleep(0.008)
    if right_click:
        down = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventRightMouseDown, pt, Quartz.kCGMouseButtonRight)
        up = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventRightMouseUp, pt, Quartz.kCGMouseButtonRight)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, down)
        time.sleep(0.012)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, up)
    else:
        clicks = 2 if double_tap else 1
        for n in range(1, clicks + 1):
            down = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseDown, pt, Quartz.kCGMouseButtonLeft)
            up = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseUp, pt, Quartz.kCGMouseButtonLeft)
            Quartz.CGEventSetIntegerValueField(down, Quartz.kCGMouseEventClickState, n)
            Quartz.CGEventSetIntegerValueField(up, Quartz.kCGMouseEventClickState, n)
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, down)
            time.sleep(0.012)
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, up)
            if n < clicks:
                time.sleep(0.03)
    if prev is not None:
        time.sleep(0.015)
        move_cursor(prev[0], prev[1])

def quartz_scroll(x: float, y: float, dx: int, dy: int, *, restore_cursor: bool = True):
    prev = get_cursor_pos() if restore_cursor else None
    move_cursor(float(x), float(y))
    time.sleep(0.006)
    ev = Quartz.CGEventCreateScrollWheelEvent(None, Quartz.kCGScrollEventUnitPixel, 2, int(dy), int(dx))
    if ev is not None:
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
    if prev is not None:
        time.sleep(0.015)
        move_cursor(prev[0], prev[1])

def quartz_move_relative(dx: float, dy: float, bounds=None):
    pos = get_cursor_pos() or (0.0, 0.0)
    nx = pos[0] + float(dx)
    ny = pos[1] + float(dy)
    if bounds:
        bx, by, bw, bh = bounds
        nx = max(bx, min(bx + bw - 1, nx))
        ny = max(by, min(by + bh - 1, ny))
    move_cursor(nx, ny)
    return (int(round(nx)), int(round(ny)))

def quartz_drag(x1: float, y1: float, x2: float, y2: float, *, restore_cursor: bool = False):
    prev = get_cursor_pos() if restore_cursor else None
    p1 = (float(x1), float(y1))
    p2 = (float(x2), float(y2))
    move_cursor(p1[0], p1[1])
    time.sleep(0.01)
    down = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseDown, p1, Quartz.kCGMouseButtonLeft)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, down)
    steps = 8
    for i in range(1, steps + 1):
        t = i / steps
        pt = (p1[0] + (p2[0] - p1[0]) * t, p1[1] + (p2[1] - p1[1]) * t)
        drag = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseDragged, pt, Quartz.kCGMouseButtonLeft)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, drag)
        time.sleep(0.012)
    up = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseUp, p2, Quartz.kCGMouseButtonLeft)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, up)
    if prev is not None:
        time.sleep(0.015)
        move_cursor(prev[0], prev[1])

def list_visible_windows():
    opts = Quartz.kCGWindowListOptionOnScreenOnly | Quartz.kCGWindowListExcludeDesktopElements
    raw = Quartz.CGWindowListCopyWindowInfo(opts, Quartz.kCGNullWindowID) or []
    out = []
    seen = set()
    for w in raw:
        layer = int(w.get("kCGWindowLayer") or 0)
        if layer != 0:
            continue
        owner = str(w.get("kCGWindowOwnerName") or "").strip()
        if not owner or owner in ("Window Server", "Dock", "Control Center", "Notification Center"):
            continue
        bounds = w.get("kCGWindowBounds") or {}
        bw = int(round(float(bounds.get("Width") or 0)))
        bh = int(round(float(bounds.get("Height") or 0)))
        if bw < 80 or bh < 60:
            continue
        pid = int(w.get("kCGWindowOwnerPID") or 0)
        title = str(w.get("kCGWindowName") or "").strip()
        key = (pid, title or owner)
        if key in seen:
            continue
        seen.add(key)
        out.append({
            "pid": pid,
            "appName": owner,
            "title": title[:80],
            "x": int(round(float(bounds.get("X") or 0))),
            "y": int(round(float(bounds.get("Y") or 0))),
            "width": bw,
            "height": bh,
        })
        if len(out) >= 24:
            break
    return out

def focus_window_app(pid=None, app_name=None):
    from AppKit import NSRunningApplication, NSApplicationActivateIgnoringOtherApps, NSWorkspace
    target = None
    if pid:
        target = NSRunningApplication.runningApplicationWithProcessIdentifier_(int(pid))
    if target is None and app_name:
        q = str(app_name).strip().lower()
        for app in NSWorkspace.sharedWorkspace().runningApplications():
            name = str(app.localizedName() or "").strip().lower()
            if name == q or q in name:
                target = app
                break
    if target is None:
        return False, f"未找到正在运行的应用：{app_name or pid}"
    ok = bool(target.activateWithOptions_(NSApplicationActivateIgnoringOtherApps))
    return ok, str(target.localizedName() or app_name or pid)

def paste_image_to_clipboard(b64_data: str, *, auto_paste: bool = True):
    from AppKit import NSPasteboard, NSImage
    from Foundation import NSData
    raw = base64.b64decode(b64_data)
    if not raw or len(raw) > 8 * 1024 * 1024:
        raise ValueError("image payload empty or exceeds 8MB limit")
    ns_data = NSData.dataWithBytes_length_(raw, len(raw))
    img = NSImage.alloc().initWithData_(ns_data)
    if img is None:
        raise ValueError("invalid image bytes")
    pb = NSPasteboard.generalPasteboard()
    pb.clearContents()
    pb.writeObjects_([img])
    if auto_paste:
        time.sleep(0.06)
        quartz_press_combo("cmd+v")
    return len(raw)

def read_recent_history(limit: int = 4):
    hist_path = os.path.expanduser("~/Library/Application Support/Freefall/history.json")
    try:
        if not os.path.exists(hist_path):
            return []
        with open(hist_path, "r", encoding="utf-8") as f:
            items = json.load(f)
        if not isinstance(items, list):
            return []
        out = []
        for item in items[:limit]:
            if not isinstance(item, dict):
                continue
            steps = item.get("steps") if isinstance(item.get("steps"), list) else []
            last_step = steps[-1] if steps and isinstance(steps[-1], dict) else {}
            notes = item.get("notes") if isinstance(item.get("notes"), list) else []
            out.append({
                "id": str(item.get("id") or ""),
                "title": str(item.get("title") or "")[:80],
                "state": str(item.get("state") or ""),
                "mode": str(item.get("mode") or ""),
                "notes": [str(n)[:120] for n in notes[:2]],
                "stepsCount": len(steps),
                "lastStepText": str(last_step.get("text") or "")[:80],
                "lastStepLine": str(last_step.get("line") or "")[:80],
                "lastStepStatus": str(last_step.get("status") or ""),
            })
        return out
    except Exception:
        return []

def quartz_press_combo(combo: str):
    keys = parse_combo(combo)
    if not keys:
        raise ValueError(f"unsupported key combo: {combo}")
    mods = [k for k in keys if k in MODIFIERS]
    non_mods = [k for k in keys if k not in MODIFIERS]
    flags = flags_for(mods)
    targets = non_mods if non_mods else mods
    for k in targets:
        code = KEY_CODES[k]
        down = Quartz.CGEventCreateKeyboardEvent(None, code, True)
        up = Quartz.CGEventCreateKeyboardEvent(None, code, False)
        if flags:
            Quartz.CGEventSetFlags(down, flags)
            Quartz.CGEventSetFlags(up, flags)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, down)
        time.sleep(0.01)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, up)
        time.sleep(0.01)

def quartz_type_unicode(text: str, *, submit: bool = False):
    # Inject Unicode directly via Quartz without ever touching the user's clipboard.
    chunk_size = 16
    for i in range(0, len(text), chunk_size):
        chunk = text[i:i + chunk_size]
        down = Quartz.CGEventCreateKeyboardEvent(None, 0, True)
        up = Quartz.CGEventCreateKeyboardEvent(None, 0, False)
        Quartz.CGEventKeyboardSetUnicodeString(down, len(chunk), chunk)
        Quartz.CGEventKeyboardSetUnicodeString(up, len(chunk), chunk)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, down)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, up)
        time.sleep(0.008)
    if submit:
        time.sleep(0.015)
        quartz_press_combo("return")

def normalize_mode(raw_mode: str):
    s = str(raw_mode or "").strip().lower()
    if s in ("dry_run", "dry-run"):
        return "dry-run"
    if s == "background":
        return "background"
    if s in ("live", "drive"):
        return "drive"
    return None

def extract_active_tasks(tasks):
    if not isinstance(tasks, list):
        return []
    out = []
    for t in tasks:
        if not isinstance(t, dict):
            continue
        status = str(t.get("status") or t.get("state") or "").lower()
        if status in ("running", "active", "queued", "in_progress", "pending"):
            out.append({
                "id": t.get("id"),
                "status": status,
                "text": str(t.get("text") or t.get("title") or "")[:80],
            })
    return out

def friendly_mode_error(err_msg: str, target_mode: str = "", brain_status: dict | None = None) -> dict:
    lower = str(err_msg or "").lower()
    local_only = bool((brain_status or {}).get("local", False))
    consent = bool((brain_status or {}).get("driveConsent", False))
    avail = (brain_status or {}).get("modes") or []
    if "mode unavailable on this client" in lower or "drive requires explicit app consent" in lower:
        if local_only:
            msg = "电脑端 FreefallApp 未连接，当前仅支持演练模式（请先在电脑端打开 FreefallApp）"
        elif target_mode == "drive" and not consent:
            msg = "电脑端 FreefallApp 尚未开启 Drive 实操授权，请先在电脑端 Freefall 设置中打开「Allow Drive」"
        else:
            msg = f"电脑端当前未开放 {target_mode or '该'} 模式（可用：{', '.join(avail) if avail else 'dry-run'}）"
        return {
            "ok": False,
            "error": msg,
            "errorCode": "mode_unavailable",
            "availableModes": avail,
            "driveConsent": consent,
            "clientConnected": not local_only,
        }
    return {"ok": False, "error": str(err_msg)}

async def query_brain_status(force_discover: bool = False):
    try:
        br, port = await discover_bridge(force=force_discover)
        st = await br.call("status")
        if isinstance(st, dict):
            st["port"] = port
            return True, st
    except Exception:
        pass
    return False, None

async def handle(req):
    action = req.get("action")
    if action == "status":
        chosen, displays = pick_display_obj(req.get("displayId"))
        brain_ok, brain_status = await query_brain_status(force_discover=True)
        tasks = []
        try:
            tasks = await bridge_call("tasks")
            brain_ok = True
        except Exception:
            tasks = []
        active = extract_active_tasks(tasks)
        current_mode = (brain_status or {}).get("mode") or "background"
        available_modes = (brain_status or {}).get("modes") or (["dry-run", "background"] if brain_ok else ["dry-run"])
        drive_consent = bool((brain_status or {}).get("driveConsent", False))
        client_connected = bool(brain_ok and not (brain_status or {}).get("local", False))
        return {
            "ok": True,
            "sleeping": len(displays) == 0,
            "brainRunning": brain_ok,
            "brainPort": (brain_status or {}).get("port"),
            "clientConnected": client_connected,
            "currentMode": current_mode,
            "availableModes": available_modes,
            "driveConsent": drive_consent,
            "defaultDisplayId": int(chosen.display_id) if chosen else None,
            "displays": serialize_displays(displays),
            "tasksCount": len(tasks) if isinstance(tasks, list) else 0,
            "activeTasks": active,
            "recentTasks": read_recent_history(4),
        }

    if action == "frame":
        t0 = time.monotonic()
        display_id = req.get("displayId")
        max_edge = max(360, min(1920, int(req.get("maxEdge") or 1080)))
        quality = max(35, min(92, int(req.get("quality") or 74)))
        last_hash = str(req.get("lastHash") or "").strip()
        was_sharp = bool(req.get("wasSharp", False))
        allow_sharpen = bool(req.get("sharpenOnIdle", True))

        chosen, displays = pick_display_obj(display_id)
        if chosen is None:
            return {
                "ok": True,
                "sleeping": True,
                "unchanged": True,
                "frameMs": int((time.monotonic() - t0) * 1000),
            }

        img = backend.grab(chosen, max_edge)
        frame_hash = compute_frame_hash(img)

        # Idle zero-bandwidth fast path: if frame unchanged and already sharp, send ~80 bytes only.
        if last_hash and frame_hash == last_hash:
            if was_sharp or not allow_sharpen:
                return {
                    "ok": True,
                    "unchanged": True,
                    "sharp": was_sharp,
                    "frameHash": frame_hash,
                    "displayId": int(chosen.display_id),
                    "width": int(chosen.width_pt),
                    "height": int(chosen.height_pt),
                    "originX": int(chosen.x),
                    "originY": int(chosen.y),
                    "frameMs": int((time.monotonic() - t0) * 1000),
                }
            # First idle tick: send a 4:4:4 (subsampling=0) crisp still frame so text/code is razor sharp.
            sharp_edge = min(1920, max(max_edge, 1440))
            sharp_img = backend.grab(chosen, sharp_edge) if sharp_edge > max_edge else img
            buf = io.BytesIO()
            sharp_img.convert("RGB").save(buf, format="JPEG", quality=90, subsampling=0, optimize=False)
            raw_bytes = buf.getvalue()
            return {
                "ok": True,
                "unchanged": False,
                "sharp": True,
                "frameHash": frame_hash,
                "displayId": int(chosen.display_id),
                "width": int(chosen.width_pt),
                "height": int(chosen.height_pt),
                "originX": int(chosen.x),
                "originY": int(chosen.y),
                "frameMs": int((time.monotonic() - t0) * 1000),
                "jpegBytes": len(raw_bytes),
                "jpegBase64": base64.b64encode(raw_bytes).decode("ascii"),
            }

        buf = io.BytesIO()
        img.convert("RGB").save(buf, format="JPEG", quality=quality, optimize=False)
        raw_bytes = buf.getvalue()
        return {
            "ok": True,
            "unchanged": False,
            "sharp": False,
            "frameHash": frame_hash,
            "displayId": int(chosen.display_id),
            "width": int(chosen.width_pt),
            "height": int(chosen.height_pt),
            "originX": int(chosen.x),
            "originY": int(chosen.y),
            "frameMs": int((time.monotonic() - t0) * 1000),
            "jpegBytes": len(raw_bytes),
            "jpegBase64": base64.b64encode(raw_bytes).decode("ascii"),
        }

    if action == "tap":
        x = float(req["x"])
        y = float(req["y"])
        right_click = bool(req.get("rightClick", False))
        double_tap = bool(req.get("doubleTap", False))
        restore = bool(req.get("restoreCursor", True))
        quartz_click(x, y, right_click=right_click, double_tap=double_tap, restore_cursor=restore)
        kind = "right_click" if right_click else ("double_click" if double_tap else "click")
        return {"ok": True, "command": f"{kind} {int(round(x))} {int(round(y))}", "restoredCursor": restore}

    if action == "scroll":
        x = float(req["x"])
        y = float(req["y"])
        dx = max(-2000, min(2000, int(round(float(req.get("dx") or 0)))))
        dy = max(-2000, min(2000, int(round(float(req.get("dy") or 0)))))
        restore = bool(req.get("restoreCursor", True))
        quartz_scroll(x, y, dx, dy, restore_cursor=restore)
        return {"ok": True, "dx": dx, "dy": dy, "restoredCursor": restore}

    if action == "type":
        text = str(req.get("text") or "")
        if not text:
            return {"ok": False, "error": "empty text"}
        if len(text) > 2000:
            return {"ok": False, "error": "text too long (max 2000 chars)"}
        submit = bool(req.get("submit", False))
        quartz_type_unicode(text, submit=submit)
        return {"ok": True, "chars": len(text), "submitted": submit}

    if action == "key":
        key = str(req.get("key") or "").strip()
        if not key or len(key) > 32:
            return {"ok": False, "error": "invalid key"}
        quartz_press_combo(key)
        return {"ok": True, "key": key}

    if action == "move":
        if "x" in req and "y" in req:
            nx, ny = float(req["x"]), float(req["y"])
            move_cursor(nx, ny)
            return {"ok": True, "x": int(round(nx)), "y": int(round(ny))}
        dx = float(req.get("dx") or 0)
        dy = float(req.get("dy") or 0)
        bounds = None
        if req.get("bounds"):
            b = req["bounds"]
            bounds = (float(b.get("x", 0)), float(b.get("y", 0)), float(b.get("w", 1280)), float(b.get("h", 720)))
        nx, ny = quartz_move_relative(dx, dy, bounds=bounds)
        return {"ok": True, "x": nx, "y": ny}

    if action == "click_current":
        pos = get_cursor_pos()
        if pos is None:
            return {"ok": False, "error": "cannot read cursor position"}
        right_click = bool(req.get("rightClick", False))
        double_tap = bool(req.get("doubleTap", False))
        quartz_click(pos[0], pos[1], right_click=right_click, double_tap=double_tap, restore_cursor=False)
        return {"ok": True, "x": int(round(pos[0])), "y": int(round(pos[1]))}

    if action == "drag":
        x1 = float(req["fromX"])
        y1 = float(req["fromY"])
        x2 = float(req["toX"])
        y2 = float(req["toY"])
        quartz_drag(x1, y1, x2, y2, restore_cursor=False)
        return {"ok": True, "from": [int(round(x1)), int(round(y1))], "to": [int(round(x2)), int(round(y2))]}

    if action == "list_windows":
        return {"ok": True, "windows": list_visible_windows()}

    if action == "focus_window":
        ok, name = focus_window_app(pid=req.get("pid"), app_name=req.get("appName"))
        if not ok:
            return {"ok": False, "error": name}
        return {"ok": True, "appName": name}

    if action == "paste_image":
        b64 = str(req.get("imageBase64") or "").strip()
        if not b64:
            return {"ok": False, "error": "empty imageBase64"}
        auto_paste = bool(req.get("autoPaste", True))
        nbytes = paste_image_to_clipboard(b64, auto_paste=auto_paste)
        return {"ok": True, "bytes": nbytes, "pasted": auto_paste}

    if action == "stop":
        res = await bridge_call("stop")
        return {"ok": True, "result": res}

    if action == "set_mode":
        mode = normalize_mode(req.get("mode"))
        if not mode:
            return {"ok": False, "error": "invalid mode (expected dry-run, background, or drive)"}
        try:
            res = await bridge_call("set_mode", mode=mode)
            return {"ok": True, "mode": mode, "result": res}
        except Exception as e:
            _, st = await query_brain_status(force_discover=True)
            return friendly_mode_error(str(e), mode, st)

    if action == "run_task":
        text = str(req.get("text") or "").strip()
        if not text:
            return {"ok": False, "error": "empty task text"}
        fp = req.get("focusPoint")
        if isinstance(fp, dict) and "x" in fp and "y" in fp:
            rx = int(round(float(fp.get("relX", 0.5)) * 100))
            ry = int(round(float(fp.get("relY", 0.5)) * 100))
            text = f"{text}（用户已在屏幕画面中标出目标位置：坐标 ({int(fp['x'])}, {int(fp['y'])})，约在画面横向 {rx}%、纵向 {ry}% 处，请优先围绕该位置操作）"
        mode = normalize_mode(req.get("mode")) or "background"
        try:
            res = await bridge_call("run_task", text=text, mode=mode)
            return {"ok": True, "mode": mode, "result": res}
        except Exception as e:
            _, st = await query_brain_status(force_discover=True)
            return friendly_mode_error(str(e), mode, st)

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

async function readJsonBody(req, maxBytes = 12 * 1024 * 1024) {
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
          const quality = Number(url.searchParams.get("quality") || 74);
          const lastHash = url.searchParams.get("lastHash") || "";
          const wasSharp = url.searchParams.get("wasSharp") === "1";
          const sharpenOnIdle = url.searchParams.get("sharpenOnIdle") !== "0";
          const result = await callWorker({ action: "frame", displayId, maxEdge, quality, lastHash, wasSharp, sharpenOnIdle });
          if (result?.sleeping) {
            res.writeHead(204, {
              "Cache-Control": "no-store",
              "X-Screen-Sleeping": "1",
              "X-Frame-Ms": String(result.frameMs ?? 0),
            });
            res.end();
            return;
          }
          if (result?.unchanged) {
            res.writeHead(304, {
              "Cache-Control": "no-store",
              "X-Frame-Hash": String(result.frameHash || ""),
              "X-Frame-Sharp": result.sharp ? "1" : "0",
              "X-Frame-Ms": String(result.frameMs ?? 0),
            });
            res.end();
            return;
          }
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
            "X-Frame-Hash": String(result.frameHash || ""),
            "X-Frame-Sharp": result.sharp ? "1" : "0",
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
