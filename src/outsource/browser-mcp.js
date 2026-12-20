import {
  DEFAULT_MCP_URL,
  RESULT_BEGIN,
  RESULT_END
} from "./constants.js";
import { isValidGeminiAppUrl, resolveBrowserOsMcpUrl } from "./prompt-and-redact.js";
import { archiveWebGeminiResult } from "./materials-and-archive.js";

export function parseMcpResponseBody(rawText, contentType = "") {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;
  if (!contentType.includes("text/event-stream") && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to SSE parser
    }
  }
  const lines = trimmed.split(/\r?\n/);
  const payloads = [];
  let dataBuf = [];
  const flush = () => {
    if (dataBuf.length === 0) return;
    const joined = dataBuf.join("\n").trim();
    dataBuf = [];
    if (!joined) return;
    try {
      payloads.push(JSON.parse(joined));
    } catch {
      // ignore non-json heartbeat
    }
  };
  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataBuf.push(line.slice(5).trimStart());
    } else if (line.trim() === "") {
      flush();
    }
  }
  flush();
  if (payloads.length === 0) return null;
  for (let i = payloads.length - 1; i >= 0; i--) {
    if (payloads[i] && (payloads[i].result !== undefined || payloads[i].error !== undefined)) {
      return payloads[i];
    }
  }
  return payloads[payloads.length - 1];
}

export function extractMarkedJsonFromRunResult(toolResult) {
  const texts = [];
  if (Array.isArray(toolResult?.content)) {
    for (const item of toolResult.content) {
      if (item && typeof item.text === "string") texts.push(item.text);
    }
  } else if (typeof toolResult === "string") {
    texts.push(toolResult);
  }
  const joined = texts.join("\n");
  const start = joined.indexOf(RESULT_BEGIN);
  if (start !== -1) {
    const end = joined.indexOf(RESULT_END, start + RESULT_BEGIN.length);
    if (end !== -1) {
      const rawJson = joined.slice(start + RESULT_BEGIN.length, end);
      try {
        return { parsed: JSON.parse(rawJson), rawText: joined };
      } catch {
        // Sometimes run wraps string returns with JSON escaping (e.g. \"...\")
        try {
          const unescaped = JSON.parse(`"${rawJson.replace(/^"|"$/g, "")}"`);
          return { parsed: JSON.parse(unescaped), rawText: joined };
        } catch {}
      }
    }
  }
  if (toolResult?.structuredContent && typeof toolResult.structuredContent === "object") {
    return { parsed: toolResult.structuredContent, rawText: joined };
  }
  return { parsed: null, rawText: joined };
}

export class BrowserOsMcpClient {
  constructor({ serverUrl = DEFAULT_MCP_URL, fetchImpl = globalThis.fetch } = {}) {
    this.serverUrl = serverUrl || DEFAULT_MCP_URL;
    this.fetchImpl = fetchImpl;
    this.sessionId = "";
    this.reqId = 0;
  }

