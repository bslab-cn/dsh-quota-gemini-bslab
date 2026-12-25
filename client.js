window.__ModuleLoader__.load({
  id: "dsh-quota-gemini-bslab",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const name = "dsh-quota-gemini-bslab";
    const inject = ["slots"];

    const API_PATH = "/api/dsh-go-effort/outsource";
    const QUOTA_API_PATH = "/api/dsh-go-effort/quota";
    const STYLE_ID = "dsh-go-effort-outsource-style";
    const SYNC_EVENT = "dsh-go-effort:outsource-updated";
    const QUOTA_SYNC_EVENT = "dsh-go-effort:quota-updated";

    const FALLBACK_ROLES = [
      { id: "none", label: "自由", desc: "原样直聊" },
      { id: "plan", label: "规划", desc: "架构方案" },
      { id: "review", label: "复核", desc: "挑刺审稿" },
      { id: "research", label: "调研", desc: "联网查证" },
    ];

    const ROLE_PRESET_PATCHES = {
      none: { enabled: true, role: "none" },
      plan: { enabled: true, role: "plan", model: "carbon", thinking: "high", webSearch: false, attachProject: true, onceOnly: true },
      review: { enabled: true, role: "review", model: "carbon", thinking: "high", webSearch: false, attachProject: true, onceOnly: true },
      research: { enabled: true, role: "research", model: "neon", thinking: "medium", webSearch: true, attachProject: false, onceOnly: true },
    };

    const TRANSPORT_OPTS = [
      { id: "auto", label: "自动优先桌面" },
      { id: "desktop", label: "仅桌面端" },
      { id: "web", label: "仅网页版" },
    ];

    const FALLBACK_MODELS = [
      { id: "carbon", name: "4 Carbon", shortName: "Carbon", desc: "代码与复杂工作" },
      { id: "neon", name: "4 Neon", shortName: "Neon", desc: "更深入的分析" },
      { id: "helium", name: "Helium", shortName: "Helium", desc: "高速日常处理" },
      { id: "auto", name: "自动", shortName: "自动", desc: "按需求自动匹配" },
    ];

    const FALLBACK_THINKING = [
      { id: "low", label: "低" },
      { id: "medium", label: "中" },
      { id: "high", label: "高" },
    ];

    const CSS = `
.dge-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 26px;
  max-width: 116px;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid rgba(127, 127, 127, 0.20);
  background: transparent;
  color: var(--dsw-alias-text-secondary, var(--text-secondary, #52525b));
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  user-select: none;
  flex-shrink: 1;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}
.dge-pill-btn:hover {
  background: var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-text-primary, var(--text-primary, #18181b));
}
.dge-pill-btn.is-web-active {
  background: rgba(16, 185, 129, 0.12);
  border-color: rgba(16, 185, 129, 0.36);
  color: #059669;
  font-weight: 600;
}
.dge-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: #9ca3af;
}
.dge-dot.is-online {
  background: #10b981;
  box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.18);
}
.dge-popover {
  position: fixed;
  z-index: 2147483640;
  width: 332px;
  border-radius: 14px;
  background: var(--dsw-alias-bg-elevated, var(--bg-elevated, #ffffff));
  color: var(--dsw-alias-text-primary, var(--text-primary, #18181b));
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.22));
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.16), 0 2px 8px rgba(0, 0, 0, 0.08);
  padding: 11px;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  user-select: none;
  box-sizing: border-box;
}
.dge-role-row {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 5px;
  margin-bottom: 10px;
}
.dge-role-btn {
  border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.18));
  border-radius: 8px;
  padding: 5px 4px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: center;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.dge-role-btn:hover {
  background: var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.08));
}
.dge-role-btn.is-selected {
  background: rgba(16, 185, 129, 0.12);
  border-color: rgba(16, 185, 129, 0.45);
  color: #059669;
  font-weight: 600;
}
.dge-trans-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 5px;
  padding: 3px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-secondary, rgba(127, 127, 127, 0.09));
  margin-bottom: 10px;
}
.dge-conn-chips {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.dge-conn-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.dge-latest-card {
  margin-top: 8px;
  padding: 7px 9px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-secondary, rgba(127, 127, 127, 0.08));
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--dsw-alias-text-secondary, inherit);
}
.dge-latest-title {
  font-weight: 600;
  color: var(--dsw-alias-text-primary, inherit);
  margin-bottom: 2px;
}
.dge-seg {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-secondary, rgba(127, 127, 127, 0.10));
  margin-bottom: 10px;
}
.dge-seg-btn {
  border: 0;
  border-radius: 8px;
  padding: 6px 8px;
  background: transparent;
  color: var(--dsw-alias-text-secondary, rgba(113, 113, 122, 0.95));
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease, box-shadow 0.12s ease;
}
.dge-seg-btn.is-active {
  background: var(--dsw-alias-bg-elevated, #ffffff);
  color: var(--dsw-alias-text-primary, #18181b);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.10);
}
.dge-seg-btn.is-active.is-web {
  color: #059669;
}
.dge-conn-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
  padding: 6px 10px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-secondary, rgba(127, 127, 127, 0.08));
  font-size: 12px;
  color: var(--dsw-alias-text-secondary, rgba(113, 113, 122, 0.95));
}
.dge-conn-left {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.dge-refresh-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0;
  opacity: 0.78;
}
.dge-refresh-btn:hover {
  background: rgba(127, 127, 127, 0.14);
  opacity: 1;
}
.dge-refresh-btn.is-spinning svg {
  animation: dge-spin 0.8s linear infinite;
}
@keyframes dge-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
.dge-sec-label {
  font-size: 11.5px;
  font-weight: 600;
  opacity: 0.65;
  margin: 0 2px 6px;
}
.dge-model-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  margin-bottom: 10px;
}
.dge-model-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.18));
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: left;
  font: inherit;
  transition: background 0.12s ease, border-color 0.12s ease;
}
.dge-model-card:hover {
  background: var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.08));
}
.dge-model-card.is-selected {
  background: rgba(16, 185, 129, 0.10);
  border-color: rgba(16, 185, 129, 0.45);
  color: #059669;
}
.dge-model-name {
  font-size: 12.5px;
  font-weight: 600;
}
.dge-model-desc {
  font-size: 11px;
  opacity: 0.72;
}
.dge-think-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 5px;
  padding: 3px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-secondary, rgba(127, 127, 127, 0.09));
  margin-bottom: 10px;
}
.dge-think-btn {
  border: 0;
  border-radius: 7px;
  padding: 6px 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.dge-think-btn.is-selected {
  background: var(--dsw-alias-bg-elevated, #ffffff);
  color: #059669;
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.10);
}
.dge-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 12px;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.16));
  font-size: 12px;
  color: var(--dsw-alias-text-secondary, inherit);
}
.dge-check {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  user-select: none;
}
.dge-check input {
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: #059669;
  cursor: pointer;
}
.dge-agy-note {
  padding: 8px 4px 2px;
  font-size: 12px;
  line-height: 1.5;
  opacity: 0.78;
}
.dge-web-tip {
  margin-top: 8px;
  padding-top: 7px;
  border-top: 1px dashed var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.16));
  font-size: 11px;
  line-height: 1.45;
  color: var(--dsw-alias-text-secondary, inherit);
  opacity: 0.78;
}
.dge-model-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  border: 0;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.16));
  margin-top: 4px;
  padding: 8px 10px 6px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font: inherit;
  font-size: 12.5px;
  text-align: left;
}
.dge-model-opt:hover {
  background: var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.10));
}
.dge-model-opt-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 500;
}
.dge-model-opt-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  opacity: 0.85;
}
.dge-quota-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 7px 0 5px;
  border-radius: 999px;
  border: 1px solid rgba(127, 127, 127, 0.20);
  background: transparent;
  color: var(--dsw-alias-text-secondary, var(--text-secondary, #52525b));
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  font-size: 11.5px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  user-select: none;
  flex-shrink: 0;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}
.dge-quota-btn:hover {
  background: var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-text-primary, var(--text-primary, #18181b));
}
.dge-quota-btn.is-low {
  border-color: rgba(255, 69, 58, 0.45);
  background: rgba(255, 69, 58, 0.08);
  color: #ef4444;
}
.dge-quota-btn.is-untracked {
  color: var(--dsw-alias-text-tertiary, rgba(113, 113, 122, 0.85));
  opacity: 0.9;
}
.dge-quota-untracked-tip {
  margin-bottom: 8px;
  padding: 6px 9px;
  border-radius: 8px;
  border: 1px dashed var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.22));
  background: var(--dsw-alias-bg-secondary, rgba(127, 127, 127, 0.06));
  font-size: 11px;
  line-height: 1.4;
  color: var(--dsw-alias-text-secondary, inherit);
}
.dge-quota-pop {
  width: 318px;
}
.dge-quota-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.dge-quota-title-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dge-quota-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--dsw-alias-text-primary, inherit);
}
.dge-quota-acc-tag {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-secondary, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-text-secondary, inherit);
}
.dge-quota-fam {
  padding: 9px 10px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.16));
  background: var(--dsw-alias-bg-secondary, rgba(127, 127, 127, 0.05));
  margin-bottom: 8px;
}
.dge-quota-fam.is-active {
  border-color: rgba(48, 209, 88, 0.36);
  background: rgba(48, 209, 88, 0.05);
}
.dge-quota-fam-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 8px;
}
.dge-quota-fam-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-text-primary, inherit);
}
.dge-quota-cur-badge {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.14);
  color: #059669;
}
.dge-quota-row {
  margin-bottom: 7px;
}
.dge-quota-row:last-child {
  margin-bottom: 0;
}
.dge-quota-row-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
  font-size: 11.5px;
}
.dge-quota-row-label {
  color: var(--dsw-alias-text-secondary, inherit);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dge-quota-row-pct {
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.dge-quota-track {
  position: relative;
  width: 100%;
  height: 7px;
  border-radius: 999px;
  background: rgba(127, 127, 127, 0.16);
  overflow: visible;
}
.dge-quota-track.has-race {
  margin-top: 10px;
  margin-bottom: 2px;
}
.dge-quota-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.22s ease;
}
.dge-quota-pace-marker {
  position: absolute;
  top: -1.5px;
  bottom: -1.5px;
  width: 1.5px;
  margin-left: -0.75px;
  border-radius: 1px;
  background: var(--dsw-alias-text-primary, #18181b);
  opacity: 0.35;
  pointer-events: none;
}
.dge-quota-tortoise,
.dge-quota-rabbit {
  position: absolute;
  top: -12px;
  transform: translateX(-50%);
  font-size: 11.5px;
  line-height: 1;
  pointer-events: none;
  user-select: none;
  transition: left 0.22s ease;
}
.dge-quota-rabbit {
  z-index: 2;
}
.dge-quota-rabbit.is-close {
  top: -14px;
}
.dge-quota-race-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 3px;
  font-size: 10.5px;
  line-height: 1.3;
  color: var(--dsw-alias-text-secondary, inherit);
}
.dge-quota-legend {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.16));
  font-size: 11px;
  color: var(--dsw-alias-text-secondary, inherit);
  opacity: 0.82;
}
.dge-quota-low-tip {
  margin-top: 6px;
  font-size: 11.5px;
  line-height: 1.45;
  color: #ff453a;
}
div:has(> [data-dge-hidden-command]) {
  display: none !important;
}
.dge-cmd-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.16));
  background: var(--dsw-alias-bg-subtle, rgba(127, 127, 127, 0.05));
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsw-alias-text-secondary, inherit);
}
.dge-cmd-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  cursor: pointer;
  user-select: none;
}
.dge-cmd-title {
  font-weight: 600;
  color: var(--dsw-alias-text-primary, inherit);
  flex-shrink: 0;
}
.dge-cmd-badge-err {
  color: #ef4444;
  font-weight: 600;
  flex-shrink: 0;
}
.dge-cmd-summary {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: 0.85;
}
.dge-cmd-body {
  margin: 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-base, rgba(0, 0, 0, 0.04));
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 360px;
  overflow: auto;
}
`;

    function ensureStyle() {
      if (typeof document === "undefined") return;
      if (document.getElementById(STYLE_ID)) return;
      const el = document.createElement("style");
      el.id = STYLE_ID;
      el.textContent = CSS;
      (document.head || document.documentElement).appendChild(el);
    }

    function resolveReact() {
      try { return require("react"); } catch { return null; }
    }

    function resolveReactDom() {
      try { return require("react-dom"); } catch { return null; }
    }

    let latestSessionId = "";

    function detectSessionId(props) {
      const fromProps = props?.sessionId || props?.session?.id || props?.scope?.sessionId || "";
      if (typeof fromProps === "string" && fromProps.trim()) {
        latestSessionId = fromProps.trim();
        return latestSessionId;
      }
      if (typeof window !== "undefined") {
        try {
          const href = `${window.location.pathname || ""} ${window.location.search || ""} ${window.location.hash || ""}`;
          const m = href.match(/session-[0-9a-f]{8}-[0-9a-f-]{12,}/i) || href.match(/session-[a-z0-9_-]{8,}/i);
          if (m && m[0]) {
            latestSessionId = m[0];
            return latestSessionId;
          }
          const q = new URLSearchParams(window.location.search || "").get("sessionId");
          if (q && q.trim()) {
            latestSessionId = q.trim();
            return latestSessionId;
          }
        } catch {}
      }
      return latestSessionId;
    }

    function isPageVisible() {
      if (typeof document === "undefined") return true;
      if (document.hidden === true) return false;
      if (typeof document.visibilityState === "string" && document.visibilityState === "hidden") return false;
      return true;
    }

    function createAbortController() {
      return typeof AbortController === "function" ? new AbortController() : null;
    }

    function pushDisposer(list, handle) {
      if (typeof handle === "function") {
        list.push(handle);
      } else if (handle && typeof handle.dispose === "function") {
        list.push(() => handle.dispose());
      }
    }

    const outsourceChannel = {
      seqBySession: new Map(),
      inFlightBySession: new Map(),
      nextSeq(sessionId) {
        const key = sessionId || "__global__";
        const next = (this.seqBySession.get(key) || 0) + 1;
        this.seqBySession.set(key, next);
        return next;
      },
      currentSeq(sessionId) {
        return this.seqBySession.get(sessionId || "__global__") || 0;
      },
      abortInFlight(sessionId) {
        const key = sessionId || "__global__";
        const cur = this.inFlightBySession.get(key);
        if (cur) {
          try { cur.controller?.abort(); } catch {}
          this.inFlightBySession.delete(key);
        }
      },
    };

    async function fetchOutsourceState(sessionId, refresh = false, { signal } = {}) {
      const params = new URLSearchParams();
      if (sessionId) params.set("sessionId", sessionId);
      if (refresh) params.set("refresh", "1");
      const init = { credentials: "same-origin", cache: "no-store" };
      if (signal) init.signal = signal;
      const res = await fetch(`${API_PATH}?${params.toString()}`, init);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    }

    async function postOutsourceUpdate(sessionId, patch) {
      const res = await fetch(API_PATH, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sessionId || "", ...patch }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      try {
        window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: { sessionId: sessionId || "", data } }));
      } catch {}
      return data;
    }

    function renderSparkleIcon(h, size = 13) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.9,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
        },
        h("path", {
          d: "M12 3l1.9 5.6a2 2 0 0 0 1.3 1.3L21 12l-5.8 2.1a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.6a2 2 0 0 0-1.3-1.3L3 12l5.8-2.1a2 2 0 0 0 1.3-1.3L12 3z",
        }),
      );
    }

    function renderRefreshIcon(h) {
      return h(
        "svg",
        {
          width: 13,
          height: 13,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 2,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
        },
        h("path", { d: "M21 12a9 9 0 1 1-2.64-6.36" }),
        h("polyline", { points: "21 3 21 9 15 9" }),
      );
    }

    function formatShortPillText(st, models, thinkingLevels, roles) {
      if (!st?.enabled) return "网页池";
      const m = (models || FALLBACK_MODELS).find((x) => x.id === st.model) || FALLBACK_MODELS[1];
      const t = (thinkingLevels || FALLBACK_THINKING).find((x) => x.id === st.thinking) || FALLBACK_THINKING[1];
      const r = (roles || FALLBACK_ROLES).find((x) => x.id === st.role);
      const head = r && r.id !== "none" ? `网页·${r.label}` : "网页";
      const parts = [head, m.shortName || m.name];
      if (m.id !== "auto") parts.push(t.label);
      if (st.transport === "desktop") parts.push("桌面");
      else if (st.transport === "web") parts.push("网页");
      if (st.webSearch) parts.push("联网");
      if (st.attachProject) parts.push("项目");
      if (st.continueChat) parts.push("续聊");
      return parts.join("·");
    }

    function createOutsourceComponents() {
      const React = resolveReact();
      if (!React || typeof React.createElement !== "function") return null;
      const ReactDOM = resolveReactDom();
      const createPortal = typeof ReactDOM?.createPortal === "function" ? ReactDOM.createPortal : null;
      const { useState, useEffect, useRef, useCallback } = React;
      const h = React.createElement;

      function useOutsourceController(sessionId) {
        const [data, setData] = useState({
          state: { enabled: false, model: "neon", thinking: "medium", webSearch: false, onceOnly: true, keepHistory: false, attachProject: false },
          models: FALLBACK_MODELS,
          thinkingLevels: FALLBACK_THINKING,
          browser: { connected: false },
        });
        const [loading, setLoading] = useState(false);
        const mountedRef = useRef(true);
        const mutatingRef = useRef(false);
        const lastVisibleRefreshRef = useRef(0);

        const refresh = useCallback(
          async (forceProbe = false) => {
            if (!forceProbe && mutatingRef.current) return null;
            const key = sessionId || "__global__";
            const existing = outsourceChannel.inFlightBySession.get(key);
            if (!forceProbe && existing) {
              return existing.promise;
            }
            if (forceProbe && existing) {
              outsourceChannel.abortInFlight(sessionId);
            }
            const seq = outsourceChannel.nextSeq(sessionId);
            const controller = createAbortController();
            if (mountedRef.current) setLoading(true);
            const promise = (async () => {
              try {
                const next = await fetchOutsourceState(sessionId, forceProbe, { signal: controller?.signal });
                if (mountedRef.current && seq === outsourceChannel.currentSeq(sessionId) && next && next.ok) {
                  setData(next);
                  lastVisibleRefreshRef.current = Date.now();
                }
                return next;
              } catch {
                return null;
              } finally {
                const cur = outsourceChannel.inFlightBySession.get(key);
                if (cur && cur.seq === seq) {
                  outsourceChannel.inFlightBySession.delete(key);
                }
                if (mountedRef.current) setLoading(false);
              }
            })();
            outsourceChannel.inFlightBySession.set(key, { seq, controller, promise });
            return promise;
          },
          [sessionId],
        );

        useEffect(() => {
          mountedRef.current = true;
          refresh(false);
          const onSync = (ev) => {
            if (!mountedRef.current) return;
            const detail = ev?.detail;
            if (!detail?.data?.ok) return;
            if (!detail.sessionId || !sessionId || detail.sessionId === sessionId) {
              setData(detail.data);
            }
          };
          const onWakeRefresh = () => {
            if (!mountedRef.current || !isPageVisible()) return;
            const now = Date.now();
            if (now - lastVisibleRefreshRef.current < 2000) return;
            lastVisibleRefreshRef.current = now;
            refresh(false);
          };
          const onVisibility = () => {
            if (isPageVisible()) onWakeRefresh();
          };
          window.addEventListener(SYNC_EVENT, onSync);
          window.addEventListener("focus", onWakeRefresh);
          if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
            document.addEventListener("visibilitychange", onVisibility);
          }
          const timer = setInterval(() => {
            if (!mountedRef.current || !isPageVisible()) return;
            refresh(false);
          }, 15000);
          return () => {
            mountedRef.current = false;
            outsourceChannel.abortInFlight(sessionId);
            window.removeEventListener(SYNC_EVENT, onSync);
            window.removeEventListener("focus", onWakeRefresh);
            if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
              document.removeEventListener("visibilitychange", onVisibility);
            }
            clearInterval(timer);
          };
        }, [sessionId, refresh]);

        const mutate = useCallback(
          async (patch) => {
            mutatingRef.current = true;
            outsourceChannel.abortInFlight(sessionId);
            const seq = outsourceChannel.nextSeq(sessionId);
            if (mountedRef.current) setLoading(true);
            try {
              const next = await postOutsourceUpdate(sessionId, patch);
              if (mountedRef.current && seq === outsourceChannel.currentSeq(sessionId) && next && next.ok) {
                setData(next);
              }
              return next;
            } catch {
              return null;
            } finally {
              mutatingRef.current = false;
              if (mountedRef.current) setLoading(false);
            }
          },
          [sessionId],
        );

        return { data, loading, refresh, mutate };
      }

      function computePopoverPosition(anchorEl) {
        const width = 332;
        const estHeight = 460;
        const margin = 10;
        const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
        const vh = typeof window !== "undefined" ? window.innerHeight : 800;
        if (!anchorEl || typeof anchorEl.getBoundingClientRect !== "function") {
          return { left: Math.max(margin, vw - width - 24), bottom: 68 };
        }
        const rect = anchorEl.getBoundingClientRect();
        let left = rect.right - width;
        if (left < margin) left = Math.max(margin, rect.left);
        if (left + width > vw - margin) left = Math.max(margin, vw - width - margin);
        if (rect.top >= estHeight + 12 || rect.top >= vh - rect.bottom) {
          return { left: Math.round(left), bottom: Math.round(vh - rect.top + 8) };
        }
        return { left: Math.round(left), top: Math.round(rect.bottom + 8) };
      }

      function DualPoolPopover({ open, anchorRef, data, loading, onClose, onRefresh, onMutate }) {
        const popRef = useRef(null);
        const [pos, setPos] = useState(() => computePopoverPosition(anchorRef?.current));

        useEffect(() => {
          if (!open) return;
          setPos(computePopoverPosition(anchorRef?.current));
          const reposition = () => setPos(computePopoverPosition(anchorRef?.current));
          const onPointerDown = (e) => {
            if (popRef.current && popRef.current.contains(e.target)) return;
            if (anchorRef?.current && anchorRef.current.contains(e.target)) return;
            onClose();
          };
          const onKeyDown = (e) => {
            if (e.key === "Escape") onClose();
          };
          window.addEventListener("resize", reposition);
          window.addEventListener("scroll", reposition, true);
          document.addEventListener("pointerdown", onPointerDown, true);
          document.addEventListener("keydown", onKeyDown, true);
          return () => {
            window.removeEventListener("resize", reposition);
            window.removeEventListener("scroll", reposition, true);
            document.removeEventListener("pointerdown", onPointerDown, true);
            document.removeEventListener("keydown", onKeyDown, true);
          };
        }, [open, anchorRef, onClose]);

        if (!open) return null;

        const st = data?.state || { enabled: false, role: "none", model: "neon", thinking: "medium", webSearch: false, onceOnly: true, keepHistory: false, attachProject: false, continueChat: false, transport: "" };
        const roles = Array.isArray(data?.roles) && data.roles.length ? data.roles : FALLBACK_ROLES;
        const models = Array.isArray(data?.models) && data.models.length ? data.models : FALLBACK_MODELS;
        const thinkingLevels = Array.isArray(data?.thinkingLevels) && data.thinkingLevels.length ? data.thinkingLevels : FALLBACK_THINKING;
        const webConnected = Boolean(data?.browser?.connected);
        const desktopAvailable = Boolean(data?.desktop?.available);
        const activeTransport = st.transport || "auto";
        const latestRec = data?.latest?.latest || null;
        const pendingPage = data?.pendingPage || null;
        const queueBusy = Boolean(data?.queue?.busy);

        const content = h(
          "div",
          {
            ref: popRef,
            className: "dge-popover",
            role: "dialog",
            "aria-label": "双池切换：反重力模型池与 Gemini 免费池",
            style: pos,
            onClick: (e) => e.stopPropagation(),
          },
          h(
            "div",
            { className: "dge-seg" },
            h(
              "button",
              {
                type: "button",
                className: `dge-seg-btn${!st.enabled ? " is-active" : ""}`,
                onClick: async () => {
                  await onMutate({ enabled: false });
                  onClose();
                },
              },
              "反重力池",
            ),
            h(
              "button",
              {
                type: "button",
                className: `dge-seg-btn is-web${st.enabled ? " is-active" : ""}`,
                onClick: () => onMutate({ enabled: true }),
              },
              "Gemini 免费池",
            ),
          ),
          !st.enabled
            ? h(
                React.Fragment,
                null,
                h(
                  "div",
                  { className: "dge-agy-note" },
                  "当前使用本地反重力模型（可直接改文件、跑命令）。想省额度做深度规划、审稿或调研时，切到右侧「Gemini 免费池」即可直通。",
                ),
                latestRec
                  ? h(
                      "div",
                      { className: "dge-latest-card" },
                      h("div", { className: "dge-latest-title" }, `最近成果：${latestRec.actualLabel || "双子星"} · ${latestRec.charCount || 0} 字`),
                      h("div", null, "新开线程直接说「按刚才网页聊的做」即可自动读回接力。"),
                    )
                  : null,
              )
            : h(
                React.Fragment,
                null,
                h(
                  "div",
                  { className: "dge-conn-bar" },
                  h(
                    "span",
                    { className: "dge-conn-chips" },
                    h(
                      "span",
                      { className: "dge-conn-chip", title: data?.desktop?.reason || "macOS 官方 Gemini.app" },
                      h("span", { className: `dge-dot${desktopAvailable ? " is-online" : ""}` }),
                      h("span", null, desktopAvailable ? "桌面端在线" : "桌面端未开"),
                    ),
                    h(
                      "span",
                      { className: "dge-conn-chip", title: "BrowserOS neo 专属浏览器" },
                      h("span", { className: `dge-dot${webConnected ? " is-online" : ""}` }),
                      h("span", null, webConnected ? "网页版在线" : "网页版离线"),
                    ),
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: `dge-refresh-btn${loading ? " is-spinning" : ""}`,
                      title: "重新检测双通道在线状态",
                      onClick: () => onRefresh(true),
                    },
                    renderRefreshIcon(h),
                  ),
                ),
                h("div", { className: "dge-sec-label" }, "工作流预设（一键配齐模型与护栏）"),
                h(
                  "div",
                  { className: "dge-role-row" },
                  roles.map((r) =>
                    h(
                      "button",
                      {
                        key: r.id,
                        type: "button",
                        className: `dge-role-btn${(st.role || "none") === r.id ? " is-selected" : ""}`,
                        title: r.desc || r.name || r.label,
                        onClick: () => onMutate(ROLE_PRESET_PATCHES[r.id] || { enabled: true, role: r.id }),
                      },
                      r.label,
                    ),
                  ),
                ),
                h("div", { className: "dge-sec-label" }, "模型与思考强度"),
                h(
                  "div",
                  { className: "dge-model-grid" },
                  models.map((m) =>
                    h(
                      "button",
                      {
                        key: m.id,
                        type: "button",
                        className: `dge-model-card${st.model === m.id ? " is-selected" : ""}`,
                        onClick: () => onMutate({ enabled: true, model: m.id }),
                      },
                      h("span", { className: "dge-model-name" }, m.name),
                      h("span", { className: "dge-model-desc" }, m.desc || ""),
                    ),
                  ),
                ),
                st.model !== "auto"
                  ? h(
                      "div",
                      { className: "dge-think-row" },
                      thinkingLevels.map((t) =>
                        h(
                          "button",
                          {
                            key: t.id,
                            type: "button",
                            className: `dge-think-btn${st.thinking === t.id ? " is-selected" : ""}`,
                            onClick: () => onMutate({ enabled: true, thinking: t.id }),
                          },
                          `思考 ${t.label}`,
                        ),
                      ),
                    )
                  : null,
                h("div", { className: "dge-sec-label" }, "执行通道"),
                h(
                  "div",
                  { className: "dge-trans-row" },
                  TRANSPORT_OPTS.map((tr) =>
                    h(
                      "button",
                      {
                        key: tr.id,
                        type: "button",
                        className: `dge-think-btn${activeTransport === tr.id ? " is-selected" : ""}`,
                        onClick: () => onMutate({ enabled: true, transport: tr.id }),
                      },
                      tr.label,
                    ),
                  ),
                ),
                h(
                  "div",
                  { className: "dge-footer" },
                  h(
                    "label",
                    { className: "dge-check" },
                    h("input", {
                      type: "checkbox",
                      checked: Boolean(st.onceOnly),
                      onChange: (e) => onMutate({ onceOnly: e.target.checked }),
                    }),
                    h("span", null, "仅本次"),
                  ),
                  h(
                    "label",
                    { className: "dge-check" },
                    h("input", {
                      type: "checkbox",
                      checked: Boolean(st.webSearch),
                      onChange: (e) => onMutate({ webSearch: e.target.checked }),
                    }),
                    h("span", null, "联网搜索"),
                  ),
                  h(
                    "label",
                    { className: "dge-check", title: "勾选后自动脱敏打包当前项目源码（含 L0 骨架）上传" },
                    h("input", {
                      type: "checkbox",
                      checked: Boolean(st.attachProject),
                      onChange: (e) => onMutate({ attachProject: e.target.checked }),
                    }),
                    h("span", null, "附带项目"),
                  ),
                  h(
                    "label",
                    { className: "dge-check" },
                    h("input", {
                      type: "checkbox",
                      checked: Boolean(st.keepHistory),
                      onChange: (e) => onMutate({ keepHistory: e.target.checked }),
                    }),
                    h("span", null, "保留记录"),
                  ),
                  h(
                    "label",
                    { className: "dge-check", title: "在网页版原对话链接上继续追问（会自动保留记录）" },
                    h("input", {
                      type: "checkbox",
                      checked: Boolean(st.continueChat),
                      onChange: (e) => onMutate({ continueChat: e.target.checked, ...(e.target.checked ? { keepHistory: true } : {}) }),
                    }),
                    h("span", null, "续聊原网页"),
                  ),
                ),
                queueBusy
                  ? h("div", { className: "dge-latest-card" }, `🚦 队列运行中：${data?.queue?.activeLabel || "前序任务"}（新发送将自动排队防风控）`)
                  : null,
                pendingPage?.pageId
                  ? h("div", { className: "dge-latest-card" }, `📌 存在未拉回的后台标签页（pageId=${pendingPage.pageId}），发 /web fetch ${pendingPage.pageId} 可一键补抓`)
                  : null,
                h(
                  "div",
                  { className: "dge-web-tip" },
                  "支持边写边看真流式输出，写完自动归档 .md 并做质量门禁；发 /web doctor 可随时一键体检双通道。",
                ),
              ),
        );

        if (createPortal && typeof document !== "undefined" && document.body) {
          return createPortal(content, document.body);
        }
        return content;
      }

      function WebGeminiComposerPill(props) {
        const sessionId = detectSessionId(props);
        const { data, loading, refresh, mutate } = useOutsourceController(sessionId);
        const [open, setOpen] = useState(false);
        const btnRef = useRef(null);

        const st = data?.state || { enabled: false, role: "none", model: "neon", thinking: "medium", webSearch: false, onceOnly: true, keepHistory: false, attachProject: false, continueChat: false, transport: "" };
        const connected = Boolean(data?.browser?.connected) || Boolean(data?.desktop?.available);
        const label = formatShortPillText(st, data?.models, data?.thinkingLevels, data?.roles);

        return h(
          React.Fragment,
          null,
          h(
            "button",
            {
              ref: btnRef,
              type: "button",
              className: `dge-pill-btn${st.enabled ? " is-web-active" : ""}`,
              "data-dge-web-pill": "1",
              title: st.enabled
                ? `当前走 Gemini 网页免费池（${label}），不消耗反重力额度`
                : "当前走反重力额度池，点击可切换至 Gemini 网页免费池",
              onClick: () => {
                const next = !open;
                setOpen(next);
                if (next) refresh(true);
              },
            },
            renderSparkleIcon(h, 12),
            h("span", { style: { overflow: "hidden", textOverflow: "ellipsis" } }, label),
            h("span", { className: `dge-dot${connected ? " is-online" : ""}` }),
          ),
          h(DualPoolPopover, {
            open,
            anchorRef: btnRef,
            data,
            loading,
            onClose: () => setOpen(false),
            onRefresh: refresh,
            onMutate: mutate,
          }),
        );
      }

      function WebGeminiModelOption(props) {
        const sessionId = detectSessionId(props);
        const { data, loading, refresh, mutate } = useOutsourceController(sessionId);
        const [open, setOpen] = useState(false);
        const rowRef = useRef(null);

        const st = data?.state || { enabled: false, role: "none", model: "neon", thinking: "medium", webSearch: false, onceOnly: true, keepHistory: false, attachProject: false, continueChat: false, transport: "" };
        const connected = Boolean(data?.browser?.connected) || Boolean(data?.desktop?.available);
        const label = formatShortPillText(st, data?.models, data?.thinkingLevels, data?.roles);

        return h(
          React.Fragment,
          null,
          h(
            "button",
            {
              ref: rowRef,
              type: "button",
              className: "dge-model-opt",
              onClick: (e) => {
                e.stopPropagation();
                const next = !open;
                setOpen(next);
                if (next) refresh(true);
              },
            },
            h(
              "span",
              { className: "dge-model-opt-left" },
              renderSparkleIcon(h, 13),
              h("span", null, "Gemini 网页免费池"),
            ),
            h(
              "span",
              { className: "dge-model-opt-right" },
              h("span", null, label),
              h("span", { className: `dge-dot${connected ? " is-online" : ""}` }),
            ),
          ),
          h(DualPoolPopover, {
            open,
            anchorRef: rowRef,
            data,
            loading,
            onClose: () => setOpen(false),
            onRefresh: refresh,
            onMutate: mutate,
          }),
        );
      }

      const FIVE_H_WINDOW_MS = 5 * 3_600_000;
      const SEVEN_D_WINDOW_MS = 7 * 24 * 3_600_000;

      function formatClientCompactEta(ms) {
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

      function computeClientQuotaPacing(remainingPercent, resetTimeIso, windowMs, now = Date.now()) {
        if (typeof remainingPercent !== "number" || !Number.isFinite(remainingPercent) || windowMs <= 0) {
          return null;
        }
        if (!resetTimeIso || typeof resetTimeIso !== "string") return null;
        const resetMs = Date.parse(resetTimeIso);
        if (Number.isNaN(resetMs)) return null;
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
            etaHint = `预计撑 ${formatClientCompactEta(projectedRemainMs)}`;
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
          etaHint,
        };
      }

      function quotaToneColor(percent) {
        if (typeof percent !== "number" || !Number.isFinite(percent)) return "#9ca3af";
        // 与手机端 DSH Go 一致的 iPhone 电量三色阶：>50% 翡翠绿，21%-50% 暖琥珀黄，<=20% 珊瑚红
        if (percent > 50) return "#30d158";
        if (percent > 20) return "#f5a623";
        return "#ff453a";
      }

      function renderDualRingSvg(h, fiveHour, weekly, size = 18) {
        const has5h = typeof fiveHour === "number" && Number.isFinite(fiveHour);
        const hasWk = typeof weekly === "number" && Number.isFinite(weekly);
        if (!has5h && !hasWk) return null;
        const outerPct = Math.max(0, Math.min(100, has5h ? fiveHour : weekly));
        const innerPct = has5h && hasWk ? Math.max(0, Math.min(100, weekly)) : null;
        const outerStroke = innerPct === null ? 2.4 : 2.15;
        const outerR = 7.6;
        const outerC = 2 * Math.PI * outerR;
        const outerDash = (outerPct / 100) * outerC;
        const innerR = 4.15;
        const innerC = 2 * Math.PI * innerR;
        const innerDash = innerPct === null ? 0 : (innerPct / 100) * innerC;
        const trackColor = "rgba(127, 127, 127, 0.22)";

        const children = [
          h("circle", {
            key: "ot",
            cx: 10,
            cy: 10,
            r: outerR,
            fill: "none",
            stroke: trackColor,
            strokeWidth: outerStroke,
          }),
        ];
        if (outerPct > 0) {
          children.push(
            h("circle", {
              key: "oa",
              cx: 10,
              cy: 10,
              r: outerR,
              fill: "none",
              stroke: quotaToneColor(outerPct),
              strokeWidth: outerStroke,
              strokeLinecap: "round",
              strokeDasharray: `${outerDash.toFixed(2)} ${outerC.toFixed(2)}`,
              transform: "rotate(-90 10 10)",
            }),
          );
        }
        if (innerPct !== null) {
          children.push(
            h("circle", {
              key: "it",
              cx: 10,
              cy: 10,
              r: innerR,
              fill: "none",
              stroke: trackColor,
              strokeWidth: 1.95,
            }),
          );
          if (innerPct > 0) {
            children.push(
              h("circle", {
                key: "ia",
                cx: 10,
                cy: 10,
                r: innerR,
                fill: "none",
                stroke: quotaToneColor(innerPct),
                strokeWidth: 1.95,
                strokeLinecap: "round",
                strokeDasharray: `${innerDash.toFixed(2)} ${innerC.toFixed(2)}`,
                transform: "rotate(-90 10 10)",
              }),
            );
          }
        }

        return h(
          "svg",
          {
            width: size,
            height: size,
            viewBox: "0 0 20 20",
            style: { flexShrink: 0, display: "block" },
            "aria-hidden": "true",
          },
          ...children,
        );
      }

      function computeQuotaPopoverPosition(anchorEl) {
        const width = 318;
        const estHeight = 320;
        const margin = 10;
        const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
        const vh = typeof window !== "undefined" ? window.innerHeight : 800;
        if (!anchorEl || typeof anchorEl.getBoundingClientRect !== "function") {
          return { left: Math.max(margin, vw - width - 24), bottom: 68 };
        }
        const rect = anchorEl.getBoundingClientRect();
        let left = rect.right - width;
        if (left < margin) left = Math.max(margin, rect.left);
        if (left + width > vw - margin) left = Math.max(margin, vw - width - margin);
        if (rect.top >= estHeight + 12 || rect.top >= vh - rect.bottom) {
          return { left: Math.round(left), bottom: Math.round(vh - rect.top + 8) };
        }
        return { left: Math.round(left), top: Math.round(rect.bottom + 8) };
      }

      function QuotaDetailPopover({ open, anchorRef, data, loading, onClose, onRefresh }) {
        const popRef = useRef(null);
        const [pos, setPos] = useState(() => computeQuotaPopoverPosition(anchorRef?.current));

        useEffect(() => {
          if (!open) return;
          setPos(computeQuotaPopoverPosition(anchorRef?.current));
          const reposition = () => setPos(computeQuotaPopoverPosition(anchorRef?.current));
          const onPointerDown = (e) => {
            if (popRef.current && popRef.current.contains(e.target)) return;
            if (anchorRef?.current && anchorRef.current.contains(e.target)) return;
            onClose();
          };
          const onKeyDown = (e) => {
            if (e.key === "Escape") onClose();
          };
          window.addEventListener("resize", reposition);
          window.addEventListener("scroll", reposition, true);
          document.addEventListener("pointerdown", onPointerDown, true);
          document.addEventListener("keydown", onKeyDown, true);
          return () => {
            window.removeEventListener("resize", reposition);
            window.removeEventListener("scroll", reposition, true);
            document.removeEventListener("pointerdown", onPointerDown, true);
            document.removeEventListener("keydown", onKeyDown, true);
          };
        }, [open, anchorRef, onClose]);

        if (!open || !data?.available) return null;

        const rawFamilies = Array.isArray(data.families) ? data.families : [];
        const isUntracked = Boolean(data.untracked);
        const activeKey = isUntracked ? "" : (data.activeFamily || data.active?.key || "");
        const families = [...rawFamilies].sort((a, b) => {
          if (a.key === activeKey && b.key !== activeKey) return -1;
          if (b.key === activeKey && a.key !== activeKey) return 1;
          return 0;
        });

        const active = isUntracked ? null : (data.active || families[0] || null);
        const isLow = Boolean(
          !isUntracked &&
            ((typeof active?.fiveHour === "number" && active.fiveHour <= 20) ||
              (typeof active?.weekly === "number" && active.weekly <= 20)),
        );
        const displayModelLabel = data.displayModelLabel || data.activeModel || data.activeProvider || "当前模型";

        const renderBarRow = (key, label, percent, resetText, resetAt, windowMs) => {
          if (typeof percent !== "number" || !Number.isFinite(percent)) return null;
          const pct = Math.max(0, Math.min(100, Math.round(percent)));
          const color = quotaToneColor(pct);
          const metaLabel = resetText ? `${label} · ${resetText}` : label;
          const pacing = computeClientQuotaPacing(pct, resetAt, windowMs);
          const showRace = Boolean(pacing?.showTimeMarker);
          const barTitle = pacing
            ? `${pct}% · ${pacing.raceLabel}${pacing.etaHint ? ` · ${pacing.etaHint}` : ""} · 窗口剩余时间 ${Math.round(pacing.timeRemainingFraction * 100)}%${resetText ? ` · ${resetText}` : ""}`
            : metaLabel;
          const raceColor =
            pct <= 5
              ? "#ff453a"
              : pacing?.status === "surplus"
                ? "#30d158"
                : pacing?.status === "burning_fast"
                  ? "#f5a623"
                  : undefined;
          const isClose = showRace && Math.abs(pacing.rabbitLeftPct - pacing.markerLeftPct) < 7;
          return h(
            "div",
            { key, className: "dge-quota-row" },
            h(
              "div",
              { className: "dge-quota-row-meta" },
              h("span", { className: "dge-quota-row-label", title: barTitle }, metaLabel),
              h("span", { className: "dge-quota-row-pct", style: { color }, title: barTitle }, `${pct}%`),
            ),
            h(
              "div",
              { className: `dge-quota-track${showRace ? " has-race" : ""}`, title: barTitle },
              h("div", { className: "dge-quota-fill", style: { width: `${pct}%`, background: color } }),
              showRace
                ? h("span", {
                    className: "dge-quota-pace-marker",
                    "data-pace-status": pacing.status,
                    style: { left: `${pacing.markerLeftPct}%` },
                  })
                : null,
              showRace
                ? h(
                    "span",
                    {
                      className: "dge-quota-tortoise",
                      style: { left: `${pacing.markerLeftPct}%` },
                      "aria-hidden": "true",
                    },
                    "🐢",
                  )
                : null,
              showRace
                ? h(
                    "span",
                    {
                      className: `dge-quota-rabbit${isClose ? " is-close" : ""}`,
                      style: { left: `${pacing.rabbitLeftPct}%` },
                      "aria-hidden": "true",
                    },
                    "🐇",
                  )
                : null,
            ),
            showRace &&
              h(
                "div",
                { className: "dge-quota-race-meta" },
                h("span", { style: raceColor ? { color: raceColor, fontWeight: 600 } : undefined }, pacing.raceLabel),
                pacing.etaHint &&
                  h(
                    "span",
                    { style: pacing.etaHint.startsWith("预计撑") ? { color: "#f5a623", fontWeight: 600 } : { opacity: 0.78 } },
                    pacing.etaHint,
                  ),
              ),
          );
        };

        const body = h(
          "div",
          {
            ref: popRef,
            className: "dge-popover dge-quota-pop",
            style: pos,
            role: "dialog",
            "aria-label": "当前在线 AI 全池余量",
          },
          h(
            "div",
            { className: "dge-quota-head" },
            h(
              "div",
              { className: "dge-quota-title-wrap" },
              h("span", { className: "dge-quota-title" }, "在线 AI 全池余量"),
              data.accountCount > 0 && h("span", { className: "dge-quota-acc-tag" }, `${families.length} 个活池`),
            ),
            h(
              "button",
              {
                type: "button",
                className: `dge-refresh-btn${loading ? " is-spinning" : ""}`,
                title: "重新读取最新余量",
                onClick: () => onRefresh(),
              },
              renderRefreshIcon(h),
            ),
          ),
          isUntracked &&
            h(
              "div",
              { className: "dge-quota-untracked-tip" },
              `当前模型：${displayModelLabel}（按量计费 / 无固定周池）`,
            ),
          ...families.map((fam) => {
            const isCur = Boolean(activeKey) && fam.key === activeKey;
            return h(
              "div",
              { key: fam.key, className: `dge-quota-fam${isCur ? " is-active" : ""}` },
              h(
                "div",
                { className: "dge-quota-fam-head" },
                h(
                  "span",
                  { className: "dge-quota-fam-name" },
                  renderDualRingSvg(h, fam.fiveHour, fam.weekly, 15),
                  h("span", null, fam.label || fam.key),
                ),
                isCur && h("span", { className: "dge-quota-cur-badge" }, "当前"),
              ),
              renderBarRow("wk", fam.fiveHour === null ? "周总额度" : "内环 · 周总额度", fam.weekly, fam.weeklyReset, fam.weeklyResetAt, SEVEN_D_WINDOW_MS),
              renderBarRow("5h", "外环 · 5 小时池", fam.fiveHour, fam.fiveHourReset, fam.fiveHourResetAt, FIVE_H_WINDOW_MS),
              fam.note &&
                h(
                  "div",
                  {
                    key: "note",
                    className: "dge-quota-row-label",
                    style: { fontSize: "11px", opacity: 0.78, marginTop: "2px" },
                    title: fam.note,
                  },
                  fam.statusOnly ? `● ${fam.note}` : fam.note,
                ),
            );
          }),
          h(
            "div",
            { className: "dge-quota-legend" },
            h("span", null, "外环 5h · 内环周"),
            h("span", null, "绿>50% · 黄21-50% · 红≤20%"),
          ),
          isLow &&
            h(
              "div",
              { className: "dge-quota-low-tip" },
              "当前池余量偏低，建议切换备用模型池或点右侧「网页池」省额度。",
            ),
        );

        return createPortal && typeof document !== "undefined" && document.body ? createPortal(body, document.body) : body;
      }

      const CLIENT_UNTRACKED_PROVIDER_RE = /(?:deepseek|openrouter|moonshot|kimi|zhipu|glm|minimax|qwen|dashscope|bailian|siliconflow|doubao|volcengine|ark|xai|grok|mistral|groq|together|fireworks|perplexity|bedrock|vertex|azure)/;

      function inferClientQuotaFamily(modelId, providerId = "") {
        let effectiveProvider = String(providerId || "").trim().toLowerCase();
        let effectiveModel = String(modelId || "").trim().toLowerCase();

        if (
          (!effectiveProvider || effectiveProvider === "effort-direct" || effectiveProvider === "00-effort-direct") &&
          effectiveModel.includes("__")
        ) {
          const sepIdx = effectiveModel.indexOf("__");
          const maybeProv = effectiveModel.slice(0, sepIdx).trim();
          const rest = effectiveModel.slice(sepIdx + 2).split("@@")[0].trim();
          if (maybeProv) effectiveProvider = maybeProv;
          if (rest) effectiveModel = rest;
        }

        const combined = `${effectiveProvider} ${effectiveModel}`.trim();
        if (!combined) return "";
        if (/(local-free|本机免费|omlx|ollama|lmstudio)/.test(combined)) return "local-free";
        if (/(gemini-free|免费双子星|free-dock|web-gemini)/.test(combined)) return "gemini-free";
        if (/(00-omni-auto|omni-auto|智驭)/.test(combined)) return "__omni_auto__";

        if (effectiveProvider === "antigravity" || effectiveProvider === "agy") {
          if (/(claude|anthropic|sonnet|opus|haiku|fable)/.test(effectiveModel)) return "agy-anthropic";
          if (/(gpt-oss|openai|\bgpt[-_ ])/.test(effectiveModel)) return "openai";
          return "google";
        }
        if (effectiveProvider === "anthropic" || effectiveProvider === "claude-code" || effectiveProvider === "claude") {
          return "anthropic";
        }
        if (effectiveProvider === "codex" || effectiveProvider === "openai-codex" || effectiveProvider === "openai") {
          return "openai";
        }
        if (CLIENT_UNTRACKED_PROVIDER_RE.test(effectiveProvider) || /deepseek/.test(effectiveModel)) {
          return "";
        }

        if (/(claude|anthropic|sonnet|opus|haiku|fable)/.test(effectiveModel)) return "anthropic";
        if (/(^gpt|\bgpt[-_ ]|\/gpt|__gpt|openai|gpt-oss|codex|astra|sol|terra|luna|\bo1-|\bo3-|\bo4-)/.test(effectiveModel)) return "openai";
        if (/(gemini|google|antigravity|neon|carbon|helium|hydrogen|argon)/.test(effectiveModel)) return "google";
        return "";
      }

      function lookupModelDisplayName(snap, provider, model) {
        if (!snap || !Array.isArray(snap.groups)) return "";
        for (const group of snap.groups) {
          if (!group || !Array.isArray(group.models)) continue;
          const groupProv = typeof group.id === "string" && group.id
            ? group.id
            : (typeof group.provider === "string" ? group.provider : (group.provider?.id || ""));
          if (provider && groupProv && groupProv !== provider) continue;
          for (const m of group.models) {
            if (!m) continue;
            const id = typeof m === "string" ? m : (m.id || m.model || "");
            if (id === model) {
              return String((typeof m === "object" ? (m.name || m.displayName || m.label) : "") || "").trim();
            }
          }
        }
        return "";
      }

      function readSelectionFromModelDirectory(store) {
        if (!store || typeof store.getSnapshot !== "function") return null;
        try {
          const snap = store.getSnapshot();
          const sel = snap?.pending || snap?.current || null;
          if (!sel) return null;
          const provider = String(sel.provider || sel.providerId || "").trim();
          const model = String(sel.model || sel.modelId || sel.id || "").trim();
          if (!provider && !model) return null;
          const modelName = String(sel.modelName || sel.name || lookupModelDisplayName(snap, provider, model) || "").trim();
          return { provider, model, modelName };
        } catch {
          return null;
        }
      }

      function isSelfOrPopoverControl(el, btnEl) {
        if (!el || el === btnEl) return true;
        if (el.getAttribute?.("data-dge-quota-badge") === "1") return true;
        if (el.getAttribute?.("data-dge-web-pill") === "1") return true;
        const cls = typeof el.className === "string" ? el.className : String(el.getAttribute?.("class") || "");
        if (/\b(?:dge-pill-btn|dol-pill-btn)\b/.test(cls)) return true;
        if (typeof el.closest === "function" && el.closest(".dge-popover, .dol-pop, [role='menu'], [role='listbox'], [role='dialog']")) {
          return true;
        }
        return false;
      }

      function findComposerDomScope(btnEl) {
        if (!btnEl) return null;
        if (typeof btnEl.closest === "function") {
          const form = btnEl.closest("form");
          if (form) return form;
          const named = btnEl.closest("[class*='composer'], [class*='Composer'], [class*='input-box'], [class*='chat-input']");
          if (named) return named;
        }
        let cur = btnEl.parentElement;
        for (let i = 0; i < 6 && cur; i += 1) {
          if (typeof cur.querySelector === "function" && cur.querySelector("[data-provider-id][data-model-id]")) {
            return cur;
          }
          cur = cur.parentElement;
        }
        return btnEl.parentElement?.parentElement || null;
      }

      function detectComposerModelSelection(props, btnEl) {
        // 1. 优先从 props 显式读取
        const propProvider = String(
          props?.provider ||
            props?.model?.provider ||
            props?.selectedModel?.provider ||
            props?.session?.provider ||
            "",
        ).trim();
        const propModel = String(
          (typeof props?.model === "string" ? props.model : (props?.model?.id || props?.model?.model || "")) ||
            props?.selectedModel?.id ||
            (typeof props?.session?.model === "string" ? props.session.model : (props?.session?.model?.id || "")) ||
            "",
        ).trim();
        const propName = String(
          props?.model?.name || props?.selectedModel?.name || props?.session?.model?.name || "",
        ).trim();
        if (propProvider || propModel) {
          return { provider: propProvider, model: propModel, modelName: propName };
        }

        // 2. 从 DOM 精确读取原生 [data-provider-id][data-model-id]（优先 trigger 按钮内部）
        if (!btnEl) return null;
        const scope = findComposerDomScope(btnEl);
        if (scope && typeof scope.querySelectorAll === "function") {
          const triggerNodes = scope.querySelectorAll(
            "button [data-provider-id][data-model-id], [role='combobox'] [data-provider-id][data-model-id], [aria-haspopup='menu'] [data-provider-id][data-model-id]",
          );
          for (const node of triggerNodes) {
            if (isSelfOrPopoverControl(node, btnEl)) continue;
            const prov = String(node.getAttribute?.("data-provider-id") || "").trim();
            const mod = String(node.getAttribute?.("data-model-id") || "").trim();
            if (prov || mod) {
              const name = String(node.textContent || "").replace(/\s+/g, " ").trim();
              return { provider: prov, model: mod, modelName: name };
            }
          }
          const anyNodes = scope.querySelectorAll("[data-provider-id][data-model-id]");
          for (const node of anyNodes) {
            if (isSelfOrPopoverControl(node, btnEl)) continue;
            const prov = String(node.getAttribute?.("data-provider-id") || "").trim();
            const mod = String(node.getAttribute?.("data-model-id") || "").trim();
            if (prov || mod) {
              const name = String(node.textContent || "").replace(/\s+/g, " ").trim();
              return { provider: prov, model: mod, modelName: name };
            }
          }

          // 3. 老宿主兜底按钮扫描（严格排除自家按钮与弹窗选项，优先 combobox / menu trigger）
          const primaryControls = scope.querySelectorAll("button[aria-haspopup='menu'], [role='combobox']");
          for (const el of primaryControls) {
            if (isSelfOrPopoverControl(el, btnEl)) continue;
            const label = `${el.getAttribute?.("aria-label") || ""} ${el.getAttribute?.("title") || ""} ${el.textContent || ""}`
              .replace(/\s+/g, " ")
              .trim();
            if (!label || label.length > 140) continue;
            if (inferClientQuotaFamily(label, "")) {
              return { provider: "", model: label, modelName: label };
            }
          }
          const fallbackControls = scope.querySelectorAll("button, [role='button']");
          for (const el of fallbackControls) {
            if (isSelfOrPopoverControl(el, btnEl)) continue;
            const label = `${el.getAttribute?.("aria-label") || ""} ${el.getAttribute?.("title") || ""} ${el.textContent || ""}`
              .replace(/\s+/g, " ")
              .trim();
            if (!label || label.length > 140) continue;
            if (inferClientQuotaFamily(label, "")) {
              return { provider: "", model: label, modelName: label };
            }
          }
        }
        return null;
      }

      function selectionsEqual(a, b) {
        if (!a && !b) return true;
        if (!a || !b) return false;
        return a.provider === b.provider && a.model === b.model && a.modelName === b.modelName;
      }

      function pickClientActiveSelection(data, selection) {
        const families = Array.isArray(data?.families) ? data.families : [];
        const hasSel = Boolean(selection && (selection.provider || selection.model));
        if (hasSel) {
          const fam = inferClientQuotaFamily(selection.model, selection.provider);
          if (fam === "__omni_auto__") {
            const paid = families.filter((f) => f && !/free|local/i.test(String(f.poolKey || f.key || "")));
            const healthy = paid
              .filter((f) => !f.inCooldown && !f.rateLimited && !f.weeklyExhausted)
              .sort((a, b) => (b.effectiveWeekly ?? b.weekly ?? 0) - (a.effectiveWeekly ?? a.weekly ?? 0));
            const hit = healthy[0] || paid[0] || null;
            return { active: hit, untracked: !hit };
          }
          if (fam === "agy-anthropic") {
            const hit =
              families.find((f) => f && f.key === "agy-anthropic") ||
              families.find((f) => f && f.key === "anthropic" && f.source === "agy") ||
              families.find((f) => f && f.key === "anthropic") ||
              null;
            return { active: hit, untracked: !hit };
          }
          if (fam) {
            const hit = families.find((f) => f && (f.key === fam || f.poolKey === fam || f.provider === fam));
            if (hit) return { active: hit, untracked: false };
            return { active: null, untracked: true };
          }
          // 明确选中了无周池/按量模型（如 DeepSeek 官方），绝不回退冒充反重力 Google
          return { active: null, untracked: true };
        }

        if (data?.untracked) {
          return { active: null, untracked: true };
        }
        return { active: data?.active || data?.primary || families[0] || null, untracked: false };
      }

      function renderUntrackedRingSvg(h, size = 18) {
        const trackColor = "rgba(127, 127, 127, 0.30)";
        return h(
          "svg",
          {
            width: size,
            height: size,
            viewBox: "0 0 20 20",
            style: { flexShrink: 0, display: "block" },
            "aria-hidden": "true",
          },
          h("circle", {
            cx: 10,
            cy: 10,
            r: 7.6,
            fill: "none",
            stroke: trackColor,
            strokeWidth: 2.15,
          }),
          h("circle", {
            cx: 10,
            cy: 10,
            r: 4.15,
            fill: "none",
            stroke: trackColor,
            strokeWidth: 1.95,
          }),
        );
      }

      function QuotaRingComposerBadge(props) {
        const sessionId = detectSessionId(props);
        const [data, setData] = useState(null);
        const [loading, setLoading] = useState(false);
        const [open, setOpen] = useState(false);
        const [modelSel, setModelSel] = useState(() => {
          const store =
            typeof props?.getModelDirectory === "function"
              ? props.getModelDirectory()
              : (typeof props?.getModelDirectoryForSession === "function" ? props.getModelDirectoryForSession(sessionId) : null);
          return readSelectionFromModelDirectory(store) || detectComposerModelSelection(props, null);
        });
        const btnRef = useRef(null);
        const mountedRef = useRef(true);
        const seqRef = useRef(0);
        const abortRef = useRef(null);
        const inFlightRef = useRef(null);
        const lastWakeAtRef = useRef(0);
        const modelSelRef = useRef(modelSel);
        modelSelRef.current = modelSel;
        const dirSelRef = useRef(null);
        const propsRef = useRef(props);
        propsRef.current = props;

        const { active, untracked } = pickClientActiveSelection(data, modelSel);
        const hasActive5h = typeof active?.fiveHour === "number" && Number.isFinite(active.fiveHour);
        const hasActiveWk = typeof active?.weekly === "number" && Number.isFinite(active.weekly);
        const badgeMounted = Boolean(data?.available && (untracked || !active || hasActive5h || hasActiveWk || active?.note));

        const applySelection = useCallback((next) => {
          if (!selectionsEqual(next, modelSelRef.current)) {
            modelSelRef.current = next;
            setModelSel(next);
          }
        }, []);

        const fetchQuota = useCallback(async (forceRefresh = false, selOverride = null) => {
          if (!forceRefresh && inFlightRef.current) {
            return inFlightRef.current;
          }
          if (forceRefresh && abortRef.current) {
            try { abortRef.current.abort(); } catch {}
          }
          const seq = ++seqRef.current;
          const controller = createAbortController();
          abortRef.current = controller;
          if (mountedRef.current) setLoading(true);
          const task = (async () => {
            try {
              const params = new URLSearchParams();
              if (sessionId) params.set("sessionId", sessionId);
              const sel = selOverride || modelSelRef.current || null;
              if (sel?.provider) params.set("provider", sel.provider.slice(0, 80));
              if (sel?.model) params.set("model", sel.model.slice(0, 120));
              const fam = sel ? inferClientQuotaFamily(sel.model, sel.provider) : "";
              if (fam && fam !== "__omni_auto__") params.set("family", fam);
              else if (sel && (sel.provider || sel.model)) params.set("family", "untracked");
              if (forceRefresh) params.set("refresh", "1");
              const qs = params.toString();
              const init = {
                method: "GET",
                credentials: "same-origin",
                cache: "no-store",
              };
              if (controller?.signal) init.signal = controller.signal;
              const res = await fetch(qs ? `${QUOTA_API_PATH}?${qs}` : QUOTA_API_PATH, init);
              if (!res.ok) return null;
              const json = await res.json();
              if (mountedRef.current && seq === seqRef.current && json && json.ok) {
                setData(json);
                lastWakeAtRef.current = Date.now();
                try {
                  window.dispatchEvent(new CustomEvent(QUOTA_SYNC_EVENT, { detail: json }));
                } catch {}
              }
              return json;
            } catch {
              return null;
            } finally {
              if (inFlightRef.current === task) inFlightRef.current = null;
              if (abortRef.current === controller) abortRef.current = null;
              if (mountedRef.current) setLoading(false);
            }
          })();
          inFlightRef.current = task;
          return task;
        }, [sessionId]);

        useEffect(() => {
          const getDir = props?.getModelDirectory;
          const getDirForSession = props?.getModelDirectoryForSession;
          const subscribeReady = props?.subscribeModelDirectoriesReady;
          let offStore = null;
          let offReady = null;
          dirSelRef.current = null;
          const resolveStore = () => {
            if (typeof getDir === "function") return getDir();
            if (typeof getDirForSession === "function") return getDirForSession(sessionId);
            return null;
          };
          const bindStore = () => {
            if (typeof offStore === "function") {
              try { offStore(); } catch {}
              offStore = null;
            }
            const store = resolveStore();
            if (!store) return false;
            const syncFromStore = () => {
              if (!mountedRef.current) return;
              const sel = readSelectionFromModelDirectory(store);
              dirSelRef.current = sel;
              if (sel) applySelection(sel);
            };
            const initialSel = readSelectionFromModelDirectory(store);
            dirSelRef.current = initialSel;
            if (initialSel) applySelection(initialSel);
            else applySelection(detectComposerModelSelection(propsRef.current, btnRef.current));
            if (typeof store.subscribe === "function") {
              try {
                const unsub = store.subscribe(syncFromStore);
                offStore = typeof unsub === "function" ? unsub : (typeof unsub?.dispose === "function" ? () => unsub.dispose() : null);
              } catch {}
            }
            return true;
          };
          if (!bindStore()) {
            applySelection(detectComposerModelSelection(propsRef.current, btnRef.current));
            if (typeof subscribeReady === "function") {
              offReady = subscribeReady(() => {
                if (mountedRef.current) bindStore();
              });
            }
          }
          return () => {
            if (typeof offStore === "function") { try { offStore(); } catch {} }
            if (typeof offReady === "function") { try { offReady(); } catch {} }
          };
        }, [sessionId, props?.getModelDirectory, props?.getModelDirectoryForSession, props?.subscribeModelDirectoriesReady, applySelection]);

        useEffect(() => {
          if (dirSelRef.current) return;
          const next = detectComposerModelSelection(propsRef.current, btnRef.current);
          if (next) applySelection(next);
        }, [props?.model, props?.provider, props?.selectedModel, props?.session?.model, applySelection]);

        useEffect(() => {
          if (!badgeMounted || typeof MutationObserver !== "function" || !btnRef.current) return;
          const scope = findComposerDomScope(btnRef.current);
          if (!scope) return;
          let debounceTimer = null;
          const syncSelectionFromDom = () => {
            if (!mountedRef.current || dirSelRef.current) return;
            const next = detectComposerModelSelection(propsRef.current, btnRef.current);
            if (next) applySelection(next);
          };
          syncSelectionFromDom();
          const observer = new MutationObserver(() => {
            if (debounceTimer) window.clearTimeout(debounceTimer);
            debounceTimer = window.setTimeout(syncSelectionFromDom, 120);
          });
          try {
            observer.observe(scope, {
              subtree: true,
              childList: true,
              characterData: true,
              attributes: true,
              attributeFilter: ["data-provider-id", "data-model-id", "aria-label", "title"],
            });
          } catch {}
          return () => {
            if (debounceTimer) window.clearTimeout(debounceTimer);
            try { observer.disconnect(); } catch {}
          };
        }, [sessionId, badgeMounted, applySelection]);

        useEffect(() => {
          mountedRef.current = true;
          fetchQuota(false);
          const onWakeRefresh = () => {
            if (!mountedRef.current || !isPageVisible()) return;
            const now = Date.now();
            if (now - lastWakeAtRef.current < 2000) return;
            lastWakeAtRef.current = now;
            fetchQuota(false);
          };
          const onVisibility = () => {
            if (isPageVisible()) onWakeRefresh();
          };
          const onSync = (ev) => {
            if (!mountedRef.current) return;
            const detail = ev?.detail;
            if (!detail || !detail.ok) return;
            setData((prev) => {
              if (!prev || detail.sessionId === sessionId) return detail;
              return {
                ...prev,
                available: detail.available,
                degraded: detail.degraded,
                accountCount: detail.accountCount,
                omniPoolCount: detail.omniPoolCount,
                primary: detail.primary,
                compactTag: detail.compactTag,
                families: detail.families,
                updatedAt: detail.updatedAt,
              };
            });
          };
          const timer = window.setInterval(() => {
            if (mountedRef.current && isPageVisible()) {
              fetchQuota(false);
            }
          }, 60_000);
          window.addEventListener("focus", onWakeRefresh);
          window.addEventListener(QUOTA_SYNC_EVENT, onSync);
          if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
            document.addEventListener("visibilitychange", onVisibility);
          }
          return () => {
            mountedRef.current = false;
            try { abortRef.current?.abort(); } catch {}
            inFlightRef.current = null;
            window.clearInterval(timer);
            window.removeEventListener("focus", onWakeRefresh);
            window.removeEventListener(QUOTA_SYNC_EVENT, onSync);
            if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
              document.removeEventListener("visibilitychange", onVisibility);
            }
          };
        }, [fetchQuota, sessionId]);

        if (!data?.available) return null;

        const displayModelLabel = modelSel?.modelName || modelSel?.model || data?.activeModel || modelSel?.provider || data?.activeProvider || "当前模型";

        if (untracked || !active) {
          const tip = `当前模型 ${displayModelLabel}（未接入周额池）· 点击查看在线 AI 全池余量`;
          return h(
            React.Fragment,
            null,
            h(
              "button",
              {
                ref: btnRef,
                type: "button",
                className: "dge-quota-btn is-untracked",
                "data-dge-quota-badge": "1",
                "data-dge-quota-family": "untracked",
                "data-metric-kind": "quota",
                title: tip,
                "aria-label": tip,
                onClick: () => {
                  const next = !open;
                  setOpen(next);
                  if (next) fetchQuota(true);
                },
              },
              renderUntrackedRingSvg(h, 18),
              h("span", null, "按量"),
            ),
            h(QuotaDetailPopover, {
              open,
              anchorRef: btnRef,
              data: { ...data, active: null, activeFamily: null, untracked: true, displayModelLabel },
              loading,
              onClose: () => setOpen(false),
              onRefresh: () => fetchQuota(true),
            }),
          );
        }

        const has5h = hasActive5h;
        const hasWk = hasActiveWk;
        const statusOnly = !has5h && !hasWk;
        if (statusOnly && !active.note) return null;

        // 口径对齐：周余量优先（当周池存在且周余量偏低或缺失5h时展示周余量，绝不被 5h=100% 掩盖周耗尽）
        const primaryPct = hasWk && (active.weekly <= 20 || !has5h || active.weekly < active.fiveHour)
          ? active.weekly
          : (has5h ? active.fiveHour : active.weekly);
        const isFreePool = /free|local/i.test(String(active.poolKey || active.key || ""));
        const isLow = !isFreePool && (Boolean(active.rateLimited || active.inCooldown) || (has5h && active.fiveHour <= 20) || (hasWk && active.weekly <= 20));
        const tipParts = [];
        if (hasWk) tipParts.push(`${has5h ? "内环 " : ""}周总额度 ${active.weekly}%${active.weeklyReset ? `（${active.weeklyReset}）` : ""}`);
        if (has5h) tipParts.push(`外环 5小时池 ${active.fiveHour}%${active.fiveHourReset ? `（${active.fiveHourReset}）` : ""}`);
        if (active.note) tipParts.push(active.note);
        const tooltip = `${active.label || "AI 池"} · ${tipParts.join(" · ")}｜点击查看全池详情`;

        return h(
          React.Fragment,
          null,
          h(
            "button",
            {
              ref: btnRef,
              type: "button",
              className: `dge-quota-btn${isLow ? " is-low" : ""}`,
              "data-dge-quota-badge": "1",
              "data-dge-quota-family": String(active.poolKey || active.key || ""),
              "data-metric-kind": "quota",
              title: tooltip,
              "aria-label": tooltip,
              onClick: () => {
                const next = !open;
                setOpen(next);
                if (next) fetchQuota(true);
              },
            },
            statusOnly
              ? h("span", { style: { color: active.rateLimited ? "#f97316" : "#10b981", fontSize: "10px", lineHeight: 1 } }, "●")
              : renderDualRingSvg(h, active.fiveHour, active.weekly, 18),
            h(
              "span",
              null,
              statusOnly
                ? (active.rateLimited ? "限流" : "在线")
                : active.inCooldown
                  ? "冷却"
                  : isFreePool
                    ? "0费"
                    : `${primaryPct}%`,
            ),
          ),
          h(QuotaDetailPopover, {
            open,
            anchorRef: btnRef,
            data: active && active !== data?.active ? { ...data, active, activeFamily: active.key, untracked: false, displayModelLabel } : { ...data, untracked: false, displayModelLabel },
            loading,
            onClose: () => setOpen(false),
            onRefresh: () => fetchQuota(true),
          }),
        );
      }

      function MachineFilteredCommandView(props) {
        const node = props?.node;
        const [expanded, setExpanded] = useState(false);

        if (shouldHideMachineCommand(node)) {
          return h("span", {
            "data-dge-hidden-command": String(node?.name || ""),
            style: { display: "none" },
          });
        }

        const title = String(node?.name || "command");
        const outcome = node?.outcome || null;
        const isError = outcome?.kind === "error";
        const isRunning = outcome === null;
        const text = typeof outcome?.text === "string" ? outcome.text : "";
        const firstLine = text ? text.split(/\r?\n/).find((line) => line.trim()) || text : "";
        const summary = isRunning
          ? "执行中…"
          : (firstLine || (isError ? "执行失败" : "已完成"));
        const hasMultiline = text.includes("\n");

        return h(
          "div",
          { className: "dge-cmd-row", "data-dge-command": title },
          h(
            "div",
            {
              className: "dge-cmd-head",
              onClick: hasMultiline ? () => setExpanded((v) => !v) : undefined,
              title: hasMultiline ? (expanded ? "点击收起详情" : "点击展开详情") : undefined,
            },
            isError ? h("span", { className: "dge-cmd-badge-err" }, "失败") : null,
            h("span", { className: "dge-cmd-title" }, title),
            h("span", { className: "dge-cmd-summary" }, summary),
          ),
          hasMultiline && expanded
            ? h("pre", { className: "dge-cmd-body" }, text)
            : null,
        );
      }

      return {
        QuotaRingComposerBadge,
        WebGeminiComposerPill,
        WebGeminiModelOption,
        MachineFilteredCommandView,
      };
    }

    const MACHINE_COMMAND_KEYS = ["dsh-host", "autopin", "freefall-screen", "lan-direct", "phone-bridge", "quota"];
    const QUOTA_EPHEMERAL_VISIBLE_MS = 60 * 1000;

    function looksLikeMachineJson(text) {
      const s = String(text || "").trim();
      if (!s.startsWith("{") || !s.endsWith("}")) return false;
      return /"(?:ok|urls|lanUrls|sessionId|unpinned|error|target|frame|seq|command|rpcReady)"\s*:/.test(s);
    }

    function shouldHideMachineCommand(node, nowMs = Date.now()) {
      if (!node || typeof node !== "object") return false;
      const cmd = String(node.name || "").trim().toLowerCase();
      const args = String(node.args || "").trim().toLowerCase();
      const text = typeof node.outcome?.text === "string" ? node.outcome.text : "";

      if (cmd === "freefall-screen" || cmd === "lan-direct" || cmd === "phone-bridge") return true;

      if (cmd === "autopin") {
        if (/^(?:viewed|clear)(?:\s|$)/.test(args)) return true;
        if (looksLikeMachineJson(text)) return true;
        return false;
      }

      if (cmd === "dsh-host") {
        if (/^(?:lan-ticket|probe)(?:\s|$)/.test(args)) return true;
        if (looksLikeMachineJson(text)) return true;
        return false;
      }

      if (cmd === "quota") {
        if (/(?:^|\s)--?silent(?:\s|$)/.test(args)) return true;
        const ts = Number(node.time);
        if (Number.isFinite(ts) && ts > 0 && nowMs - ts > QUOTA_EPHEMERAL_VISIBLE_MS) {
          return true;
        }
        return false;
      }

      return false;
    }

    function resolveClientOwnerRoot(ctx) {
      if (typeof window !== "undefined") return window;
      if (typeof document !== "undefined") return document;
      if (!ctx || (typeof ctx !== "object" && typeof ctx !== "function")) return ctx;
      try {
        const cordisRoot = ctx[Symbol.for("cordis.root")];
        if (cordisRoot && (typeof cordisRoot === "object" || typeof cordisRoot === "function")) {
          return cordisRoot;
        }
      } catch {}
      try {
        const legacyRoot = ctx.root;
        if (legacyRoot && (typeof legacyRoot === "object" || typeof legacyRoot === "function")) {
          return legacyRoot;
        }
      } catch {}
      return ctx;
    }

    function apply(ctx) {
      const leaseKey = Symbol.for("dsh.go.effort.client-owner");
      const root = resolveClientOwnerRoot(ctx);
      const canTrackRoot = Boolean(root && (typeof root === "object" || typeof root === "function"));
      const owners = globalThis[leaseKey] instanceof WeakMap ? globalThis[leaseKey] : (globalThis[leaseKey] = new WeakMap());
      const state = (canTrackRoot ? owners.get(root) : null) || { active: null, candidates: [] };
      const previous = state.active;
      const lease = { stop: null, retired: false, recreate: () => apply(ctx) };
      lease.suspend = () => { try { lease.stop?.(); } catch {} };
      lease.dispose = () => {
        if (lease.retired) return;
        lease.retired = true;
        lease.suspend();
        state.candidates = state.candidates.filter((item) => item !== lease);
        if (state.active === lease) {
          state.active = null;
          const next = [...state.candidates].reverse().find((item) => !item.retired);
          if (next) { try { next.recreate(); } catch {} }
        }
        if (canTrackRoot && !state.active && state.candidates.length === 0) owners.delete(root);
      };
      if (canTrackRoot) { state.candidates.push(lease); state.active = lease; owners.set(root, state); }
      previous?.suspend?.();
      const install = () => {
        ensureStyle();
        const comps = createOutsourceComponents();
        const disposers = [];

        if (typeof window !== "undefined" && typeof window.EventSource === "function") {
          let stopped = false;
          let es = null;
          let sseConnected = false;
          let reconnectTimer = null;
          let pollTimer = null;
          let retryAttempt = 0;
          let knownBootId = null;
          let knownReloadSeq = null;
          let reloading = false;
          const setTimer =
            typeof window.setTimeout === "function"
              ? window.setTimeout.bind(window)
              : typeof setTimeout === "function"
                ? setTimeout
                : null;
          const clearTimer =
            typeof window.clearTimeout === "function"
              ? window.clearTimeout.bind(window)
              : typeof clearTimeout === "function"
                ? clearTimeout
                : null;
          const setLoop =
            typeof window.setInterval === "function"
              ? window.setInterval.bind(window)
              : typeof setInterval === "function"
                ? setInterval
                : null;
          const clearLoop =
            typeof window.clearInterval === "function"
              ? window.clearInterval.bind(window)
              : typeof clearInterval === "function"
                ? clearInterval
                : null;

          const triggerReloadOnce = () => {
            if (reloading || stopped) return;
            reloading = true;
            try {
              window.location.reload();
            } catch {}
          };

          const handleSeqObservation = (bootId, seq) => {
            if (typeof seq !== "number" || !Number.isFinite(seq)) return;
            if (knownBootId === null) {
              knownBootId = bootId || "";
              knownReloadSeq = seq;
              return;
            }
            if (bootId && knownBootId && bootId !== knownBootId) {
              knownBootId = bootId;
              knownReloadSeq = seq;
              return;
            }
            if (knownReloadSeq !== null && seq > knownReloadSeq) {
              knownReloadSeq = seq;
              triggerReloadOnce();
            }
          };

          let esCleanup = null;
          const closeCurrentEs = () => {
            if (typeof esCleanup === "function") {
              try {
                esCleanup();
              } catch {}
              esCleanup = null;
            }
            try {
              es?.close();
            } catch {}
            es = null;
          };

          const connectReloadStream = () => {
            if (stopped) return;
            closeCurrentEs();
            try {
              es = new window.EventSource("/api/dsh-go-effort/host-reload-stream", { withCredentials: true });
              const onHello = (ev) => {
                sseConnected = true;
                retryAttempt = 0;
                try {
                  const data = JSON.parse(ev?.data || "{}");
                  handleSeqObservation(data?.bootId, Number(data?.reloadSeq));
                } catch {}
              };
              const onReload = () => triggerReloadOnce();
              const onError = () => {
                sseConnected = false;
                closeCurrentEs();
                if (stopped) return;
                const delay = Math.min(30_000, 3_000 * Math.pow(2, Math.min(retryAttempt, 4)));
                retryAttempt += 1;
                if (setTimer) reconnectTimer = setTimer(connectReloadStream, delay);
              };
              es.addEventListener("hello", onHello);
              es.addEventListener("reload", onReload);
              es.addEventListener("error", onError);
              const curEs = es;
              esCleanup = () => {
                curEs.removeEventListener?.("hello", onHello);
                curEs.removeEventListener?.("reload", onReload);
                curEs.removeEventListener?.("error", onError);
              };
            } catch (err) {
              sseConnected = false;
              console.warn("[dsh-go-effort] failed to connect host-reload-stream:", err);
            }
          };

          const pollReloadPing = async () => {
            if (stopped || reloading || sseConnected) return;
            if (typeof document !== "undefined" && document.hidden) return;
            if (typeof fetch !== "function") return;
            try {
              const res = await fetch("/api/dsh-go-effort/host-ops?ping=1", {
                credentials: "same-origin",
                cache: "no-store",
              });
              if (!res.ok) return;
              const data = await res.json();
              handleSeqObservation(data?.bootId, Number(data?.reloadSeq));
            } catch {}
          };

          connectReloadStream();
          if (setLoop) pollTimer = setLoop(() => void pollReloadPing(), 12_000);

          disposers.push(() => {
            stopped = true;
            sseConnected = false;
            if (reconnectTimer && clearTimer) clearTimer(reconnectTimer);
            if (pollTimer && clearLoop) clearLoop(pollTimer);
            closeCurrentEs();
          });
        }

        let modelDirectoriesSvc = null;
        try {
          modelDirectoriesSvc = ctx?.get?.("modelDirectories") ?? ctx?.modelDirectories ?? null;
        } catch {}
        const mdListeners = new Set();
        const notifyMdListeners = () => {
          for (const fn of [...mdListeners]) {
            try { fn(); } catch {}
          }
        };
        if (typeof ctx?.inject === "function") {
          try {
            const offMdInject = ctx.inject(["modelDirectories"], (scope) => {
              const svc = scope?.get?.("modelDirectories") ?? scope?.modelDirectories ?? null;
              if (svc) {
                modelDirectoriesSvc = svc;
                notifyMdListeners();
              }
              const cleanupSvc = () => {
                if (modelDirectoriesSvc === svc) {
                  modelDirectoriesSvc = null;
                  notifyMdListeners();
                }
              };
              if (typeof scope?.effect === "function") {
                scope.effect(() => cleanupSvc);
              } else {
                return cleanupSvc;
              }
            });
            pushDisposer(disposers, offMdInject);
          } catch {}
        }
        const getModelDirectoryForSession = (sid) => {
          try {
            const md = modelDirectoriesSvc || ctx?.get?.("modelDirectories") || ctx?.modelDirectories || null;
            if (md && typeof md.directoryFor === "function" && sid) {
              return md.directoryFor(sid)?.store || null;
            }
          } catch {}
          return null;
        };
        const subscribeModelDirectoriesReady = (fn) => {
          mdListeners.add(fn);
          return () => mdListeners.delete(fn);
        };
        disposers.push(() => mdListeners.clear());

        if (comps && ctx?.slots && typeof ctx.slots.inject === "function" && typeof ctx.slots.register === "function") {
          try {
            const offQuota = ctx.slots.inject("conversation.input.right", () =>
              ctx.slots.register(
                {
                  name: "conversation.input.right",
                  id: "dge-quota-ring-badge",
                  order: 36,
                  inject: (sessionId) => ({
                    sessionId,
                    getModelDirectoryForSession,
                    subscribeModelDirectoriesReady,
                  }),
                },
                comps.QuotaRingComposerBadge,
              ),
            );
            pushDisposer(disposers, offQuota);
          } catch (err) {
            console.warn("[dsh-go-effort] failed to mount dge-quota-ring-badge slot:", err);
          }

          try {
            const offRight = ctx.slots.inject("conversation.input.right", () =>
              ctx.slots.register(
                {
                  name: "conversation.input.right",
                  id: "dge-web-gemini-pill",
                  order: 40,
                  inject: (sessionId) => ({ sessionId }),
                },
                comps.WebGeminiComposerPill,
              ),
            );
            pushDisposer(disposers, offRight);
          } catch (err) {
            console.warn("[dsh-go-effort] failed to mount conversation.input.right slot:", err);
          }

          try {
            const offModelOpt = ctx.slots.inject("conversation.input.model.options", () =>
              ctx.slots.register(
                {
                  name: "conversation.input.model.options",
                  id: "dge-web-gemini-option",
                  order: 90,
                  inject: (sessionId) => ({ sessionId }),
                },
                comps.WebGeminiModelOption,
              ),
            );
            pushDisposer(disposers, offModelOpt);
          } catch (err) {
            console.warn("[dsh-go-effort] failed to mount conversation.input.model.options slot:", err);
          }

          for (const cmdKey of MACHINE_COMMAND_KEYS) {
            try {
              const offCmdView = ctx.slots.inject("conversation.chat.commandview", () =>
                ctx.slots.register(
                  {
                    name: "conversation.chat.commandview",
                    key: cmdKey,
                  },
                  comps.MachineFilteredCommandView,
                ),
              );
              pushDisposer(disposers, offCmdView);
            } catch (err) {
              console.warn(`[dsh-go-effort] failed to mount commandview slot (${cmdKey}):`, err);
            }
          }
        }

        return () => {
          for (const off of disposers) {
            try {
              if (typeof off === "function") off();
              else off?.dispose?.();
            } catch {}
          }
          document.getElementById(STYLE_ID)?.remove();
        };
      };

      if (ctx && typeof ctx.effect === "function") {
        ctx.effect(() => {
          const cleanup = install();
          lease.stop = cleanup || (() => {});
          return lease.dispose;
        });
      } else {
        lease.stop = install() || (() => {});
      }
    }

    exports.name = name;
    exports.inject = inject;
    exports.apply = apply;
    exports.shouldHideMachineCommand = shouldHideMachineCommand;
    return module.exports;
  },
});