  async _postJsonRpc(payload, { signal, timeoutMs = 60_000, expectResponse = true } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`BrowserOS MCP 请求超时 (${timeoutMs}ms)`)), timeoutMs);
    timer.unref?.();
    const onOuterAbort = () => controller.abort(signal?.reason ?? new Error("aborted"));
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw signal.reason ?? new Error("aborted");
      }
      signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    try {
      const headers = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream"
      };
      if (this.sessionId) {
        headers["mcp-session-id"] = this.sessionId;
      }
      const res = await this.fetchImpl(this.serverUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      const returnedSid = res.headers?.get?.("mcp-session-id");
      if (returnedSid) this.sessionId = returnedSid;
      const contentType = String(res.headers?.get?.("content-type") || "");
      const MAX_MCP_BODY_BYTES = 16 * 1024 * 1024;
      let rawText = "";
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let bytesRead = 0;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              bytesRead += value.byteLength;
              if (bytesRead > MAX_MCP_BODY_BYTES) {
                const remain = Math.max(0, MAX_MCP_BODY_BYTES - (bytesRead - value.byteLength));
                if (remain > 0) rawText += decoder.decode(value.subarray(0, remain), { stream: false });
                await reader.cancel().catch(() => {});
                break;
              }
              rawText += decoder.decode(value, { stream: true });
            }
          }
          rawText += decoder.decode();
        } finally {
          try { reader.releaseLock(); } catch {}
        }
      } else {
        const rawTextFull = await res.text();
        rawText = rawTextFull.length > MAX_MCP_BODY_BYTES ? rawTextFull.slice(0, MAX_MCP_BODY_BYTES) : rawTextFull;
      }
      if (!res.ok) {
        const err = new Error(`BrowserOS MCP HTTP ${res.status}: ${rawText.slice(0, 240)}`);
        err.status = res.status;
        throw err;
      }
      if (!expectResponse || res.status === 202 || res.status === 204) {
        return null;
      }
      const parsed = parseMcpResponseBody(rawText, contentType);
      if (parsed?.error) {
        throw new Error(`BrowserOS MCP 错误: ${parsed.error.message || JSON.stringify(parsed.error)}`);
      }
      return parsed?.result ?? null;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onOuterAbort);
    }
  }

  async initialize({ signal } = {}) {
    this.sessionId = "";
    const result = await this._postJsonRpc(
      {
        jsonrpc: "2.0",
        id: ++this.reqId,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "dsh-web-gemini", version: "0.7.0" }
        }
      },
      { signal, timeoutMs: 10_000 }
    );
    try {
      await this._postJsonRpc(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { signal, timeoutMs: 5_000, expectResponse: false }
      );
    } catch {
      // Non-fatal if server ignores initialized notification
    }
    return result;
  }

  async callTool(name, args = {}, { signal, timeoutMs = 65_000 } = {}) {
    if (!this.sessionId) {
      await this.initialize({ signal });
    }
    const invoke = () =>
      this._postJsonRpc(
        {
          jsonrpc: "2.0",
          id: ++this.reqId,
          method: "tools/call",
          params: { name, arguments: args }
        },
        { signal, timeoutMs }
      );

    try {
      const res = await invoke();
      if (res?.isError) {
        const text = Array.isArray(res.content) ? res.content.map((c) => c?.text || "").join("\n") : JSON.stringify(res);
        throw new Error(text || `BrowserOS 工具 ${name} 执行失败`);
      }
      return res;
    } catch (err) {
      if (err?.status === 404) {
        await this.initialize({ signal });
        const retryRes = await invoke();
        if (retryRes?.isError) {
          const text = Array.isArray(retryRes.content) ? retryRes.content.map((c) => c?.text || "").join("\n") : JSON.stringify(retryRes);
          throw new Error(text || `BrowserOS 工具 ${name} 执行失败`);
        }
        return retryRes;
      }
      throw err;
    }
  }

  async runScript(code, { timeout = 55_000, maxChars = 140_000, signal } = {}) {
    const res = await this.callTool(
      "run",
      { code, timeout, maxChars },
      { signal, timeoutMs: timeout + 15_000 }
    );
    const { parsed, rawText } = extractMarkedJsonFromRunResult(res);
    if (parsed) return parsed;
    // Check if BrowserOS offloaded large output via output.id -> read_output
    const outIdMatch = rawText.match(/"id"\s*:\s*"([a-zA-Z0-9_-]{8,})"/) || rawText.match(/outputId[=:\s"]+([a-zA-Z0-9_-]{8,})/);
    if (outIdMatch) {
      const fullText = await this.readFullOutput(outIdMatch[1], { signal });
      const recovered = extractMarkedJsonFromRunResult(fullText);
      if (recovered.parsed) return recovered.parsed;
    }
    throw new Error(`无法解析网页脚本返回结果：${rawText.slice(0, 320)}`);
  }

  async readFullOutput(outputId, { signal, maxTotalChars = 2 * 1024 * 1024 } = {}) {
    let acc = "";
    let offset = 0;
    for (let i = 0; i < 12; i++) {
      const res = await this.callTool(
        "read_output",
        { outputId, part: "return", offset },
        { signal, timeoutMs: 15_000 }
      );
      const chunk = Array.isArray(res?.content) ? res.content.map((c) => c?.text || "").join("") : "";
      if (!chunk) break;
      acc += chunk;
      if (acc.length >= maxTotalChars) {
        acc = acc.slice(0, maxTotalChars);
        break;
      }
      const nextMatch = chunk.match(/nextOffset[=:\s"]+([0-9]+)/);
      if (!nextMatch) break;
      const next = Number(nextMatch[1]);
      if (!Number.isFinite(next) || next <= offset) break;
      offset = next;
    }
    return acc;
  }
}

export function doesPickerLineMatchTarget(pickerLine, targetModel = "", targetThinking = "") {
  const raw = String(pickerLine || "").trim();
  const modelKey = String(targetModel || "").trim().toLowerCase();
  if (!modelKey) return true;
  if (!raw) return false;
  const extracted = parseActualModelLabel(raw, "", "");
  const hay = `${extracted} ${raw}`.toLowerCase();
  if (modelKey === "auto") {
    return /自动|\bauto\b/i.test(hay);
  }
  const modelTokenMap = {
    carbon: /carbon/i,
    neon: /neon/i,
    helium: /helium|hydrogen/i,
    hydrogen: /helium|hydrogen/i
  };
  const modelRe = modelTokenMap[modelKey];
  if (modelRe && !modelRe.test(hay)) return false;

  const thinkKey = String(targetThinking || "").trim().toLowerCase();
  if (!thinkKey) return true;
  if (thinkKey === "high") return /(高|\bhigh\b|超级详尽)/i.test(extracted || raw);
  if (thinkKey === "medium") return /(中|\bmedium\b|深度适中)/i.test(extracted || raw);
  if (thinkKey === "low") {
    const label = extracted || raw;
    if (/(高|中|\bhigh\b|\bmedium\b)/i.test(label)) return false;
    return true;
  }
  return true;
}

/**
 * Compute a safe, stable Markdown delta that can be streamed live to the UI
 * without splitting open code fences, unfinished tables, or mid-sentence markup.
 */
export function computeSafeStreamDelta(prevEmitted, fullSnapshot) {
  const prev = String(prevEmitted || "");
  const full = String(fullSnapshot || "").replace(/\r\n/g, "\n");
  if (!full || full.length <= prev.length) {
    return { delta: "", emitted: prev };
  }

  // Scan line-by-line to find the safe cut boundary outside unclosed fences / trailing tables
  const lines = full.split("\n");
  let inFence = false;
  let fenceLen = 0;
  let fenceStartOffset = -1;
  let offset = 0;
  let lastSafeBlockEnd = 0;
  let lastLineEnd = 0;
  let inTable = false;
  let tableStartOffset = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineStart = offset;
    const lineEnd = offset + line.length + (i < lines.length - 1 ? 1 : 0);
    const trimmed = line.trim();

    const fenceMatch = trimmed.match(/^(`{3,})/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceLen = fenceMatch[1].length;
        fenceStartOffset = lineStart;
        inTable = false;
      } else if (fenceMatch[1].length >= fenceLen && trimmed === "`".repeat(fenceMatch[1].length)) {
        inFence = false;
        fenceLen = 0;
        fenceStartOffset = -1;
        lastSafeBlockEnd = lineEnd;
      }
    } else if (!inFence) {
      const isTableRow = /^\|.*\|$/.test(trimmed) || /^\|?[\s:]*-{3,}[\s:]*\|/.test(trimmed);
      if (isTableRow) {
        if (!inTable) {
          inTable = true;
          tableStartOffset = lineStart;
        }
      } else {
        if (inTable && trimmed === "") {
          inTable = false;
          tableStartOffset = -1;
          lastSafeBlockEnd = lineEnd;
        } else if (inTable) {
          inTable = false;
          tableStartOffset = -1;
        }
        if (trimmed === "" && i > 0) {
          lastSafeBlockEnd = lineEnd;
        }
      }
    }
    if (i < lines.length - 1) {
      lastLineEnd = lineEnd;
    }
    offset = lineEnd;
  }

  let cutAt = lastSafeBlockEnd;
  if (inFence && fenceStartOffset >= 0) {
    cutAt = Math.min(cutAt, fenceStartOffset);
  } else if (inTable && tableStartOffset >= 0) {
    cutAt = Math.min(cutAt, tableStartOffset);
  } else if (cutAt <= prev.length && lastLineEnd > prev.length && full.length - lastLineEnd >= 24) {
    // Allow line-level streaming inside a long paragraph once trailing lines buffer >= 24 chars
    const candidate = full.slice(0, lastLineEnd);
    const unclosedInlineTick = (candidate.match(/(?<!`)`(?!`)/g) || []).length % 2 === 1;
    const unclosedBold = (candidate.match(/\*\*/g) || []).length % 2 === 1;
    if (!unclosedInlineTick && !unclosedBold) {
      cutAt = lastLineEnd;
    }
  }

  const safePrefix = cutAt > 0 ? full.slice(0, cutAt) : "";
  if (safePrefix.length > prev.length && safePrefix.startsWith(prev)) {
    return {
      delta: safePrefix.slice(prev.length),
      emitted: safePrefix
    };
  }
  // When Gemini Web re-renders earlier DOM formatting (bold/spacing/citations) mid-stream,
  // recover seamlessly via tail-anchor matching so live streaming never stalls.
  if (prev && safePrefix.length > prev.length) {
    const trimmedPrev = prev.trimEnd();
    for (const win of [64, 36, 18]) {
      if (trimmedPrev.length < win) continue;
      const anchor = trimmedPrev.slice(-win);
      const idx = safePrefix.lastIndexOf(anchor);
      if (idx >= 0) {
        const after = safePrefix.slice(idx + anchor.length);
        if (after.length > 0) {
          return {
            delta: prev.endsWith("\n") ? after.replace(/^\n/, "") : after,
            emitted: safePrefix
          };
        }
      }
    }
  }
  return { delta: "", emitted: prev };
}

/**
 * Compute the remaining tail to append when final high-fidelity Markdown arrives
 * after partial streaming, preventing duplicate output.
 */
export function computeFinalStreamTail(emittedText, finalBody) {
  const emitted = String(emittedText || "").replace(/\r\n/g, "\n");
  const finalStr = String(finalBody || "").replace(/\r\n/g, "\n");
  if (!emitted) return finalStr;
  if (!finalStr) return "";
  if (finalStr.startsWith(emitted)) {
    return finalStr.slice(emitted.length);
  }
  // Anchor by the tail of already-emitted text (handles minor formatting upgrades from native copy)
  const trimmedEmitted = emitted.trimEnd();
  for (const win of [80, 48, 24]) {
    if (trimmedEmitted.length < win) continue;
    const anchor = trimmedEmitted.slice(-win);
    const idx = finalStr.lastIndexOf(anchor);
    if (idx >= 0) {
      const after = finalStr.slice(idx + anchor.length);
      return after.replace(/^\n?/, emitted.endsWith("\n") ? "" : "\n");
    }
  }
  // Normalized comparison fallback (ignore whitespace & markdown decoration differences)
  const norm = (s) => s.replace(/[\s*_`#>|[\]()]/g, "");
  const emittedNorm = norm(trimmedEmitted);
  const finalNorm = norm(finalStr);
  if (emittedNorm.length >= 20 && finalNorm.startsWith(emittedNorm)) {
    // Find approximate cut line by matching remaining normalized suffix length
    const remainNormLen = finalNorm.length - emittedNorm.length;
    if (remainNormLen <= 0) return "";
    let acc = 0;
    let cutIdx = finalStr.length;
    for (let i = finalStr.length - 1; i >= 0; i--) {
      if (!/[\s*_`#>|[\]()]/.test(finalStr[i])) acc += 1;
      if (acc >= remainNormLen) {
        cutIdx = i;
        break;
      }
    }
    const tail = finalStr.slice(cutIdx).trimStart();
    return tail ? (emitted.endsWith("\n") ? tail : `\n${tail}`) : "";
  }
  if (finalStr.length <= emitted.length) return "";
  return "";
}

export function buildSetupAndSendRunCode(cfg) {
  const rawContinueUrl = typeof cfg.continueUrl === "string" ? cfg.continueUrl.trim() : "";
  if (rawContinueUrl && !isValidGeminiAppUrl(rawContinueUrl)) {
    throw new Error(`非法的 Gemini 续聊链接（仅允许 https://gemini.google.com/app/<id>）：${rawContinueUrl}`);
  }
  const cfgJson = JSON.stringify({
    model: cfg.model || "neon",
    thinking: cfg.thinking || "medium",
    webSearch: Boolean(cfg.webSearch),
    keepHistory: Boolean(cfg.keepHistory) || Boolean(rawContinueUrl),
    continueUrl: rawContinueUrl,
    uploadFiles: Array.isArray(cfg.uploadFiles) ? cfg.uploadFiles : [],
    promptText: String(cfg.promptText || ""),
    resultBegin: RESULT_BEGIN,
    resultEnd: RESULT_END
  });

  const scriptBody = function (CFG) {
    return (async () => {
      const pack = (obj) => CFG.resultBegin + JSON.stringify(obj) + CFG.resultEnd;

      function findRef(snapText, predicates) {
        const lines = String(snapText || "").split("\n");
        for (const pred of predicates) {
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.includes("[ref=e")) continue;
            if (!pred(line)) continue;
            const m = line.match(/\[ref=(e\d+)\]/);
            if (m) return { ref: m[1], line };
          }
        }
        return null;
      }

      const hasAll = (...parts) => (line) => {
        const lower = line.toLowerCase();
        return parts.every((p) => lower.includes(String(p).toLowerCase()));
      };
      const isRoleWith = (role, ...parts) => (line) => {
        const lower = line.toLowerCase();
        return lower.includes("- " + role.toLowerCase()) && parts.every((p) => lower.includes(String(p).toLowerCase()));
      };
      const isExactButton = (label) => (line) => line.includes('- button "' + label + '"');

      const targetUrl = CFG.continueUrl || "https://gemini.google.com/app";
      const page = await browser.open(targetUrl);
      const info0 = await page.info();
      if (/accounts\.google\.com|signin|ServiceLogin/i.test(String(info0?.url || ""))) {
        return pack({
          ok: false,
          blocked: true,
          canFallbackNewChat: Boolean(CFG.continueUrl),
          reason: "Google 账号未登录或登录已过期，请在 BrowserOS neo 中完成登录后重试。",
          pageId: page.id,
          url: info0?.url || ""
        });
      }

      const ready = await page.waitForSelector('button[aria-label*="模式选择器"], button[aria-label*="上传和工具"], button[aria-label*="Upload"]', { timeout: 20000 });
      await page.waitForTime(250);
      const waitSnapMatch = async (pred, maxMs = 2000, stepMs = 180) => {
        const deadline = Date.now() + maxMs;
        let lastSnap = await page.snapshot({ mode: "interactive" });
        while (Date.now() < deadline) {
          const hit = pred(lastSnap);
          if (hit) return { snap: lastSnap, hit };
          await page.waitForTime(stepMs);
          lastSnap = await page.snapshot({ mode: "interactive" });
        }
        return { snap: lastSnap, hit: pred(lastSnap) };
      };
      if (CFG.continueUrl) {
        const checkInvalid = await page.evaluateInPage(() => {
          const text = document.body ? document.body.innerText || "" : "";
          const title = document.title || "";
          const notFound = /(找不到对话|找不到该对话|无法打开对话|Conversation not found|404|Page not found|无法访问此页面)/i.test(text + "\n" + title);
          return { notFound, href: location.href || "" };
        });
        const cv = checkInvalid?.value ?? checkInvalid;
        if (cv?.notFound) {
          return pack({
            ok: false,
            blocked: true,
            canFallbackNewChat: true,
            reason: "原网页对话不存在或已失效（找不到对话 / 404），请改用新对话或关闭「续聊原网页」。",
            pageId: page.id,
            url: cv?.href || info0?.url || CFG.continueUrl
          });
        }
      }
      let snap = await page.snapshot({ mode: "interactive" });
      if (!ready?.matched && !findRef(snap.text, [isRoleWith("textbox", "Gemini"), isRoleWith("textbox")])) {
        return pack({
          ok: false,
          blocked: true,
          canFallbackNewChat: Boolean(CFG.continueUrl),
          reason: "网页双子星界面未就绪（可能需要登录或遇到人机校验），已保留后台标签页供你查看。",
          pageId: page.id,
          url: snap.url || info0?.url || ""
        });
      }

      const notes = [];

      // 1. Temporary chat when keepHistory is false AND not continuing an existing chat URL
      if (!CFG.keepHistory && !CFG.continueUrl) {
        const tempBtn = findRef(snap.text, [
          isExactButton("开启临时对话"),
          isRoleWith("button", "开启临时对话"),
          isRoleWith("button", "Temporary chat")
        ]);
        if (tempBtn) {
          await page.click(tempBtn.ref);
          await page.waitForText("关闭临时对话", { timeout: 6000 });
          await page.waitForTime(180);
          snap = await page.snapshot({ mode: "interactive" });
          notes.push("临时对话已开启");
        }
      } else if (CFG.continueUrl) {
        notes.push("已进入原网页链接续聊");
      }

      // 2. Select model & thinking level with readback verification + automatic retry
      const HELIUM_MATCHERS = [
        isRoleWith("menuitemradio", "Helium"),
        isRoleWith("menuitemradio", "4 Helium"),
        isRoleWith("menuitem", "Helium"),
        isRoleWith("menuitemradio", "4 Hydrogen"),
        isRoleWith("menuitemradio", "Hydrogen"),
        isRoleWith("menuitem", "4 Hydrogen")
      ];
      const MODEL_MATCHERS = {
        carbon: [isRoleWith("menuitemradio", "4 Carbon"), isRoleWith("menuitemradio", "Carbon"), isRoleWith("menuitem", "4 Carbon")],
        neon: [isRoleWith("menuitemradio", "4 Neon"), isRoleWith("menuitemradio", "Neon"), isRoleWith("menuitem", "4 Neon")],
        helium: HELIUM_MATCHERS,
        hydrogen: HELIUM_MATCHERS,
        auto: [isRoleWith("menuitemradio", "自动"), isRoleWith("menuitemradio", "Auto")]
      };
      const THINK_MATCHERS = {
        low: [isRoleWith("menuitemradio", "快速", "高效"), isRoleWith("menuitemradio", "低"), isRoleWith("menuitemradio", "Low")],
        medium: [isRoleWith("menuitemradio", "深度适中"), isRoleWith("menuitemradio", "中"), isRoleWith("menuitemradio", "Medium")],
        high: [isRoleWith("menuitemradio", "超级详尽"), isRoleWith("menuitemradio", "高"), isRoleWith("menuitemradio", "High")]
      };
      const PICKER_MATCHERS = [
        isRoleWith("button", "打开模式选择器"),
        isRoleWith("button", "模式选择器"),
        isRoleWith("button", "mode picker"),
        isRoleWith("button", "Switch model")
      ];

      const pickerMatches = (line) => {
        const raw = String(line || "");
        if (!raw) return false;
        const m = raw.match(/当前模式为[“"]([^”"]+)[”"]/) || raw.match(/Current mode[:\s]+[“"]([^”"]+)[”"]/i);
        const cur = (m && m[1] ? m[1] : raw).toLowerCase();
        const mk = String(CFG.model || "").toLowerCase();
        if (!mk) return true;
        if (mk === "auto") return /自动|\bauto\b/i.test(cur);
        if (!cur.includes(mk)) return false;
        const tk = String(CFG.thinking || "").toLowerCase();
        if (tk === "high") return /(高|\bhigh\b)/i.test(cur);
        if (tk === "medium") return /(中|\bmedium\b)/i.test(cur);
        if (tk === "low") return !/(高|中|\bhigh\b|\bmedium\b)/i.test(cur);
        return true;
      };

      let modelVerified = true;
      if (CFG.model) {
        const initPicker = findRef(snap.text, PICKER_MATCHERS);
        if (initPicker && pickerMatches(initPicker.line)) {
          notes.push("模型与思考等级已命中目标，跳过重复切换");
        } else {
          modelVerified = false;
          for (let switchTry = 0; switchTry < 2; switchTry++) {
            let picker = findRef(snap.text, PICKER_MATCHERS);
            if (!picker) break;
            await page.click(picker.ref);
            const mWait = await waitSnapMatch((s) => findRef(s.text, MODEL_MATCHERS[CFG.model] || [isRoleWith("menuitemradio", CFG.model)]), 1800, 150);
            snap = mWait.snap;
            const targetModel = mWait.hit;
            if (targetModel) {
              await page.click(targetModel.ref);
              await page.waitForTime(260);
              snap = await page.snapshot({ mode: "interactive" });
              notes.push("已切模型:" + targetModel.line);
            } else {
              notes.push("未找到模型菜单项:" + CFG.model);
            }

            if (CFG.model !== "auto") {
              const findThinkEntry = (s) => findRef(s.text, [
                isRoleWith("menuitem", "思考等级"),
                isRoleWith("menuitem", "Thinking")
              ]);
              let thinkEntry = findThinkEntry(snap);
              if (!thinkEntry) {
                picker = findRef(snap.text, PICKER_MATCHERS);
                if (picker) {
                  await page.click(picker.ref);
                  const tWait = await waitSnapMatch(findThinkEntry, 1600, 150);
                  snap = tWait.snap;
                  thinkEntry = tWait.hit;
                }
              }
              if (thinkEntry) {
                await page.click(thinkEntry.ref);
                const optWait = await waitSnapMatch((s) => findRef(s.text, THINK_MATCHERS[CFG.thinking] || THINK_MATCHERS.medium), 1600, 150);
                snap = optWait.snap;
                const targetThink = optWait.hit;
                if (targetThink) {
                  await page.click(targetThink.ref);
                  await page.waitForTime(260);
                  notes.push("已切思考:" + targetThink.line);
                }
              }
            }
            await page.press("Escape");
            await page.waitForTime(200);
            snap = await page.snapshot({ mode: "interactive" });
            const checkPicker = findRef(snap.text, PICKER_MATCHERS);
            if (checkPicker && pickerMatches(checkPicker.line)) {
              modelVerified = true;
              break;
            }
            notes.push(`第 ${switchTry + 1} 次模型回读未命中目标，自动纠偏重试`);
          }
        }
      }

      const verifiedPicker = findRef(snap.text, PICKER_MATCHERS);
      const actualPickerLine = verifiedPicker ? verifiedPicker.line : "";
      if (CFG.model && actualPickerLine) {
        modelVerified = pickerMatches(actualPickerLine);
      }

      // 3. Toggle Google Search if requested
      if (CFG.webSearch) {
        const toolsBtn = findRef(snap.text, [
          isExactButton("上传和工具"),
          isRoleWith("button", "上传和工具"),
          isRoleWith("button", "Upload and tools"),
          isRoleWith("button", "Tools")
        ]);
        if (toolsBtn) {
          await page.click(toolsBtn.ref);
          await page.waitForTime(450);
          snap = await page.snapshot({ mode: "interactive" });
          const searchItem = findRef(snap.text, [
            isRoleWith("menuitemcheckbox", "Google"),
            hasAll("在 Google 上搜索"),
            hasAll("Google Search")
          ]);
          if (searchItem && !/\[checked\]|checked|选中/i.test(searchItem.line)) {
            await page.click(searchItem.ref);
            await page.waitForTime(350);
            notes.push("已开启联网搜索");
          }
          await page.press("Escape");
          await page.waitForTime(250);
          snap = await page.snapshot({ mode: "interactive" });
        }
      }

      // 4. Silent file upload via CDP
      const uploadedNames = [];
      if (Array.isArray(CFG.uploadFiles) && CFG.uploadFiles.length > 0) {
        const imgExts = /\.(png|jpe?g|webp|gif)$/i;
        const docFiles = CFG.uploadFiles.filter((f) => !imgExts.test(f));
        const imgFiles = CFG.uploadFiles.filter((f) => imgExts.test(f));

        const uploadBatch = async (files, selectors) => {
          if (!files.length) return;
          const doc = await page.cdp("DOM.getDocument", JSON.stringify({ depth: -1, pierce: true }));
          const rootNodeId = doc?.root?.nodeId;
          if (!rootNodeId) throw new Error("DOM.getDocument 未返回 rootNodeId");
          let targetNodeId = 0;
          for (const sel of selectors) {
            const q = await page.cdp("DOM.querySelector", JSON.stringify({ nodeId: rootNodeId, selector: sel }));
            if (q && q.nodeId) {
              targetNodeId = q.nodeId;
              break;
            }
          }
          if (!targetNodeId) {
            const tb = findRef(snap.text, [isExactButton("上传和工具"), isRoleWith("button", "上传"), isRoleWith("button", "Upload")]);
            if (tb) {
              await page.click(tb.ref);
              await page.waitForTime(350);
              await page.press("Escape");
              await page.waitForTime(200);
              const doc2 = await page.cdp("DOM.getDocument", JSON.stringify({ depth: -1, pierce: true }));
              for (const sel of selectors) {
                const q2 = await page.cdp("DOM.querySelector", JSON.stringify({ nodeId: doc2?.root?.nodeId || 0, selector: sel }));
                if (q2 && q2.nodeId) {
                  targetNodeId = q2.nodeId;
                  break;
                }
              }
            }
          }
          if (!targetNodeId) throw new Error("未找到网页版隐藏文件上传控件");
          await page.cdp("DOM.setFileInputFiles", JSON.stringify({ nodeId: targetNodeId, files }));
          const firstBase = files[0].split("/").pop();
          if (firstBase) {
            await page.waitForText(firstBase.replace(/\.[^.]+$/, "").slice(0, 16), { timeout: 12000 });
          } else {
            await page.waitForTime(1500);
          }
          for (const f of files) uploadedNames.push(f.split("/").pop() || f);
        };

        if (docFiles.length) {
          await uploadBatch(docFiles, ['input[type="file"][accept*=".md"]', 'input[type="file"][accept*="text"]', 'input[type="file"]']);
        }
        if (imgFiles.length) {
          await uploadBatch(imgFiles, ['input[type="file"][accept*="image"]', 'input[type="file"]']);
        }
        // Wait for Gemini background upload spinner to finish before clicking Send
        for (let w = 0; w < 15; w++) {
          const upRes = await page.evaluateInPage(() => {
            const busy = document.querySelector('mat-progress-spinner, [role="progressbar"], .file-upload-spinner, .uploading');
            return Boolean(busy && busy.offsetParent !== null);
          });
          if (!upRes?.value) break;
          await page.waitForTime(500);
        }
        await page.waitForTime(1200);
        snap = await page.snapshot({ mode: "interactive" });
      }

      // 5. Focus textbox, insertText safely, click Send
      const baselineRes = await page.evaluateInPage(() => document.querySelectorAll("message-content").length);
      const baselineCount = Number(baselineRes?.value ?? 0);

      const inputRef = findRef(snap.text, [
        isRoleWith("textbox", "为 Gemini 输入提示"),
        isRoleWith("textbox", "Enter a prompt"),
        isRoleWith("textbox")
      ]);
      if (!inputRef) {
        return pack({ ok: false, blocked: true, reason: "未找到 Gemini 主输入框，已保留页面供检查。", pageId: page.id, url: snap.url || "" });
      }
      await page.click(inputRef.ref);
      await page.waitForTime(120);
      await page.insertText(CFG.promptText);
      const sendWait = await waitSnapMatch((s) => findRef(s.text, [
        isExactButton("发送"),
        isExactButton("Send message"),
        isExactButton("Send"),
        isRoleWith("button", "发送"),
        isRoleWith("button", "Send")
      ]), 2200, 180);
      snap = sendWait.snap;
      const sendBtn = sendWait.hit;
      if (!sendBtn) {
        return pack({ ok: false, blocked: true, reason: "提示词已写入但未找到发送按钮，已保留页面供检查。", pageId: page.id, url: snap.url || "" });
      }
      await page.click(sendBtn.ref);
      // Wait adaptively until generation starts or Stop button appears (max 2s)
      for (let sw = 0; sw < 10; sw++) {
        await page.waitForTime(200);
        const startedRes = await page.evaluateInPage((baseCount) => {
          const stopBtn = document.querySelector('button[aria-label*="停止"], button[aria-label*="Stop"]');
          if (stopBtn && stopBtn.offsetParent !== null && !stopBtn.disabled) return true;
          return document.querySelectorAll("message-content").length > baseCount;
        }, baselineCount);
        if (startedRes?.value) break;
      }

      return pack({
        ok: true,
        pageId: page.id,
        baselineCount,
        actualPickerLine,
        modelVerified,
        uploadedNames,
        notes
      });
    })();
  };

  return `return (${scriptBody.toString()})(${cfgJson});`;
}

export function buildPollAndExtractRunCode({
  pageId,
  baselineCount = 0,
  maxWaitMs = 42_000,
  streamChunkMs = 0,
  lastReportedLen = 0,
  lastThought = "",
  lastThoughtLen = 0,
  preferNativeCopy = true
}) {
  const argJson = JSON.stringify({
    pageId: Number(pageId),
    baselineCount: Number(baselineCount),
    maxWaitMs: Number(maxWaitMs),
    streamChunkMs: Math.max(0, Number(streamChunkMs) || 0),
    lastReportedLen: Math.max(0, Number(lastReportedLen) || 0),
    lastThought: String(lastThought || ""),
    lastThoughtLen: Math.max(0, Number(lastThoughtLen) || 0),
    preferNativeCopy: Boolean(preferNativeCopy),
    resultBegin: RESULT_BEGIN,
    resultEnd: RESULT_END
  });

  const scriptBody = function (ARG) {
    return (async () => {
      const pack = (obj) => ARG.resultBegin + JSON.stringify(obj) + ARG.resultEnd;
      const page = browser.page(ARG.pageId);
      const startAt = Date.now();
      let lastText = "";
      let stableHits = 0;

      const tryNativeCopyMarkdown = async () => {
        if (!ARG.preferNativeCopy) return "";
        try {
          const res = await page.evaluateInPage(async () => {
            const modelResponses = Array.from(document.querySelectorAll("model-response"));
            const lastResp = modelResponses.length > 0 ? modelResponses[modelResponses.length - 1] : null;
            if (!lastResp) return "";
            const btns = Array.from(lastResp.querySelectorAll("button"));
            let copyBtn = null;
            for (let i = btns.length - 1; i >= 0; i--) {
              const b = btns[i];
              if (!b || b.disabled || b.offsetParent === null) continue;
              if (b.closest("pre, code-block, .code-block, .code-block-decoration, message-content")) continue;
              const label = (b.getAttribute("aria-label") || b.getAttribute("mattooltip") || b.getAttribute("data-test-id") || b.innerText || "").trim();
              if (/^(复制|复制回答|复制回复|Copy|Copy response|Copy text)$/i.test(label) || /copy-button|copy_response|复制回答|Copy response/i.test(label)) {
                copyBtn = b;
                break;
              }
            }
            if (!copyBtn) return "";

            let captured = "";
            const clip = navigator.clipboard;
            const origWriteText = clip && typeof clip.writeText === "function" ? clip.writeText : null;
            const origWrite = clip && typeof clip.write === "function" ? clip.write : null;
            let patchedWriteText = false;
            let patchedWrite = false;
            const onCopy = (ev) => {
              try {
                const dt = ev.clipboardData;
                if (dt && typeof dt.setData === "function") {
                  const origSetData = dt.setData.bind(dt);
                  dt.setData = (type, data) => {
                    if (type === "text/plain" && data) captured = String(data);
                    try { return origSetData(type, data); } catch {}
                  };
                }
              } catch {}
              ev.preventDefault();
            };
            document.addEventListener("copy", onCopy, true);
            try {
              if (clip) {
                try {
                  Object.defineProperty(clip, "writeText", {
                    configurable: true,
                    writable: true,
                    value: async (text) => {
                      if (typeof text === "string" && text.trim()) captured = text;
                    }
                  });
                  patchedWriteText = true;
                } catch {}
                try {
                  Object.defineProperty(clip, "write", {
                    configurable: true,
                    writable: true,
                    value: async (items) => {
                      try {
                        for (const item of items || []) {
                          if (item && typeof item.getType === "function" && Array.isArray(item.types) && item.types.includes("text/plain")) {
                            const blob = await item.getType("text/plain");
                            const txt = await blob.text();
                            if (txt && txt.trim()) captured = txt;
                          }
                        }
                      } catch {}
                    }
                  });
                  patchedWrite = true;
                } catch {}
              }
              if (!patchedWriteText && !patchedWrite) return "";
              copyBtn.click();
              await new Promise((r) => setTimeout(r, 220));
              return String(captured || "").trim();
            } finally {
              document.removeEventListener("copy", onCopy, true);
              if (clip && patchedWriteText) {
                try {
                  if (origWriteText) {
                    Object.defineProperty(clip, "writeText", { configurable: true, writable: true, value: origWriteText });
                  } else {
                    delete clip.writeText;
                  }
                } catch {}
              }
              if (clip && patchedWrite) {
                try {
                  if (origWrite) {
                    Object.defineProperty(clip, "write", { configurable: true, writable: true, value: origWrite });
                  } else {
                    delete clip.write;
                  }
                } catch {}
              }
            }
          });
          return String(res?.value ?? res ?? "").trim();
        } catch {
          return "";
        }
      };

      const readState = async () => {
        const res = await page.evaluateInPage((baseCount) => {
          const url = location.href || "";
          if (/accounts\.google\.com|signin/i.test(url)) {
            return { blocked: true, reason: "页面已跳转至登录页，请先登录 Google 账号。", url };
          }
          const bodyText = document.body ? document.body.innerText || "" : "";
          if (/verify you are human|unusual traffic|captcha|人机身份验证/i.test(bodyText) && !document.querySelector("message-content")) {
            return { blocked: true, reason: "检测到网页安全验证/人机校验，请在 BrowserOS neo 后台标签页手动确认。", url };
          }

          const stopBtn = document.querySelector('button[aria-label*="停止"], button[aria-label*="Stop"]');
          const isStopVisible = Boolean(stopBtn && stopBtn.offsetParent !== null && !stopBtn.disabled);

          const modelResponses = Array.from(document.querySelectorAll("model-response"));
          const lastModelResp = modelResponses.length > 0 ? modelResponses[modelResponses.length - 1] : null;
          const nodes = Array.from(document.querySelectorAll("message-content"));
          const lastNode = nodes.length > 0 ? nodes[nodes.length - 1] : null;
          const panel = lastNode ? (lastNode.querySelector(".markdown-main-panel") || lastNode) : null;

          const toCleanMarkdown = (root) => {
            if (!root) return "";
            const SKIP_SELECTOR = "button, mat-icon, .code-block-decoration, .buttons, source-footnote, sources-carousel-inline, .attachment-chip, .citation-chip, sup.citation, [aria-hidden='true']";
            const makeFence = (codeStr) => {
              let maxT = 0;
              const ms = String(codeStr || "").match(/`+/g);
              if (ms) {
                for (const m of ms) if (m.length > maxT) maxT = m.length;
              }
              return "`".repeat(Math.max(3, maxT + 1));
            };
            const walk = (node, ctx = { listDepth: 0 }) => {
              if (!node) return "";
              if (node.nodeType === 3) {
                return node.nodeValue || "";
              }
              if (node.nodeType !== 1) return "";
              if (node.matches && node.matches(".katex, .math-inline, .math-block")) {
                const ann = node.querySelector("annotation");
                const tex = ann ? (ann.textContent || "").trim() : "";
                const isBlock = node.matches(".math-block, .katex-display");
                if (tex) {
                  return isBlock ? ("\n\n$$\n" + tex + "\n$$\n\n") : ("$" + tex + "$");
                }
                return (node.textContent || "").trim();
              }
              if (node.matches && node.matches(SKIP_SELECTOR) && !node.closest("pre")) return "";
              const tag = node.tagName.toLowerCase();
              if (tag === "br") return "\n";
              if (tag === "hr") return "\n\n---\n\n";
              if (tag === "pre") {
                const codeEl = node.querySelector("code");
                const cls = (codeEl && codeEl.className) || "";
                const langMatch = cls.match(/language-([a-zA-Z0-9_+-]+)/);
                const lang = langMatch ? langMatch[1] : "";
                const codeText = ((codeEl ? codeEl.textContent : node.textContent) || "").replace(/\n$/, "");
                const fence = makeFence(codeText);
                return "\n\n" + fence + lang + "\n" + codeText + "\n" + fence + "\n\n";
              }
              if (tag === "code") {
                const t = (node.textContent || "").trim();
                if (!t) return "";
                return t.includes("`") ? ("`` " + t + " ``") : ("`" + t + "`");
              }
              if (tag === "a") {
                let innerA = "";
                for (const child of node.childNodes) innerA += walk(child, ctx);
                const label = innerA.trim();
                const href = (node.getAttribute("href") || "").trim();
                if (href && /^https?:\/\//i.test(href) && label) {
                  return "[" + label + "](" + href + ")";
                }
                return label || href;
              }
              if (tag === "table") {
                const rows = Array.from(node.querySelectorAll("tr")).map((tr) =>
                  Array.from(tr.children).map((cell) =>
                    walk(cell, ctx)
                      .replace(/\n+/g, "<br>")
                      .replace(/\|/g, "\\|")
                      .replace(/[ \t]+/g, " ")
                      .trim()
                  )
                ).filter((r) => r.length > 0);
                if (rows.length === 0) return "";
                const cols = Math.max(...rows.map((r) => r.length));
                const norm = rows.map((r) => {
                  const padded = r.slice();
                  while (padded.length < cols) padded.push("");
                  return "| " + padded.join(" | ") + " |";
                });
                const sep = "| " + Array(cols).fill(":---").join(" | ") + " |";
                return "\n\n" + [norm[0], sep, ...norm.slice(1)].join("\n") + "\n\n";
              }
              if (tag === "ul" || tag === "ol") {
                const isOl = tag === "ol";
                const startNum = isOl ? Math.max(1, parseInt(node.getAttribute("start") || "1", 10) || 1) : 1;
                const indent = "  ".repeat(ctx.listDepth || 0);
                let idx = startNum;
                const items = [];
                for (const child of node.children) {
                  if (!child || child.tagName.toLowerCase() !== "li") continue;
                  let itemInner = "";
                  for (const grand of child.childNodes) {
                    itemInner += walk(grand, { listDepth: (ctx.listDepth || 0) + 1 });
                  }
                  const t = itemInner.trim().replace(/\n{2,}/g, "\n" + indent + "  ");
                  if (t) {
                    const marker = isOl ? (idx + ". ") : "- ";
                    items.push(indent + marker + t);
                    idx += 1;
                  }
                }
                if (items.length === 0) return "";
                return (ctx.listDepth > 0 ? "\n" : "\n\n") + items.join("\n") + (ctx.listDepth > 0 ? "" : "\n\n");
              }
              let inner = "";
              for (const child of node.childNodes) inner += walk(child, ctx);
              if (/^h[1-6]$/.test(tag)) {
                const level = Math.min(6, Math.max(1, Number(tag[1]) || 2));
                const t = inner.trim();
                return t ? "\n\n" + "#".repeat(level) + " " + t + "\n\n" : "";
              }
              if (tag === "strong" || tag === "b") {
                const t = inner.trim();
                return t ? "**" + t + "**" : "";
              }
              if (tag === "em" || tag === "i") {
                const t = inner.trim();
                return t ? "*" + t + "*" : "";
              }
              if (tag === "li") {
                const t = inner.trim().replace(/\n{2,}/g, "\n  ");
                return t ? "\n- " + t : "";
              }
              if (tag === "p" || tag === "blockquote") {
                const t = inner.trim();
                if (!t) return "";
                return tag === "blockquote"
                  ? "\n\n> " + t.replace(/\n/g, "\n> ") + "\n\n"
                  : "\n\n" + t + "\n\n";
              }
              return inner;
            };
            return walk(root, { listDepth: 0 })
              .replace(/\r\n/g, "\n")
              .replace(/[ \t]+\n/g, "\n")
              .replace(/\n{3,}/g, "\n\n")
              .trim();
          };

          const text = toCleanMarkdown(panel);
          let thoughtFull = "";
          let thoughtPreview = "";
          if (lastModelResp && typeof lastModelResp.querySelector === "function") {
            const thoughtsRoot = lastModelResp.querySelector("model-thoughts, [data-test-id*='thought'], [class*='thoughts-container']");
            if (thoughtsRoot) {
              // Auto-expand collapsed thinking panel once per model-response so live thoughts stream into DSH
              const expandBtn = Array.from(thoughtsRoot.querySelectorAll("button")).find((b) => {
                if (!b || b.disabled || b.offsetParent === null) return false;
                const ariaExp = b.getAttribute("aria-expanded");
                const lbl = ((b.innerText || "") + " " + (b.getAttribute("aria-label") || "")).trim();
                if (ariaExp === "false") return true;
                return /^(?:显示思路|展开思路|查看思路|Show thinking|View thinking)$/i.test(lbl);
              });
              if (expandBtn && thoughtsRoot.dataset && thoughtsRoot.dataset.dgeThoughtExpanded !== "1") {
                try {
                  thoughtsRoot.dataset.dgeThoughtExpanded = "1";
                  expandBtn.click();
                } catch {}
              }
              const bodyEl =
                thoughtsRoot.querySelector(".thoughts-content, [class*='thought-content'], [class*='thoughts-body'], .markdown") ||
                thoughtsRoot;
              const rawThought = String(bodyEl.innerText || "")
                .replace(/\r\n/g, "\n")
                .split("\n")
                .filter((ln) => {
                  const t = ln.trim();
                  return t && !/^(?:显示思路|隐藏思路|展开思路|收起思路|思路|Show thinking|Hide thinking|Thinking)$/i.test(t);
                })
                .join("\n")
                .trim();
              if (rawThought) {
                thoughtFull = rawThought.slice(0, 24000);
                thoughtPreview = rawThought.slice(-120).replace(/\s+/g, " ").trim();
              }
            }
          }
          const hasNewTurnContainer =
            nodes.length > baseCount ||
            modelResponses.length > baseCount ||
            (baseCount === 0 && (nodes.length > 0 || modelResponses.length > 0));
          const findVisibleRetryBtn = (root) => {
            if (!root) return null;
            const btns = Array.from(root.querySelectorAll("button"));
            for (let i = btns.length - 1; i >= 0; i--) {
              const b = btns[i];
              if (!b || b.disabled || b.offsetParent === null) continue;
              if (b.closest("message-content")) continue;
              const label = (b.innerText || b.getAttribute("aria-label") || "").trim();
              if (/^(重试|Retry|Try again)$/i.test(label)) return b;
            }
            return null;
          };
          const findDetachedBannerRetryBtn = () => {
            if (lastModelResp) return null;
            const banners = Array.from(document.querySelectorAll(".banner-action-button"));
            const lastBanner = banners.length > 0 ? banners[banners.length - 1] : null;
            if (!lastBanner || lastBanner.closest("model-response")) return null;
            return findVisibleRetryBtn(lastBanner.parentElement);
          };
          const hasRetryButton = Boolean(
            hasNewTurnContainer && (findVisibleRetryBtn(lastModelResp) || findDetachedBannerRetryBtn())
          );
          let respChromeTail = "";
          if (hasNewTurnContainer && lastModelResp) {
            const fullRespText = (lastModelResp.innerText || "").trim();
            const msgRaw = lastNode ? (lastNode.innerText || "").trim() : "";
            if (msgRaw) {
              const anchor = msgRaw.slice(-80);
              const idx = fullRespText.lastIndexOf(anchor);
              respChromeTail = idx >= 0 ? fullRespText.slice(idx + anchor.length).trim() : "";
            } else {
              respChromeTail = fullRespText.slice(-300);
            }
          }
          const hasNewResponse = nodes.length > baseCount || (baseCount === 0 && text.length > 0);
          const thinkingActive = Boolean(
            document.querySelector('[aria-label*="正在思考"], [aria-label*="Thinking"], mat-progress-bar, .thinking-indicator, mat-progress-spinner')
          );
          const tailBody = bodyText.slice(-300);
          const stuckSearching = /正在搜索网络|Searching the web/i.test(tailBody);
          const errorRe = /(出现错误|出了点问题|Something went wrong|An error occurred|无法生成|请稍后重试|网络错误)/i;
          const errorBanner = Boolean(
            (respChromeTail && errorRe.test(respChromeTail)) ||
            (text.length === 0 && errorRe.test(tailBody))
          );

          return {
            blocked: false,
            url,
            isGenerating: isStopVisible,
            thinkingActive,
            thoughtFull,
            thoughtPreview,
            stuckSearching,
            errorBanner,
            hasRetryButton,
            responseCount: nodes.length,
            hasNewResponse,
            text
          };
        }, ARG.baselineCount);
        return res?.value ?? res ?? {};
      };

      let emptyIdleHits = 0;
      let streamErrorHits = 0;
      while (Date.now() - startAt < ARG.maxWaitMs) {
        const st = await readState();
        if (st.blocked) {
          return pack({ ok: false, blocked: true, reason: st.reason, pageId: ARG.pageId, url: st.url || "" });
        }
        const curText = String(st.text || "").trim();
        const isMidStreamError = Boolean(
          st.hasRetryButton || (st.errorBanner && (st.hasNewResponse || curText.length > 0))
        );
        if (isMidStreamError) {
          streamErrorHits += 1;
          emptyIdleHits = 0;
          stableHits = 0;
          if (streamErrorHits >= 2) {
            return pack({
              ok: true,
              done: false,
              streamError: true,
              hasRetryButton: Boolean(st.hasRetryButton),
              errorBanner: Boolean(st.errorBanner),
              isGenerating: Boolean(st.isGenerating),
              pageId: ARG.pageId,
              url: st.url || "",
              partialLen: curText.length,
              partialText: curText
            });
          }
        } else {
          streamErrorHits = 0;
        }
        if (!isMidStreamError && !st.isGenerating && st.hasNewResponse && curText.length > 0) {
          emptyIdleHits = 0;
          if (curText === lastText) {
            stableHits += 1;
            if (stableHits >= 2) {
              const nativeMd = await tryNativeCopyMarkdown();
              const useNative = Boolean(nativeMd && nativeMd.length >= Math.floor(curText.length * 0.7));
              return pack({
                ok: true,
                done: true,
                pageId: ARG.pageId,
                url: st.url || "",
                text: useNative ? nativeMd : curText,
                extractMethod: useNative ? "native-copy" : "dom-markdown"
              });
            }
          } else {
            lastText = curText;
            stableHits = 1;
          }
        } else if (!isMidStreamError && !st.isGenerating && curText.length === 0) {
          lastText = "";
          stableHits = 0;
          emptyIdleHits += 1;
          if (st.errorBanner || emptyIdleHits >= 16) {
            return pack({
              ok: true,
              done: false,
              stalledEmpty: true,
              stuckSearching: Boolean(st.stuckSearching),
              errorBanner: Boolean(st.errorBanner),
              pageId: ARG.pageId,
              url: st.url || "",
              partialLen: 0
            });
          }
        } else if (!isMidStreamError) {
          emptyIdleHits = 0;
          lastText = curText;
          stableHits = 0;
          const elapsed = Date.now() - startAt;
          if (
            ARG.streamChunkMs > 0 &&
            st.hasNewResponse &&
            curText.length > ARG.lastReportedLen + 20 &&
            (elapsed >= ARG.streamChunkMs || curText.length > ARG.lastReportedLen + 120)
          ) {
            return pack({
              ok: true,
              done: false,
              streaming: true,
              pageId: ARG.pageId,
              url: st.url || "",
              isGenerating: Boolean(st.isGenerating),
              thinkingActive: Boolean(st.thinkingActive),
              thoughtFull: String(st.thoughtFull || ""),
              thoughtPreview: String(st.thoughtPreview || ""),
              partialLen: curText.length,
              partialText: curText
            });
          }
          // During deep thinking before prose starts, stream incremental thought updates every ~2-6s instead of blocking 42s
          const curThoughtFull = String(st.thoughtFull || "").trim();
          const curThought = String(st.thoughtPreview || "").trim();
          const thoughtGrew = curThoughtFull.length > ARG.lastThoughtLen + 12;
          if (
            ARG.streamChunkMs > 0 &&
            curText.length === 0 &&
            st.isGenerating &&
            ((thoughtGrew && elapsed >= 1500) || (curThought && curThought !== ARG.lastThought && elapsed >= 1500) || elapsed >= 6000)
          ) {
            return pack({
              ok: true,
              done: false,
              streaming: true,
              thinkingHeartbeat: true,
              pageId: ARG.pageId,
              url: st.url || "",
              isGenerating: true,
              thinkingActive: Boolean(st.thinkingActive),
              thoughtFull: curThoughtFull,
              thoughtPreview: curThought,
              partialLen: 0,
              partialText: ""
            });
          }
        }
        await page.waitForTime(ARG.streamChunkMs > 0 ? 700 : 1200);
      }

      const finalSt = await readState();
      const finalText = String(finalSt.text || "").trim();
      const finalMidStreamError = Boolean(
        finalSt.hasRetryButton || (finalSt.errorBanner && (finalSt.hasNewResponse || finalText.length > 0))
      );
      return pack({
        ok: true,
        done: false,
        streamError: finalMidStreamError,
        hasRetryButton: Boolean(finalSt.hasRetryButton),
        errorBanner: Boolean(finalSt.errorBanner),
        stalledEmpty: Boolean(!finalMidStreamError && !finalSt.isGenerating && finalText.length === 0 && emptyIdleHits >= 10),
        stuckSearching: Boolean(finalSt.stuckSearching),
        pageId: ARG.pageId,
        url: finalSt.url || "",
        isGenerating: Boolean(finalSt.isGenerating),
        thinkingActive: Boolean(finalSt.thinkingActive),
        thoughtFull: String(finalSt.thoughtFull || ""),
        thoughtPreview: String(finalSt.thoughtPreview || ""),
        partialLen: finalText.length,
        ...(finalText ? { partialText: finalText } : {})
      });
    })();
  };

  return `return (${scriptBody.toString()})(${argJson});`;
}

export function buildClickRetryButtonRunCode(pageId, { disableWebSearch = true } = {}) {
  const disableSearchFlag = Boolean(disableWebSearch);
  return `
const pack = (obj) => "${RESULT_BEGIN}" + JSON.stringify(obj) + "${RESULT_END}";
try {
  const page = browser.page(${Number(pageId)});
  const res = await page.evaluateInPage((wantDisableSearch) => {
    let disabledSearch = false;
    if (wantDisableSearch) {
      const searchChip = document.querySelector(
        'button[aria-label*="取消选择“在 Google 上搜索”"], button[aria-label*="取消选择\\"在 Google 上搜索\\""], button[aria-label*="Deselect"][aria-label*="Search"]'
      );
      if (searchChip && searchChip.offsetParent !== null && !searchChip.disabled) {
        searchChip.click();
        disabledSearch = true;
      }
    }
    const findVisibleRetryBtn = (root) => {
      if (!root) return null;
      const btns = Array.from(root.querySelectorAll("button"));
      for (let i = btns.length - 1; i >= 0; i--) {
        const b = btns[i];
        if (!b || b.disabled || b.offsetParent === null) continue;
        if (b.closest("message-content")) continue;
        const label = (b.innerText || b.getAttribute("aria-label") || "").trim();
        if (/^(重试|Retry|Try again)$/i.test(label)) return b;
      }
      return null;
    };
    const modelResponses = Array.from(document.querySelectorAll("model-response"));
    const lastModelResp = modelResponses.length > 0 ? modelResponses[modelResponses.length - 1] : null;
    const banners = Array.from(document.querySelectorAll(".banner-action-button"));
    const lastBanner = banners.length > 0 ? banners[banners.length - 1] : null;
    const detachedBannerHost = (!lastModelResp && lastBanner && !lastBanner.closest("model-response"))
      ? lastBanner.parentElement
      : null;
    const retryBtn = findVisibleRetryBtn(lastModelResp) || findVisibleRetryBtn(detachedBannerHost);
    if (!retryBtn) {
      return { clicked: false, disabledSearch, url: location.href || "" };
    }
    retryBtn.click();
    return { clicked: true, disabledSearch, label: (retryBtn.innerText || "").trim(), url: location.href || "" };
  }, ${disableSearchFlag});
  const val = res?.value ?? res ?? {};
  if (val.clicked) {
    await page.waitForTime(2000);
  }
  return pack({ ok: true, ...val });
} catch (err) {
  return pack({ ok: false, clicked: false, error: String(err) });
}
`;
}

export function buildReloadAndCheckRunCode(pageId) {
  return `
const pack = (obj) => "${RESULT_BEGIN}" + JSON.stringify(obj) + "${RESULT_END}";
try {
  const page = browser.page(${Number(pageId)});
  await page.reload();
  await page.waitForTime(3500);
  const info = await page.info();
  const check = await page.evaluateInPage(() => {
    const modelResponses = Array.from(document.querySelectorAll("model-response"));
    const lastModelResp = modelResponses.length > 0 ? modelResponses[modelResponses.length - 1] : null;
    const nodes = Array.from(document.querySelectorAll("message-content"));
    const last = nodes[nodes.length - 1];
    const panel = last ? (last.querySelector(".markdown-main-panel") || last) : null;
    const stopBtn = document.querySelector('button[aria-label*="停止"], button[aria-label*="Stop"]');
    const panelText = panel ? (panel.innerText || "").trim() : "";
    let respChromeTail = "";
    if (lastModelResp) {
      const fullResp = (lastModelResp.innerText || "").trim();
      const rawMsg = last ? (last.innerText || "").trim() : "";
      if (rawMsg) {
        const anchor = rawMsg.slice(-80);
        const idx = fullResp.lastIndexOf(anchor);
        respChromeTail = idx >= 0 ? fullResp.slice(idx + anchor.length).trim() : "";
      } else {
        respChromeTail = fullResp.slice(-300);
      }
    }
    const btns = lastModelResp ? Array.from(lastModelResp.querySelectorAll("button")) : [];
    const hasRetryButton = btns.some((b) => {
      if (!b || b.disabled || b.offsetParent === null || b.closest("message-content")) return false;
      return /^(重试|Retry|Try again)$/i.test((b.innerText || b.getAttribute("aria-label") || "").trim());
    });
    const errorRe = /(出现错误|出了点问题|Something went wrong|An error occurred|无法生成|请稍后重试|网络错误)/i;
    const errorBanner = Boolean(respChromeTail && errorRe.test(respChromeTail));
    return {
      url: location.href || "",
      hasStop: Boolean(stopBtn && stopBtn.offsetParent !== null && !stopBtn.disabled),
      hasRetryButton,
      errorBanner,
      textLen: panelText.length,
      partialText: panelText.slice(0, 8000)
    };
  });
  return pack({ ok: true, ...(check?.value ?? {}), url: check?.value?.url || info?.url || "" });
} catch (err) {
  return pack({ ok: false, error: String(err) });
}
`;
}

export function buildClosePageRunCode(pageId) {
  return `
const pack = (obj) => "${RESULT_BEGIN}" + JSON.stringify(obj) + "${RESULT_END}";
try {
  const page = browser.page(${Number(pageId)});
  await page.close();
  return pack({ ok: true, closed: true });
} catch (err) {
  return pack({ ok: true, closed: false, error: String(err) });
}
`;
}

export function cleanExtractedGeminiBody(rawText, uploadedNames = []) {
  let out = String(rawText || "").replace(/\r\n/g, "\n").trim();
  const chipNames = new Set(
    [
      "01_项目脱敏材料包.md",
      "01_复核差异包.md",
      "01_投喂材料包.md",
      ...(Array.isArray(uploadedNames) ? uploadedNames : [])
    ]
      .map((n) => String(n || "").trim())
      .filter(Boolean)
  );
  const lines = out.split("\n").filter((line) => !chipNames.has(line.trim()));
  out = lines
    .join("\n")
    .replace(/\n[ \t]*([。；，！？])/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out;
}

export async function fetchWebGeminiPage({
  pageId,
  cwd = "",
  resultFile = "",
  title = "补抓网页双子星成品",
  uploadedNames = [],
  closeTab = false,
  mcpConfigPath,
  serverUrl,
  clientFactory,
  signal
}) {
  const numId = Number(pageId);
  if (!Number.isFinite(numId) || numId <= 0) {
    throw new Error(`无效的网页标签页编号：${pageId}`);
  }
  const mcpUrl = serverUrl || resolveBrowserOsMcpUrl(mcpConfigPath);
  const client = typeof clientFactory === "function"
    ? clientFactory({ serverUrl: mcpUrl })
    : new BrowserOsMcpClient({ serverUrl: mcpUrl });
  await client.initialize({ signal });

  const pollRes = await client.runScript(
    buildPollAndExtractRunCode({ pageId: numId, baselineCount: 0, maxWaitMs: 5_000 }),
    { timeout: 20_000, maxChars: 145_000, signal }
  );
  if (pollRes?.blocked) {
    return { ok: false, blocked: true, reason: pollRes.reason || "页面受阻", pageId: numId, url: pollRes.url || "" };
  }
  if (!pollRes?.done || !pollRes.text) {
    return {
      ok: true,
      done: false,
      pageId: numId,
      url: pollRes?.url || "",
      isGenerating: Boolean(pollRes?.isGenerating),
      streamError: Boolean(pollRes?.streamError),
      hasRetryButton: Boolean(pollRes?.hasRetryButton),
      partialLen: Number(pollRes?.partialLen || 0),
      ...(pollRes?.partialText ? { partialBody: cleanExtractedGeminiBody(pollRes.partialText, uploadedNames) } : {})
    };
  }
  const body = cleanExtractedGeminiBody(pollRes.text, uploadedNames);
  if (closeTab) {
    try {
      await client.runScript(buildClosePageRunCode(numId), { timeout: 10_000, signal });
    } catch {}
  }
  const savedPath = archiveWebGeminiResult({
    resultFile,
    cwd,
    title,
    promptText: title,
    body,
    actualModel: "Gemini 网页免费池（后台补抓）",
    actualThinking: "",
    webSearch: false,
    keepHistory: !closeTab,
    url: pollRes.url || "",
    elapsedSec: 0,
    packStats: null
  });
  return {
    ok: true,
    done: true,
    pageId: numId,
    url: pollRes.url || "",
    body,
    resultFile: savedPath
  };
}

export function parseActualModelLabel(pickerLine, fallbackModelName, fallbackThinkingLabel) {
  const s = String(pickerLine || "");
  const m = s.match(/当前模式为[“"]([^”"]+)[”"]/) || s.match(/Current mode[:\s]+[“"]([^”"]+)[”"]/i);
  if (m && m[1]) return m[1].trim();
  return fallbackThinkingLabel ? `${fallbackModelName} · ${fallbackThinkingLabel}` : fallbackModelName;
}

