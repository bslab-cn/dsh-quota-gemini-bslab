// 官方桌面端 Gemini.app 纯后台驱动（复用本机 cua-driver，零第三方依赖，纯 Node ESM）。
// 设计要点：
//   1. 所有 cua-driver 调用一律 delivery_mode: "background"，绝不抢前台焦点、不占剪贴板。
//   2. 控件按「角色 + 标题」定位（Gemini.app 实测不暴露稳定 id，标题随界面语言），
//      读树用足够大的 max_elements + timeout_ms，防止侧栏历史过长导致截断。
//   3. keepHistory=false 时必须强校验已进入「临时对话」（输入框标题含“临时对话”）才发消息。
//   4. 每次执行（含异常 / 取消）在 finally 中收起残留弹出层并 end_session 清理专属会话标签。
//   5. 所有外部依赖（execCua / sleep / platform）均可注入，便于离线单测。
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const GEMINI_DESKTOP_BUNDLE_ID = "com.google.GeminiMacOS";
export const DEFAULT_CUA_DRIVER_BIN = path.join(os.homedir(), ".local", "bin", "cua-driver");
export const DEFAULT_GEMINI_APP_PLIST = "/Applications/Gemini.app/Contents/Info.plist";
export const DEFAULT_GEMINI_VERSION_STATE_FILE = path.join(os.homedir(), ".dsh", "cache", "gemini-app-version.json");

/** 单批写入输入框的安全字符上限与 UTF-8 字节上限（真机实测 28K 字符 / ~80KB 稳定秒过，80K 字符 / ~220KB 会触发单条消息挂起）。 */
export const DESKTOP_BATCH_LIMIT_CHARS = 28_000;
export const DESKTOP_BATCH_LIMIT_BYTES = 82_000;
/**
 * 桌面端单次任务总内联字符上限（同会话分批投喂）。实测见 DESKTOP_NOTES。
 * 超过则不内联，交给 auto 模式降级网页端。
 */
export const DESKTOP_INLINE_LIMIT_CHARS = 600_000;

export const DESKTOP_NOTES = [
  "联网搜索：Gemini.app 无显式联网开关，由模型按需自动联网；本通道忽略「联网搜索」开关。",
  "附件：沙盒文件选择面板无法在纯后台完成（强拉前台会抢焦点，已禁止），故不做真实上传；",
  `纯文本/Markdown 及可本机提取正文的 Word/Excel/PPT/文字版 PDF，单批 ${DESKTOP_BATCH_LIMIT_CHARS} 字符、总计 ${DESKTOP_INLINE_LIMIT_CHARS} 字符内在同一会话分批内联投喂；`,
  "超限、扫描件 PDF 或二进制/图片类文件返回 fallbackToWeb。"
];

const OFFICE_DOC_EXTS = new Set([".docx", ".doc", ".rtf", ".xlsx", ".pptx", ".pdf"]);

const INLINE_TEXT_EXTS = new Set([
  ".md", ".markdown", ".txt", ".json", ".csv", ".tsv", ".log", ".yml", ".yaml", ".toml", ".ini",
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".sh", ".html", ".css", ".xml", ".sql",
  ".go", ".rs", ".java", ".c", ".h", ".cpp", ".swift", ".kt", ".rb", ".php"
]);

const MODEL_KEYS = {
  neon: { code: "Neon", name: "4 Neon", matchCodes: ["Neon"] },
  carbon: { code: "Carbon", name: "4 Carbon", matchCodes: ["Carbon"] },
  helium: { code: "Helium", name: "Helium", matchCodes: ["Helium", "Hydrogen"] },
  hydrogen: { code: "Helium", name: "Helium", matchCodes: ["Helium", "Hydrogen"] },
  auto: { code: "自动", name: "自动", matchCodes: ["自动"] }
};
const THINKING_KEYS = {
  low: { prefix: "低", label: "低" },
  medium: { prefix: "中", label: "中" },
  high: { prefix: "高", label: "高" }
};

const defaultSleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error("aborted"));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });

/** 默认的 cua-driver 调用器：`cua-driver call <tool> '<json>'`，返回解析后的 JSON。 */
export function createCuaExecutor({ bin = DEFAULT_CUA_DRIVER_BIN, defaultTimeoutMs = 30_000 } = {}) {
  return function execCua(tool, args = {}, { signal, timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      execFile(
        bin,
        ["call", tool, JSON.stringify(args)],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs || defaultTimeoutMs, signal },
        (err, stdout, stderr) => {
          if (err) {
            if (signal?.aborted) return reject(signal.reason ?? err);
            const detail = `${(stdout || "").toString().trim().slice(0, 300)} ${(stderr || "").toString().trim().slice(0, 200)}`.trim() || String(err.message || "").slice(0, 200);
            return reject(new Error(`cua-driver ${tool} 失败：${detail}`));
          }
          try {
            resolve(JSON.parse(stdout));
          } catch {
            resolve({ text: String(stdout) });
          }
        }
      );
    });
  };
}

const norm = (s) => String(s ?? "").replace(/[\u200b\u200c\u200d\ufeff\ufffc]/g, "");
const elLabel = (e) => norm(e?.label ?? e?.description ?? e?.title ?? "");

/** 把 get_window_state 返回值规整为 { els, obs, truncated }。 */
export function normalizeWindowState(raw) {
  const els = Array.isArray(raw?.elements) ? raw.elements : [];
  const obs = Array.isArray(raw?.observations) ? raw.observations : [];
  return { els, obs, truncated: Boolean(raw?.truncated), snapshotId: raw?.snapshot_id || "" };
}

const INPUT_LABEL_RE = /问问\s*Gemini|通过临时对话提问/;

/** 找主输入框（排除迷你对话等无控件窗口）。 */
export function findInputArea(els) {
  return els.find((e) => e.role === "AXTextArea" && INPUT_LABEL_RE.test(elLabel(e))) || null;
}

export function isTempChatInput(inputEl) {
  return /临时对话/.test(elLabel(inputEl));
}

export function findButton(els, pred) {
  return els.find((e) => e.role === "AXButton" && !e.subrole && pred(elLabel(e), e)) || null;
}

/** 当前模型按钮：标题形如「Carbon 高，选择模型」。 */
export function parseModelButtonLabel(label) {
  const m = norm(label).match(/^(.*?)\s*[，,]\s*选择模型/);
  if (!m) return null;
  const parts = m[1].trim().split(/\s+/);
  const code = parts[0] || "";
  const thinking = parts.slice(1).join(" ");
  return { code, thinking };
}

export function findModelButton(els) {
  return findButton(els, (l) => /选择模型/.test(l));
}

/** 仅在已展开的 AXPopover 弹出层内查找按钮，避免误命中侧栏历史聊天记录。 */
export function findPopoverButton(els, pred) {
  const popPositions = [];
  for (let i = 0; i < els.length; i++) {
    if (els[i]?.role === "AXPopover") popPositions.push(i);
  }
  if (popPositions.length === 0) return null;
  const popIds = new Set(popPositions.map((i) => els[i].element_index ?? i));
  const hasParentInfo = els.some((e) => e && e.parent_index !== undefined && e.parent_index !== null);
  if (hasParentInfo) {
    const byIdx = new Map();
    for (let i = 0; i < els.length; i++) byIdx.set(els[i].element_index ?? i, els[i]);
    const inAnyPopover = (el) => {
      let cur = el;
      let guard = 0;
      while (cur && guard++ < 40) {
        const pid = cur.parent_index;
        if (pid === undefined || pid === null) return false;
        if (popIds.has(pid)) return true;
        cur = byIdx.get(pid);
      }
      return false;
    };
    const found = els.find((e) => e.role === "AXButton" && !e.subrole && inAnyPopover(e) && pred(elLabel(e), e));
    if (found) return found;
  }
  const firstPop = popPositions[0];
  return els.slice(firstPop + 1).find((e) => e.role === "AXButton" && !e.subrole && pred(elLabel(e), e)) || null;
}

/** 对话区标题（用户提问）：输入框之后的 AXHeading。 */
export function listChatHeadings(els) {
  const inputIdx = els.findIndex((e) => e.role === "AXTextArea" && INPUT_LABEL_RE.test(elLabel(e)));
  return els.filter((e, i) => e.role === "AXHeading" && i > inputIdx);
}

export function isGenerating(els) {
  return Boolean(findButton(els, (l) => /停止回答|停止生成/.test(l)));
}

const DISCLAIMER_RE = /Gemini\s*是一款\s*AI\s*工具|Gemini can make mistakes|Temporary chats don/i;

// 比较用归一化：去掉 <br>、Markdown 表格分隔行与管道符、标题 #、列表序号/项目符号与 Markdown 标记，使“纯文本版/纯文本表格”与“带 Markdown 版”可互相识别
function stripForCompare(s) {
  return norm(s)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/gm, "")
    .replace(/\|/g, "\n")
    .replace(/(^|\n)[ \t]*#{1,6}[ \t]*/g, "$1")
    .replace(/(^|\n)[ \t]*(?:>\s*)*(?:\d+[.)、]|[-*•])[ \t]+/g, "$1")
    .replace(/[*_`#>\s]/g, "");
}

// 代码块顶栏语言标签（如 Plaintext / Bash / Python），当已有带围栏的完整正文时不应混入正文
const CODE_LANG_CHIP_RE = /^[A-Za-z][A-Za-z0-9_+.#-]{0,19}$/;

/** 清洗桌面端正文：去零宽字符、列表行首多余空格、多余空行。 */
export function cleanDesktopBody(text) {
  return norm(text)
    .replace(/\r\n/g, "\n")
    .replace(/^[ \t](?=\d+[.)、]\s)/gm, "")
    .replace(/^[ \t](?=[-*•]\s)/gm, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// 桌面端回复底部/顶部常见动作按钮文案（新版 Gemini.app 会把整条 Markdown 回复正文放在 AXButton.label 里，提取时必须排除这些短操作按钮）
const DESKTOP_ACTION_BTN_RE =
  /^(?:Good response|Bad response|Regenerate|Copy response|More actions|Share|Export|Listen|Show thinking|Hide thinking|显示思路|隐藏思路|展开思路|收起思路|赞|踩|重新生成|复制|复制回答|更多|更多操作|分享|收听|发起新对话|打开迷你对话|提交|停止回答|停止生成)$/i;

const REPLY_ACTION_BAR_RE = /^(?:Good response|Bad response|Regenerate|Copy response|重新生成|复制回答|复制)$/i;
const REPLY_COPY_BTN_RE = /^(?:Copy response|复制回答|复制)$/i;

/** 检测最后一条用户标题之后是否已挂载底部回复动作栏（说明回复已生成完毕）。 */
export function hasReplyActionBar(els, afterIdx = -1) {
  const start = afterIdx >= 0 ? afterIdx + 1 : 0;
  for (let i = start; i < els.length; i++) {
    const e = els[i];
    if (e.role === "AXToolbar" || e.role === "AXMenuBar" || e.role === "AXMenuBarItem") break;
    if (e.role === "AXButton" && REPLY_ACTION_BAR_RE.test(elLabel(e).trim())) return true;
  }
  return false;
}

/** 定位本轮回复底部的「Copy response / 复制回答」按钮，作为最后一道原生剪贴板兜底。 */
export function findReplyCopyButton(els, afterIdx = -1) {
  const start = afterIdx >= 0 ? afterIdx + 1 : 0;
  for (let i = start; i < els.length; i++) {
    const e = els[i];
    if (e.role === "AXToolbar" || e.role === "AXMenuBar" || e.role === "AXMenuBarItem") break;
    if (e.role === "AXButton" && e.element_token && REPLY_COPY_BTN_RE.test(elLabel(e).trim())) return e;
  }
  return null;
}

/** 汇总回复区前 15 个非空控件的匿名 role/长度摘要，用于改版早停熔断诊断。 */
export function summarizeReplyZoneRoles(els, afterIdx = -1) {
  const start = afterIdx >= 0 ? afterIdx + 1 : 0;
  const out = [];
  for (let i = start; i < els.length && out.length < 15; i++) {
    const e = els[i];
    if (e.role === "AXToolbar" || e.role === "AXMenuBar" || e.role === "AXMenuBarItem") break;
    const lblLen = String(e.label ?? "").trim().length;
    const valLen = String(e.value ?? "").trim().length;
    const shortLbl = lblLen > 0 && lblLen <= 24 ? `(${String(e.label).trim()})` : "";
    out.push(`${e.role}[lbl:${lblLen},val:${valLen}]${shortLbl}`);
  }
  return out.join(", ") || "(empty)";
}

const geminiAppVersionCache = new Map();

/** 清理 Gemini.app 版本号缓存（供单测或强制重读使用）。 */
export function clearGeminiAppVersionCache() {
  geminiAppVersionCache.clear();
}

/** 读取本机 Gemini.app 版本号（Info.plist），按文件 mtimeMs 缓存，零外部依赖。 */
export function readGeminiAppVersion({ plistPath = DEFAULT_GEMINI_APP_PLIST, execSyncFn = execFileSync } = {}) {
  const hasCustomExec = execSyncFn !== execFileSync;
  let st = null;
  try {
    st = fs.statSync(plistPath);
  } catch {
    geminiAppVersionCache.delete(plistPath);
    return "";
  }
  if (!hasCustomExec) {
    const cached = geminiAppVersionCache.get(plistPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.version;
    }
  }
  try {
    const raw = fs.readFileSync(plistPath, "utf8");
    const m = raw.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    if (m && m[1]) {
      const version = m[1].trim();
      if (!hasCustomExec) {
        geminiAppVersionCache.set(plistPath, { mtimeMs: st.mtimeMs, size: st.size, version });
      }
      return version;
    }
  } catch {
    // Fall through to plutil for binary plists
  }
  try {
    const out = String(execSyncFn("plutil", ["-extract", "CFBundleShortVersionString", "raw", "--", plistPath], { encoding: "utf8", timeout: 3_000 }) || "").trim();
    if (out && !hasCustomExec) {
      geminiAppVersionCache.set(plistPath, { mtimeMs: st.mtimeMs, size: st.size, version: out });
    }
    return out;
  } catch {
    return "";
  }
}

/** 对比当前 Gemini.app 版本与上次验证通过的版本，提前预警静默升级漂移。 */
export function checkGeminiAppVersionDrift({
  stateFile = DEFAULT_GEMINI_VERSION_STATE_FILE,
  currentVersion = readGeminiAppVersion()
} = {}) {
  const cur = String(currentVersion || "").trim();
  let verifiedVersion = "";
  try {
    if (fs.existsSync(stateFile)) {
      const data = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      verifiedVersion = String(data?.verifiedVersion || "").trim();
    }
  } catch {
    // Ignore corrupt state file
  }
  const drifted = Boolean(cur && verifiedVersion && cur !== verifiedVersion);
  return {
    currentVersion: cur,
    verifiedVersion,
    drifted,
    warning: drifted ? `⚠️ 检测到 Gemini.app 已从已验证版本 v${verifiedVersion} 升级至 v${cur}（如遇界面改版将自动启用兜底抓取与早停诊断）` : ""
  };
}

/** 记录本机已实测抓回完整回复的 Gemini.app 版本号。 */
export function recordVerifiedGeminiAppVersion(version, { stateFile = DEFAULT_GEMINI_VERSION_STATE_FILE } = {}) {
  const v = String(version || "").trim();
  if (!v) return;
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ verifiedVersion: v, verifiedAt: new Date().toISOString() }, null, 2), "utf8");
  } catch {
    // Non-fatal
  }
}

/**
 * 提取“本轮最新助手回复”：最后一条用户标题之后的静态文本 / 分组 / 文本区，
 * 以及新版 Gemini.app 的回复内容 AXButton（其 label 包含完整 Markdown 原文），
 * 以 frame.y 排序，剔除免责声明、操作按钮、思考摘要按钮与代码块语言标签芯片，
 * 并去除被更完整（含 Markdown）条目覆盖的纯文本/表格/含内嵌占位符（\uFFFC）重复片段。
 */
export function extractLatestAssistantReply(state) {
  const { els, obs } = state;
  const headings = listChatHeadings(els);
  if (headings.length === 0) return "";
  const last = headings[headings.length - 1];
  const lastIdx = els.indexOf(last);
  const baseY = Number(last.frame?.y ?? -Infinity);
  const pieces = [];
  for (let i = lastIdx + 1; i < els.length; i++) {
    const e = els[i];
    if (e.role === "AXToolbar" || e.role === "AXMenuBar" || e.role === "AXMenuBarItem") break;
    if (["AXStaticText", "AXTextArea", "AXGroup"].includes(e.role)) {
      const raw = String(e.value ?? e.label ?? "");
      const t = norm(raw);
      if (t.trim()) pieces.push({ y: Number(e.frame?.y ?? 0), text: t, raw, role: e.role, order: i });
      continue;
    }
    if (e.role === "AXButton") {
      const lbl = norm(e.label ?? "");
      const val = norm(e.value ?? "");
      const trimmedLbl = lbl.trim();
      const trimmedVal = val.trim();
      if (!trimmedLbl && !trimmedVal) continue;
      if (DESKTOP_ACTION_BTN_RE.test(trimmedLbl || trimmedVal)) continue;
      // 新版 Gemini.app 回复容器特征：同时具备 value 或包含换行/长文本 Markdown（优先取完整 Markdown 的 label）
      const isReplyCard = Boolean(trimmedVal) || trimmedLbl.includes("\n") || trimmedLbl.length >= 24;
      if (!isReplyCard) continue;
      const raw = trimmedLbl.length >= trimmedVal.length ? String(e.label ?? "") : String(e.value ?? "");
      const t = norm(raw);
      if (t.trim()) pieces.push({ y: Number(e.frame?.y ?? 0), text: t, raw, role: e.role, order: i });
    }
  }
  for (const o of obs) {
    if (!["AXStaticText", "AXTextArea", "AXGroup"].includes(o.role)) continue;
    if (Number(o.frame?.y ?? 0) < baseY) continue;
    if (Number(o.frame?.x ?? 1000) < 300) continue; // 侧栏
    const raw = String(o.value ?? o.label ?? "");
    const t = norm(raw);
    if (t.trim()) pieces.push({ y: Number(o.frame?.y ?? 0), text: t, raw, role: o.role, order: 100000 });
  }
  const kept = pieces.filter((p) => !DISCLAIMER_RE.test(p.text));
  const hasFencedBlock = kept.some((p) => p.text.includes("```"));
  const compact = kept
    .filter((p) => !(hasFencedBlock && p.role === "AXStaticText" && CODE_LANG_CHIP_RE.test(p.text.trim())))
    .map((p) => {
      const cmp = stripForCompare(p.text);
      const parts = p.raw.includes("\ufffc")
        ? p.raw.split("\ufffc").map((seg) => stripForCompare(seg)).filter(Boolean)
        : [cmp];
      return { ...p, cmp, parts };
    });
  // 被更长条目覆盖的片段丢弃（支持按 \uFFFC 拆段覆盖判断）；内容相同时保留原文更长者（带 Markdown 标记），再相同保留先出现者
  const uniq = compact.filter((p, i) =>
    !compact.some(
      (q, j) =>
        j !== i &&
        ((q.cmp.length > p.cmp.length && (q.cmp.includes(p.cmp) || (p.parts.length > 0 && p.parts.every((seg) => q.cmp.includes(seg))))) ||
          (q.cmp === p.cmp && (q.text.length > p.text.length || (q.text.length === p.text.length && j < i))))
    )
  );
  uniq.sort((a, b) => a.y - b.y || a.order - b.order);
  const primary = cleanDesktopBody(uniq.map((p) => p.text).join("\n\n"));
  if (primary) return primary;

  // 第一层抗改版兜底：若常规 role 均抓空，但底部回复动作栏已出现，则放开 role 白名单扫描回复区任意可见控件
  if (hasReplyActionBar(els, lastIdx)) {
    let bestText = "";
    for (let i = lastIdx + 1; i < els.length; i++) {
      const e = els[i];
      if (e.role === "AXToolbar" || e.role === "AXMenuBar" || e.role === "AXMenuBarItem") break;
      const cands = [norm(e.label ?? "").trim(), norm(e.value ?? "").trim(), norm(e.title ?? "").trim()].filter(Boolean);
      for (const c of cands) {
        if (DESKTOP_ACTION_BTN_RE.test(c) || DISCLAIMER_RE.test(c)) continue;
        if (c.length >= 8 && c.length > bestText.length) {
          bestText = c;
        }
      }
    }
    if (bestText) return cleanDesktopBody(bestText);
  }
  return "";
}

// ───────────── 零依赖办公文档 / 文字版 PDF 正文提取（全部本机系统自带命令，无第三方 npm 依赖） ─────────────

function decodeXmlText(s) {
  return String(s || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ""; }
    })
    .replace(/&#([0-9]+);/g, (_, num) => {
      try { return String.fromCodePoint(parseInt(num, 10)); } catch { return ""; }
    })
    .replace(/&amp;/g, "&");
}

const tidyText = (s) =>
  String(s || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

function runCmd(execFileSyncFn, cmd, args, extra = {}) {
  const fn = execFileSyncFn || execFileSync;
  const out = fn(cmd, args, {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
    ...extra
  });
  return typeof out === "string" ? out : String(out ?? "");
}

function isSafeCliPath(filePath) {
  return typeof filePath === "string" && filePath.length > 0 && !filePath.includes("\0") && !filePath.startsWith("-");
}

function isSafeZipEntry(entry) {
  return (
    typeof entry === "string" &&
    entry.length > 0 &&
    !entry.startsWith("-") &&
    !entry.startsWith("/") &&
    !entry.includes("..") &&
    !/[\0*?[\]]/.test(entry)
  );
}

function unzipList(filePath, execFileSyncFn) {
  if (!isSafeCliPath(filePath)) return [];
  return runCmd(execFileSyncFn, "/usr/bin/unzip", ["-Z1", "--", filePath])
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => isSafeZipEntry(s));
}

function unzipRead(filePath, entry, execFileSyncFn) {
  if (!isSafeCliPath(filePath) || !isSafeZipEntry(entry)) return "";
  try {
    return runCmd(execFileSyncFn, "/usr/bin/unzip", ["-p", "--", filePath, entry]);
  } catch {
    return "";
  }
}

function attrOf(attrs, name) {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`).exec(attrs || "") || new RegExp(`(?:^|\\s)${name}\\s*=\\s*'([^']*)'`).exec(attrs || "");
  return m ? decodeXmlText(m[1]) : "";
}

function extractDocxLocal(filePath, execFileSyncFn) {
  try {
    const xml = unzipRead(filePath, "word/document.xml", execFileSyncFn);
    if (xml && xml.includes("<w:")) {
      const text = xml
        .replace(/<w:tab\b[^>]*\/>/g, "\t")
        .replace(/<w:br\b[^>]*\/>/g, "\n")
        .replace(/<\/w:tc>/g, " | ")
        .replace(/<\/w:tr>/g, "\n")
        .replace(/<\/w:p>/g, "\n")
        .replace(/<[^>]+>/g, "");
      const cleaned = tidyText(decodeXmlText(text).replace(/[ \t]*\|[ \t]*\n/g, "\n"));
      if (cleaned) return cleaned;
    }
  } catch {
    /* 兜底 */
  }
  if (isSafeCliPath(filePath)) {
    try {
      return tidyText(runCmd(execFileSyncFn, "/usr/bin/textutil", ["-convert", "txt", "-stdout", "--", filePath]));
    } catch {
      return "";
    }
  }
  return "";
}

/** .docx 复用 docxFn（默认本模块实现）；.doc / .rtf 走 macOS 自带 textutil。失败返回空串。 */
export function extractWordOrRtfText(filePath, { execFileSyncFn, docxFn } = {}) {
  if (!isSafeCliPath(filePath)) return "";
  const ext = path.extname(String(filePath || "")).toLowerCase();
  try {
    if (ext === ".docx") return docxFn ? String(docxFn(filePath) || "") : extractDocxLocal(filePath, execFileSyncFn);
    if (ext === ".doc" || ext === ".rtf") {
      return tidyText(runCmd(execFileSyncFn, "/usr/bin/textutil", ["-convert", "txt", "-stdout", "--", filePath]));
    }
  } catch {
    /* 安全兜底 */
  }
  return "";
}

function colIndexOf(ref) {
  const m = /^([A-Za-z]+)/.exec(ref || "");
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** .xlsx → 「### 工作表：名」+ 每行 `a | b`。跳过全空行与全空表。失败返回空串。 */
export function extractXlsxText(filePath, { execFileSyncFn } = {}) {
  try {
    const entries = unzipList(filePath, execFileSyncFn);
    const sharedXml = entries.includes("xl/sharedStrings.xml") ? unzipRead(filePath, "xl/sharedStrings.xml", execFileSyncFn) : "";
    const shared = [];
    for (const m of sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const inner = m[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
      let s = "";
      for (const t of inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) s += t[1];
      shared.push(decodeXmlText(s));
    }
    const sheetFiles = entries
      .filter((e) => /^xl\/worksheets\/sheet[^/]*\.xml$/i.test(e))
      .sort((a, b) => (parseInt(/(\d+)/.exec(a)?.[1] || "0", 10) - parseInt(/(\d+)/.exec(b)?.[1] || "0", 10)) || a.localeCompare(b));
    // 工作表名与文件的对应：workbook.xml + rels
    const wbXml = entries.includes("xl/workbook.xml") ? unzipRead(filePath, "xl/workbook.xml", execFileSyncFn) : "";
    const relsXml = entries.includes("xl/_rels/workbook.xml.rels") ? unzipRead(filePath, "xl/_rels/workbook.xml.rels", execFileSyncFn) : "";
    const relTarget = new Map();
    for (const m of relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
      const id = attrOf(m[1], "Id");
      let target = attrOf(m[1], "Target");
      if (!id || !target) continue;
      target = target.startsWith("/") ? target.replace(/^\/+/, "") : path.posix.normalize(`xl/${target}`);
      if (isSafeZipEntry(target)) {
        relTarget.set(id, target);
      }
    }
    const sheets = [];
    for (const m of wbXml.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
      const name = attrOf(m[1], "name");
      const rid = attrOf(m[1], "r:id");
      sheets.push({ name, file: relTarget.get(rid) || "" });
    }
    const ordered = [];
    const used = new Set();
    if (sheets.length) {
      sheets.forEach((s, i) => {
        const file = s.file && entries.includes(s.file) ? s.file : (!s.file ? sheetFiles[i] : "");
        if (file && !used.has(file)) {
          used.add(file);
          ordered.push({ name: s.name || `Sheet${i + 1}`, file });
        }
      });
    }
    sheetFiles.forEach((f, i) => {
      if (!used.has(f)) ordered.push({ name: `Sheet${ordered.length + 1}`, file: f });
    });

    const parts = [];
    for (const sh of ordered) {
      const xml = unzipRead(filePath, sh.file, execFileSyncFn);
      const rows = [];
      for (const rm of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
        const cells = [];
        let seq = 0;
        for (const cm of (rm[1] || "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const attrs = cm[1];
          const body = cm[2] || "";
          const type = attrOf(attrs, "t");
          let val = "";
          if (type === "s") {
            const v = /<v>([\s\S]*?)<\/v>/.exec(body);
            val = v ? shared[parseInt(v[1], 10)] ?? "" : "";
          } else if (type === "inlineStr") {
            for (const t of body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) val += decodeXmlText(t[1]);
          } else {
            const v = /<v>([\s\S]*?)<\/v>/.exec(body);
            val = v ? decodeXmlText(v[1]) : "";
          }
          let idx = colIndexOf(attrOf(attrs, "r"));
          if (idx < 0) idx = seq;
          seq = idx + 1;
          cells[idx] = String(val).replace(/\s*\n\s*/g, " ").trim();
        }
        const filled = Array.from(cells, (c) => c || "");
        while (filled.length && !filled[filled.length - 1]) filled.pop();
        if (filled.some((c) => c)) rows.push(filled.join(" | "));
      }
      if (rows.length) parts.push(`### 工作表：${sh.name}\n${rows.join("\n")}`);
    }
    return parts.join("\n\n").trim();
  } catch {
    return "";
  }
}

/** .pptx → 「### 第 N 页」+ 段落文本（有备注附 `> 备注：`）。失败返回空串。 */
export function extractPptxText(filePath, { execFileSyncFn } = {}) {
  try {
    const entries = unzipList(filePath, execFileSyncFn);
    const numOf = (e, re) => {
      const m = re.exec(e);
      return m ? parseInt(m[1], 10) : -1;
    };
    const slides = entries
      .map((e) => ({ e, n: numOf(e, /^ppt\/slides\/slide(\d+)\.xml$/i) }))
      .filter((x) => x.n >= 0)
      .sort((a, b) => a.n - b.n);
    const notes = new Map(
      entries
        .map((e) => ({ e, n: numOf(e, /^ppt\/notesSlides\/notesSlide(\d+)\.xml$/i) }))
        .filter((x) => x.n >= 0)
        .map((x) => [x.n, x.e])
    );
    const paras = (xml) => {
      const out = [];
      const clean = String(xml || "").replace(/<a:fld\b[^>]*type="slidenum"[\s\S]*?<\/a:fld>/g, "");
      for (const pm of clean.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
        let s = "";
        for (const tm of pm[1].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) s += tm[1];
        s = decodeXmlText(s).trim();
        if (s) out.push(s);
      }
      return out;
    };
    const parts = [];
    for (const sl of slides) {
      const lines = paras(unzipRead(filePath, sl.e, execFileSyncFn));
      const noteEntry = notes.get(sl.n);
      const noteLines = noteEntry ? paras(unzipRead(filePath, noteEntry, execFileSyncFn)) : [];
      if (!lines.length && !noteLines.length) continue;
      let block = `### 第 ${sl.n} 页\n${lines.join("\n")}`.trimEnd();
      if (noteLines.length) block += `\n> 备注：${noteLines.join(" ")}`;
      parts.push(block);
    }
    return parts.join("\n\n").trim();
  } catch {
    return "";
  }
}

const PDF_JXA_SCRIPT = [
  'ObjC.import("Foundation");',
  'ObjC.import("Quartz");',
  'const p = $.NSProcessInfo.processInfo.environment.objectForKey("PDF_PATH").js;',
  "const url = $.NSURL.fileURLWithPath(p);",
  "const doc = $.PDFDocument.alloc.initWithURL(url);",
  "let out;",
  "if (!doc || doc.isLocked) { out = JSON.stringify({ ok: false, locked: Boolean(doc && doc.isLocked), pageCount: 0, pages: [] }); }",
  "else {",
  "  const n = Number(doc.pageCount);",
  "  const pages = [];",
  "  for (let i = 0; i < n; i++) {",
  "    const pg = doc.pageAtIndex(i);",
  '    pages.push(pg && pg.string ? String(pg.string.js || "") : "");',
  "  }",
  "  out = JSON.stringify({ ok: true, pageCount: n, pages });",
  "}",
  "out;"
].join("\n");

/** 文字版 PDF（macOS PDFKit，经 JXA；路径走环境变量，不拼进脚本）。扫描件返回 scanned:true，绝不返回空白成功。 */
export function extractPdfText(filePath, { execFileSyncFn, platform = process.platform } = {}) {
  if (platform !== "darwin") return { ok: false, scanned: false, reason: "当前不是 macOS，无法本机提取 PDF 正文", text: "" };
  let parsed = null;
  try {
    const raw = runCmd(execFileSyncFn, "/usr/bin/osascript", ["-l", "JavaScript", "-e", PDF_JXA_SCRIPT], {
      env: { ...process.env, PDF_PATH: String(filePath) }
    });
    const trimmed = String(raw || "").trim();
    const firstLine = trimmed.split(/\r?\n/).find((l) => l.trim().startsWith("{")) || trimmed;
    parsed = JSON.parse(firstLine);
  } catch (err) {
    return { ok: false, scanned: false, reason: `PDF 提取失败：${err?.message || err}`, text: "" };
  }
  if (!parsed) return { ok: false, scanned: false, reason: "PDF 提取无有效输出", text: "" };
  if (parsed.locked) return { ok: false, scanned: false, reason: "PDF 已加密/锁定，无法提取正文", text: "" };
  const pages = Array.isArray(parsed.pages) ? parsed.pages.map((p) => String(p || "")) : [];
  const pageCount = Number(parsed.pageCount) || 0;
  if (!parsed.ok || pageCount <= 0) return { ok: false, scanned: false, reason: "PDF 无有效页面或无法解析", text: "" };
  const nonWsChars = pages.reduce((sum, p) => sum + p.replace(/\s+/g, "").length, 0);
  if (nonWsChars < Math.min(40, pageCount * 15)) {
    return { ok: false, scanned: true, pageCount, reason: "疑似纯图片扫描件 PDF（无有效文字层）", text: "" };
  }
  const text = pages
    .map((p, i) => ({ p: tidyText(p), i }))
    .filter((x) => x.p)
    .map((x) => `--- 第 ${x.i + 1}/${pageCount} 页 ---\n${x.p}`)
    .join("\n\n");
  return { ok: true, scanned: false, pageCount, text };
}

const DOC_KIND_BY_EXT = { ".docx": "word", ".doc": "word", ".rtf": "word", ".xlsx": "excel", ".pptx": "ppt", ".pdf": "pdf" };

/** 统一分发：成功 { ok:true, kind, text, meta }；失败 { ok:false, scanned, reason }。 */
export function extractStructuredDocumentText(filePath, opts = {}) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const kind = DOC_KIND_BY_EXT[ext];
  if (!kind) return { ok: false, scanned: false, reason: `不支持本机提取的格式：${ext || "无扩展名"}` };
  try {
    if (kind === "pdf") {
      const r = extractPdfText(filePath, opts);
      if (r.ok && r.text) return { ok: true, kind, text: r.text, meta: { pageCount: r.pageCount } };
      return { ok: false, scanned: Boolean(r.scanned), reason: r.reason || "PDF 提取失败" };
    }
    const text =
      kind === "word" ? extractWordOrRtfText(filePath, opts)
      : kind === "excel" ? extractXlsxText(filePath, opts)
      : extractPptxText(filePath, opts);
    if (String(text || "").trim()) return { ok: true, kind, text: String(text).trim(), meta: { ext } };
    return { ok: false, scanned: false, reason: "正文为空或无法提取" };
  } catch (err) {
    return { ok: false, scanned: false, reason: `提取失败：${err?.message || err}` };
  }
}

/** 评估附件：能内联的纯文本/可提取正文的文档返回 blocks，否则给出 fallbackToWeb 原因。 */
export function planDesktopAttachments(
  files = [],
  {
    inlineLimit = DESKTOP_INLINE_LIMIT_CHARS,
    readFile = (f) => fs.readFileSync(f, "utf8"),
    extractDoc = (f) => extractStructuredDocumentText(f),
    redactText
  } = {}
) {
  const list = (Array.isArray(files) ? files : []).filter(Boolean);
  if (list.length === 0) return { ok: true, blocks: [], totalChars: 0 };
  const blocks = [];
  let total = 0;
  for (const f of list) {
    const ext = path.extname(f).toLowerCase();
    let text;
    let blockName = path.basename(f);
    if (INLINE_TEXT_EXTS.has(ext)) {
      try {
        text = readFile(f);
      } catch (err) {
        return { ok: false, fallbackToWeb: true, reason: `读取附件「${path.basename(f)}」失败：${err?.message || err}` };
      }
    } else if (OFFICE_DOC_EXTS.has(ext)) {
      let r = null;
      try {
        r = extractDoc(f);
      } catch {
        r = null;
      }
      if (!r?.ok || !String(r.text || "").trim()) {
        return {
          ok: false,
          fallbackToWeb: true,
          reason: `附件「${path.basename(f)}」是${r?.scanned ? "扫描件/无文字层 PDF" : "二进制/图片/PDF/Office 文件且无法提取正文"}，桌面端无法在纯后台安全上传（不会强拉前台），需走网页版上传`
        };
      }
      text = typeof redactText === "function" ? String(redactText(String(r.text)) ?? r.text) : String(r.text);
      blockName = `${path.basename(f)}（提取正文）`;
    } else {
      return {
        ok: false,
        fallbackToWeb: true,
        reason: `附件「${path.basename(f)}」是二进制/图片/PDF/Office 类文件，桌面端无法在纯后台安全上传（不会强拉前台），需走网页版上传`
      };
    }
    total += text.length;
    if (total > inlineLimit) {
      return {
        ok: false,
        fallbackToWeb: true,
        reason: `随附材料约 ${Math.round(total / 1000)}K 字符，超过桌面端输入框可靠内联上限（${Math.round(inlineLimit / 1000)}K 字符），需走网页版上传`
      };
    }
    blocks.push({ name: blockName, text });
  }
  return { ok: true, blocks, totalChars: total };
}

function splitLongText(text, size, maxBytes = Infinity) {
  const out = [];
  let cur = "";
  let curBytes = 0;
  const push = () => {
    if (cur) out.push(cur);
    cur = "";
    curBytes = 0;
  };
  for (const line of String(text ?? "").split("\n")) {
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (line.length > size || lineBytes > maxBytes) {
      push();
      let chunk = "";
      let chunkBytes = 0;
      for (const ch of line) {
        const b = Buffer.byteLength(ch, "utf8");
        if (chunk && (chunk.length + ch.length > size || chunkBytes + b > maxBytes)) {
          out.push(chunk);
          chunk = "";
          chunkBytes = 0;
        }
        chunk += ch;
        chunkBytes += b;
      }
      if (chunk) out.push(chunk);
      continue;
    }
    if (cur && (cur.length + 1 + line.length > size || curBytes + 1 + lineBytes > maxBytes)) push();
    cur = cur ? `${cur}\n${line}` : line;
    curBytes = cur === line ? lineBytes : curBytes + 1 + lineBytes;
  }
  push();
  return out;
}

/** 按单批上限切分提示词与材料；无需切分时返回与旧版完全相同的单元素数组。 */
export function buildDesktopPromptBatches(
  promptText,
  blocks = [],
  { batchLimit = DESKTOP_BATCH_LIMIT_CHARS, batchByteLimit = DESKTOP_BATCH_LIMIT_BYTES } = {}
) {
  const full = buildInlinePrompt(promptText, blocks);
  const effBytes = batchLimit < DESKTOP_BATCH_LIMIT_CHARS ? batchLimit * 4 : batchByteLimit;
  if (!blocks.length || (full.length <= batchLimit && Buffer.byteLength(full, "utf8") <= effBytes)) return [full];
  const maxChunk = Math.max(200, batchLimit - 300);
  const maxChunkBytes = Math.max(600, effBytes - 900);
  const material = blocks
    .map((b) => `=== 随附材料：${b.name} ===\n${b.text}\n=== 材料结束：${b.name} ===`)
    .join("\n\n");
  const chunks = splitLongText(material, maxChunk, maxChunkBytes);
  let question = String(promptText ?? "").trim();
  const qMax = Math.max(200, batchLimit - 600);
  const qMaxBytes = Math.max(600, effBytes - 1800);
  if (question.length > qMax || Buffer.byteLength(question, "utf8") > qMaxBytes) {
    const pieces = splitLongText(question, qMax, qMaxBytes);
    question = pieces.pop();
    pieces.forEach((p, k) => chunks.push(`【正式问题前段 ${k + 1}/${pieces.length + 1}】\n${p}`));
  }
  const lastBatch = (n, lastChunk) =>
    `【随附材料分批投喂完毕（第 ${n}/${n} 批），请结合前序批次收到的全部材料${lastChunk ? "与下方最后一批材料" : ""}，正式完整回答最后的问题】\n\n${lastChunk ? lastChunk + "\n\n---\n" : ""}【正式问题】\n${question}`;
  const candidateLast = lastBatch(chunks.length, chunks[chunks.length - 1]);
  const fits = candidateLast.length <= batchLimit && Buffer.byteLength(candidateLast, "utf8") <= effBytes;
  const n = fits ? chunks.length : chunks.length + 1;
  const feed = fits ? chunks.slice(0, -1) : chunks;
  const lastChunk = fits ? chunks[chunks.length - 1] : "";
  const batches = feed.map(
    (c, k) => `【随附材料分批投喂（第 ${k + 1}/${n} 批）——请仅简短回复“已收妥 ${k + 1}/${n}”，暂勿展开分析，待收到第 ${n}/${n} 批最终问题后再完整作答】\n\n${c}`
  );
  batches.push(lastBatch(n, lastChunk));
  return batches;
}

export function buildInlinePrompt(promptText, blocks = []) {
  if (!blocks.length) return String(promptText ?? "");
  const parts = [String(promptText ?? "").trim(), "", "（以下为随附的本地脱敏材料全文，已直接内联在本消息末尾，请基于它们作答；不是上传文件。）"];
  for (const b of blocks) {
    parts.push("", `=== 随附材料：${b.name} ===`, b.text, `=== 材料结束：${b.name} ===`);
  }
  return parts.join("\n");
}

/** 检测桌面端是否可用。返回 { available, reason, pid, windowId, title, version, versionDrifted, versionWarning }。 */
export async function checkGeminiDesktopAvailable({
  execCua = createCuaExecutor(),
  platform = process.platform,
  session = "",
  versionStateFile = DEFAULT_GEMINI_VERSION_STATE_FILE,
  signal
} = {}) {
  if (platform !== "darwin") return { available: false, reason: "当前不是 macOS，无法使用官方桌面端 Gemini.app" };
  try {
    const res = await locateMainWindow({ execCua, session, signal });
    if (res?.available) {
      const drift = checkGeminiAppVersionDrift({ stateFile: versionStateFile });
      return {
        ...res,
        version: drift.currentVersion,
        verifiedVersion: drift.verifiedVersion,
        versionDrifted: drift.drifted,
        versionWarning: drift.warning
      };
    }
    return res;
  } catch (err) {
    return { available: false, reason: `cua-driver 不可达或调用失败：${err?.message || err}` };
  }
}

async function locateMainWindow({ execCua, session, signal }) {
  const lw = await execCua("list_windows", { app: GEMINI_DESKTOP_BUNDLE_ID }, { signal, timeoutMs: 15_000 });
  const wins = (Array.isArray(lw?.windows) ? lw.windows : []).filter((w) => (w.layer ?? 0) === 0);
  if (wins.length === 0) return { available: false, reason: "未发现 Gemini.app 窗口（应用未运行或主窗口已关闭）" };
  wins.sort((a, b) => Number(b.bounds?.width || 0) * Number(b.bounds?.height || 0) - Number(a.bounds?.width || 0) * Number(a.bounds?.height || 0));
  for (const w of wins) {
    let st;
    try {
      st = await execCua(
        "get_window_state",
        {
          pid: w.pid,
          window_id: w.window_id,
          tree_format: "elements",
          query: "AXTextArea",
          max_elements: 400,
          timeout_ms: 5000,
          include_screenshot: false,
          ...(session ? { session } : {})
        },
        { signal, timeoutMs: 20_000 }
      );
    } catch {
      continue;
    }
    const ns = normalizeWindowState(st);
    const win = ns.els.find((e) => e.role === "AXWindow");
    if (findInputArea(ns.els)) {
      return { available: true, pid: w.pid, windowId: w.window_id, title: elLabel(win) || w.title || "" };
    }
  }
  return { available: false, reason: "找到 Gemini.app 窗口但没有可输入的主对话区（可能仅剩迷你对话窗，或需要先登录）" };
}

function makeSessionLabel() {
  return `dsh-gd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 桌面端执行器（异步生成器）。
 * yields: { kind:"progress", text } ... 最后一个 { kind:"result", ok, body, actualLabel, ... }
 * 结果字段：
 *   ok=true  → body / actualLabel / thinkingLabel / tempVerified / elapsedSec
 *   ok=false → fallbackToWeb(true=可降级网页端) / reason / partialBody
 */
export async function* runGeminiDesktop({
  promptText,
  model = "neon",
  thinking = "medium",
  keepHistory = false,
  uploadFiles = [],
  signal,
  execCua = createCuaExecutor(),
  sleep = defaultSleep,
  platform = process.platform,
  inlineLimit = DESKTOP_INLINE_LIMIT_CHARS,
  batchLimit = DESKTOP_BATCH_LIMIT_CHARS,
  readFile,
  extractDoc,
  redactText,
  pollIntervalMs = 2_500,
  maxWaitMs = 15 * 60_000,
  progressEveryMs = 30_000,
  now = () => Date.now()
} = {}) {
  const startedAt = now();
  const session = makeSessionLabel();
  let cleaning = false; // 清理阶段不再受取消信号影响，确保收起弹出层与 end_session
  const cua = (tool, args = {}, opts = {}) =>
    execCua(tool, { ...args, session }, { signal: cleaning ? undefined : signal, ...opts });
  let win = null;
  let generationStarted = false;
  let finished = false;

  const fail = (reason, extra = {}) => ({ kind: "result", ok: false, reason, fallbackToWeb: true, ...extra });

  const readState = async () => {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const raw = await cua(
          "get_window_state",
          {
            pid: win.pid,
            window_id: win.windowId,
            tree_format: "elements",
            max_elements: 4000,
            timeout_ms: 8000,
            include_screenshot: false
          },
          { timeoutMs: 40_000 }
        );
        if (raw?.status === "refused" || raw?.refusal) {
          throw new Error(`读取 Gemini.app 窗口被拒：${raw?.refusal?.message || raw?.refusal?.code || "未知原因"}`);
        }
        return normalizeWindowState(raw);
      } catch (err) {
        if (signal?.aborted && !cleaning) throw err;
        lastErr = err;
        if (attempt === 2) break;
        await sleep(800, cleaning ? undefined : signal);
      }
    }
    throw lastErr || new Error("读取 Gemini.app 窗口状态失败");
  };
  // 点击：界面动画或多屏切换期间令牌可能被拒（element_outside_target_window / AXPress -25205 等），重读最新快照按「角色+标题（含模糊回退）」重新定位后重试
  const press = async (st, el) => {
    if (!el?.element_token) throw new Error("控件缺少 element_token");
    let target = el;
    let lastErr = null;
    const origNormLabel = elLabel(el).replace(/\s+/g, "").toLowerCase();
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await cua("click", { element_token: target.element_token, delivery_mode: "background" }, { timeoutMs: 20_000 });
        if (res?.effect === "refused" || res?.status === "refused") throw new Error(`点击被拒：${res?.code || res?.refusal?.code || "未知"}`);
        return res;
      } catch (err) {
        if (signal?.aborted && !cleaning) throw err;
        lastErr = err;
        const errMsg = err instanceof Error ? err.message : String(err);
        const isAxCannotComplete = /-25205|kAXErrorCannotComplete/i.test(errMsg);
        await sleep(isAxCannotComplete ? 1100 : 900);
        const fresh = await readState();
        const again =
          fresh.els.find((e) => e.role === el.role && elLabel(e) === elLabel(el) && e.element_token) ||
          (origNormLabel
            ? fresh.els.find(
                (e) =>
                  e.role === el.role &&
                  e.element_token &&
                  elLabel(e).replace(/\s+/g, "").toLowerCase() === origNormLabel
              )
            : null);
        if (!again) break;
        target = again;
      }
    }
    const finalMsg = lastErr instanceof Error ? lastErr.message : String(lastErr || "点击失败");
    if (/-25205|kAXErrorCannotComplete/i.test(finalMsg)) {
      throw new Error(`${finalMsg}（多屏/副屏挂起或窗口最小化时 macOS 后台 AXPress 可能被系统拒绝，将自动回退网页版）`);
    }
    throw lastErr || new Error("点击失败");
  };
  // 写入输入框：长会话多批投喂或视图滚屏重排期间，输入框令牌可能瞬时漂移被拒（element_outside_target_window 等），重读最新快照重新定位输入框后重试
  const setInputValue = async (el, text) => {
    let target = el;
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        if (!target?.element_token) {
          const fresh0 = await readState();
          target = findInputArea(fresh0.els);
          if (!target?.element_token) throw new Error("发送前找不到输入框");
        }
        const res = await cua("set_value", { element_token: target.element_token, value: text }, { timeoutMs: 60_000 });
        if (res?.effect === "refused" || res?.status === "refused" || res?.refusal) {
          const codeOrMsg = res?.refusal?.message || res?.refusal?.code || res?.code || "未知原因";
          throw new Error(`写入输入框被拒：${codeOrMsg}`);
        }
        return res;
      } catch (err) {
        if (signal?.aborted && !cleaning) throw err;
        lastErr = err;
        if (attempt === 3) break;
        const errMsg = err instanceof Error ? err.message : String(err);
        const isAxCannotComplete = /-25205|kAXErrorCannotComplete/i.test(errMsg);
        await sleep(isAxCannotComplete ? 1100 : 900, signal);
        const fresh = await readState();
        target = findInputArea(fresh.els);
      }
    }
    throw lastErr || new Error("写入输入框失败");
  };
  const settle = (ms = 900) => sleep(ms, signal);

  // 关闭残留弹出层（模型选择器等）：先后台 Esc；实测 Esc 对该弹层无效，再后台点一次模型按钮（再点即收起）。不抢焦点
  const closePopovers = async () => {
    try {
      for (let i = 0; i < 3; i++) {
        const st = await readState();
        if (!st.els.some((e) => e.role === "AXPopover")) return;
        if (i === 0) {
          await cua("press_key", { pid: win.pid, key: "escape", delivery_mode: "background" }, { timeoutMs: 10_000 });
        } else {
          const mb = findModelButton(st.els);
          if (mb) await press(st, mb);
        }
        await sleep(500);
      }
    } catch {
      /* 清理尽力而为 */
    }
  };

  try {
    if (platform !== "darwin") {
      yield fail("当前不是 macOS，无法使用官方桌面端 Gemini.app");
      return;
    }

    // 0. 附件评估（先于任何界面操作，失败直接建议降级）
    const plan = planDesktopAttachments(uploadFiles, {
      inlineLimit,
      ...(readFile ? { readFile } : {}),
      ...(extractDoc ? { extractDoc } : {}),
      ...(redactText ? { redactText } : {})
    });
    if (!plan.ok) {
      yield fail(plan.reason);
      return;
    }
    const batches = buildDesktopPromptBatches(promptText, plan.blocks, { batchLimit });
    if (plan.blocks.length) {
      const sizeText = plan.totalChars >= 1000 ? `约 ${(plan.totalChars / 1000).toFixed(1).replace(/\.0$/, "")}K 字符` : `${plan.totalChars} 字符`;
      yield {
        kind: "progress",
        text: batches.length > 1
          ? `📎 桌面端无法纯后台上传文件，已将 ${plan.blocks.length} 份材料（共 ${sizeText}）切分为 ${batches.length} 批在同会话内联分批投喂。\n`
          : `📎 桌面端无法纯后台上传文件，已将 ${plan.blocks.length} 份纯文本材料（${sizeText}）清晰标注后内联到消息中。\n`
      };
    }

    // 1. 定位主窗口
    const loc = await locateMainWindow({ execCua: (t, a, o) => cua(t, a, o), session: "", signal });
    if (!loc.available) {
      yield fail(loc.reason);
      return;
    }
    win = loc;

    // 2. 新对话
    let st = await readState();
    const newBtn = findButton(st.els, (l) => l === "发起新对话");
    if (!newBtn) {
      yield fail("未找到「发起新对话」按钮，Gemini.app 界面可能已改版");
      return;
    }
    await press(st, newBtn);
    await settle(1200);
    st = await readState();
    let input = findInputArea(st.els);
    if (!input) {
      yield fail("点击「发起新对话」后找不到输入框");
      return;
    }

    // 3. 临时对话强校验
    if (!keepHistory) {
      if (!isTempChatInput(input)) {
        const tempBtn = findButton(st.els, (l) => l === "临时对话");
        if (!tempBtn) {
          yield fail("未找到「临时对话」按钮，为避免污染历史侧栏已拒绝发送");
          return;
        }
        await press(st, tempBtn);
        await settle(1200);
        st = await readState();
        input = findInputArea(st.els);
      }
      if (!input || !isTempChatInput(input)) {
        yield fail("无法确认已进入「临时对话」（输入框未显示“通过临时对话提问”），为避免污染历史侧栏已拒绝发送");
        return;
      }
      yield { kind: "progress", text: "🕶️ 已确认进入桌面端「临时对话」（输入框显示“通过临时对话提问”）。\n" };
    } else if (isTempChatInput(input)) {
      yield fail("需要保留历史，但新对话仍处于临时对话状态，无法安全切换");
      return;
    }

    // 4. 模型 + 思考等级
    const mk = MODEL_KEYS[String(model).toLowerCase()] || MODEL_KEYS.neon;
    const tk = THINKING_KEYS[String(thinking).toLowerCase()] || THINKING_KEYS.medium;
    const wantThinking = mk.code !== "自动";
    const readModelLabel = (s) => parseModelButtonLabel(elLabel(findModelButton(s.els)));
    let cur = readModelLabel(st);
    const matchCodes = Array.isArray(mk.matchCodes) && mk.matchCodes.length ? mk.matchCodes : [mk.code];
    const matchesModelCode = (text) => matchCodes.some((code) => String(text || "").includes(code));
    // 实测：思考等级为「低」时 Gemini.app 的模型按钮标题不带等级后缀（形如“Neon，选择模型”）
    const thinkingMatches = (c) => (tk.label === "低" ? c.thinking === "" || c.thinking.includes("低") : c.thinking.includes(tk.label));
    const modelOk = (c) => c && matchesModelCode(c.code) && (!wantThinking || thinkingMatches(c));
    if (!modelOk(cur)) {
      // 打开选择器
      const openPicker = async () => {
        const s = await readState();
        await press(s, findModelButton(s.els));
        await settle(1000);
        return readState();
      };
      let ps = await openPicker();
      if (!ps.els.some((e) => e.role === "AXPopover")) {
        yield fail("模型选择菜单未弹出（Gemini.app 窗口当前可能处于隐藏或最小化状态，macOS 隐藏窗口无法渲染弹出菜单；请取消隐藏/最小化，让窗口留在后台即可）");
        return;
      }
      const popPick = (s, pred) => findPopoverButton(s.els, pred);
      const keyBtn = popPick(ps, (l) => matchesModelCode(l));
      if (!keyBtn) {
        await closePopovers();
        yield fail(`模型菜单里找不到「${mk.name}」，Gemini.app 可能已改版`);
        return;
      }
      if (!keyBtn.selected) {
        await press(ps, keyBtn);
        await settle(1000);
        ps = await readState();
        if (!ps.els.some((e) => e.role === "AXPopover")) ps = await openPicker();
      }
      if (wantThinking) {
        const thinkBtn = popPick(ps, (l) => l === "思考等级");
        if (!thinkBtn) {
          await closePopovers();
          yield fail("模型菜单里找不到「思考等级」，无法确保思考强度");
          return;
        }
        const nowVal = norm(thinkBtn.value ?? "");
        const alreadyThere = tk.label === "低" ? nowVal === "" || nowVal.includes("低") : nowVal.includes(tk.label);
        if (!alreadyThere) {
          await press(ps, thinkBtn);
          await settle(1000);
          ps = await readState();
          const optBtn = popPick(ps, (l) => l.startsWith(tk.prefix + "、"));
          if (!optBtn) {
            await closePopovers();
            yield fail(`思考等级里找不到「${tk.label}」选项`);
            return;
          }
          await press(ps, optBtn);
          await settle(1000);
        }
      }
      await closePopovers();
      st = await readState();
      cur = readModelLabel(st);
      if (!modelOk(cur)) {
        yield fail(`模型切换后回读不符（期望 ${mk.name}${wantThinking ? " " + tk.label : ""}，实际：${cur ? cur.code + " " + cur.thinking : "未知"}）`);
        return;
      }
    }
    const shownThinking = cur?.thinking || (wantThinking ? tk.label : "");
    const actualLabel = cur ? `${cur.code.startsWith("4") ? cur.code : "4 " + cur.code}${shownThinking ? " " + shownThinking : ""}` : mk.name;
    yield { kind: "progress", text: `🎛️ 桌面端模型已实测切换：${actualLabel}。\n` };

    const versionDrift = checkGeminiAppVersionDrift();
    if (versionDrift.drifted && versionDrift.warning) {
      yield { kind: "progress", text: `${versionDrift.warning}\n` };
    }
    const deadline = startedAt + maxWaitMs;
    // 前序批次已提交后不得再回退网页版（会重复提问）
    const failAt = (reason) =>
      generationStarted
        ? { kind: "result", ok: false, fallbackToWeb: false, reason: `${reason}（前序批次已提交，未自动回退以免重复提问）` }
        : fail(reason);

    for (let bIdx = 0; bIdx < batches.length; bIdx++) {
      const isLastBatch = bIdx === batches.length - 1;
      const batchText = batches[bIdx];
      const batchMarker = batches.length > 1 ? `（第 ${bIdx + 1}/${batches.length} 批）` : "";

      // 5. 写入输入框并回读校验（每批发送前重读最新界面）
      st = await readState();
      const baselineHeadings = listChatHeadings(st.els).length;
      input = findInputArea(st.els);
      if (!input) {
        await settle(900);
        st = await readState();
        input = findInputArea(st.els);
      }
      if (!input) {
        yield failAt("发送前找不到输入框");
        return;
      }
      await setInputValue(input, batchText);
      await settle(900);
      st = await readState();
      input = findInputArea(st.els);
      const normCmp = (s) => norm(s).replace(/[\ufe0e\ufe0f]/g, "").replace(/\r\n/g, "\n").trim();
      const written = normCmp(input?.value ?? "");
      const expectNorm = normCmp(batchText);
      if (
        !written ||
        written.length < expectNorm.length * 0.98 ||
        written.slice(0, 200) !== expectNorm.slice(0, 200) ||
        written.slice(-80) !== expectNorm.slice(-80)
      ) {
        yield failAt(`输入框回读与写入内容不一致（第 ${bIdx + 1}/${batches.length} 批，写入 ${expectNorm.length} 字，回读 ${written.length} 字），已放弃发送`);
        return;
      }
      const sendBtn = findButton(st.els, (l) => l === "提交");
      if (!sendBtn) {
        yield failAt("输入后找不到「提交」按钮（可能输入未生效）");
        return;
      }
      await press(st, sendBtn);
      generationStarted = true;
      yield {
        kind: "progress",
        text: batches.length > 1
          ? `🚀 已后台提交第 ${bIdx + 1}/${batches.length} 批，${isLastBatch ? "等待正式回答" : "等待确认收妥"}…\n`
          : "🚀 已在桌面端 Gemini.app 后台提交，等待回答…\n"
      };

      // 异步执行剪贴板读写命令，避免阻塞 Node 主线程
      const execClipboardAsync = (cmd, args, { input = null, timeout = 3_000 } = {}) =>
        new Promise((resolve, reject) => {
          const child = execFile(cmd, args, { encoding: "utf8", timeout }, (err, stdout) => {
            if (err) reject(err);
            else resolve(String(stdout ?? ""));
          });
          if (input !== null && child?.stdin) {
            try {
              child.stdin.on("error", () => {});
              child.stdin.end(String(input), "utf8");
            } catch {}
          }
        });

      // 第三层抗改版兜底：后台点一次「Copy response / 复制回答」按钮无损抓取官方原生 Markdown，并瞬时备份/还原用户原剪贴板
      const tryCopyResponseFallback = async (curState, lastHeadIdx) => {
        if (platform !== "darwin") return "";
        const copyBtn = findReplyCopyButton(curState.els, lastHeadIdx);
        if (!copyBtn) return "";
        let savedClipboard = null;
        try {
          savedClipboard = await execClipboardAsync("pbpaste", [], { timeout: 3_000 });
        } catch {
          savedClipboard = null;
        }
        try {
          await press(curState, copyBtn);
          await sleep(400, signal);
          const copied = String(await execClipboardAsync("pbpaste", [], { timeout: 3_000 }) || "").trim();
          if (copied && copied !== String(savedClipboard ?? "").trim() && !DISCLAIMER_RE.test(copied)) {
            return cleanDesktopBody(copied);
          }
          return "";
        } catch {
          return "";
        } finally {
          if (savedClipboard !== null) {
            try {
              await execClipboardAsync("pbcopy", [], { input: savedClipboard, timeout: 3_000 });
            } catch {
              /* 还原尽力而为 */
            }
          }
        }
      };

      // 6. 轮询（生成过程中同步输出增量正文快照，支持上层真流式渲染）
      let lastProgressAt = now();
      let stableBody = "";
      let stableRounds = 0;
      let sawStop = false;
      let lastStreamedLen = 0;
      let emptyWithActionBarRounds = 0;
      let triedCopyFallback = false;
      for (;;) {
        await sleep(pollIntervalMs, signal);
        st = await readState();
        const gen = isGenerating(st.els);
        if (gen) sawStop = true;
        const heads = listChatHeadings(st.els);
        const turnMounted = heads.length > baselineHeadings || Boolean(batchMarker && heads.some((h) => elLabel(h).includes(batchMarker)));
        const lastHeadIdx = heads.length > 0 ? st.els.indexOf(heads[heads.length - 1]) : -1;
        if (gen && isLastBatch && turnMounted) {
          const liveBody = extractLatestAssistantReply(st);
          if (liveBody && liveBody.length > lastStreamedLen + 40) {
            lastStreamedLen = liveBody.length;
            yield { kind: "partial", text: liveBody };
          }
        }
        if (!gen && turnMounted) {
          let body = extractLatestAssistantReply(st);
          const actionBarVisible = hasReplyActionBar(st.els, lastHeadIdx);
          if (!body && actionBarVisible) {
            emptyWithActionBarRounds += 1;
            if (isLastBatch && emptyWithActionBarRounds >= 2 && !triedCopyFallback) {
              triedCopyFallback = true;
              const copiedBody = await tryCopyResponseFallback(st, lastHeadIdx);
              if (copiedBody) {
                body = copiedBody;
                yield { kind: "progress", text: "📋 桌面端常规提取未命中，已通过「Copy response」按钮无损抓取官方原生 Markdown。\n" };
              }
            }
            if (!body && emptyWithActionBarRounds >= 3) {
              const roleSummary = summarizeReplyZoneRoles(st.els, lastHeadIdx);
              const verTag = versionDrift.currentVersion ? ` v${versionDrift.currentVersion}` : "";
              yield {
                kind: "result",
                ok: false,
                fallbackToWeb: false,
                reason: `桌面端 Gemini.app${verTag} 已生成完毕（底部动作栏已出现），但连续 ${emptyWithActionBarRounds} 轮未能提取到正文，疑似客户端界面刚改版（已 10 秒早停熔断，避免空等 15 分钟）。回复区控件摘要：${roleSummary}`
              };
              return;
            }
          } else if (body) {
            emptyWithActionBarRounds = 0;
          }
          if (body) {
            if (!isLastBatch) {
              // 中间批只需确认模型已收妥（稳定 1 轮即可）
              await settle(800);
              break;
            }
            if (body === stableBody) stableRounds += 1;
            else {
              stableBody = body;
              stableRounds = 1;
            }
            if (stableRounds >= 2 || (sawStop && stableRounds >= 1)) {
              finished = true;
              if (versionDrift.currentVersion) {
                recordVerifiedGeminiAppVersion(versionDrift.currentVersion);
              }
              yield {
                kind: "result",
                ok: true,
                body,
                actualLabel,
                thinkingLabel: wantThinking ? tk.label : "",
                tempVerified: !keepHistory,
                inlineAttachments: plan.blocks.length,
                batchCount: batches.length,
                elapsedSec: Math.max(1, Math.round((now() - startedAt) / 1000))
              };
              return;
            }
          }
        } else {
          stableBody = "";
          stableRounds = 0;
          emptyWithActionBarRounds = 0;
        }
        const t = now();
        if (t >= deadline) {
          const partial = isLastBatch && heads.length > baselineHeadings ? extractLatestAssistantReply(st) : "";
          yield {
            kind: "result",
            ok: false,
            fallbackToWeb: false,
            reason: `桌面端 Gemini.app 回答超过 ${Math.round(maxWaitMs / 60000)} 分钟仍未结束，已停止等待（本轮已提交，未自动回退以免重复提问）`,
            partialBody: partial
          };
          return;
        }
        if (t - lastProgressAt >= progressEveryMs) {
          lastProgressAt = t;
          const liveNote = lastStreamedLen > 0 ? ` · 已生成约 ${lastStreamedLen} 字` : "";
          yield { kind: "progress", text: `⏳ 桌面端 ${actualLabel} 仍在${gen ? "生成" : "等待"}中（已用时 ${Math.round((t - startedAt) / 1000)} 秒${liveNote}）…\n` };
        }
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    yield generationStarted
      ? { kind: "result", ok: false, fallbackToWeb: false, reason: `桌面端执行中途异常：${msg}（本轮已提交，未自动回退以免重复提问）` }
      : fail(`桌面端执行异常：${msg}`);
  } finally {
    // 取消/异常时若仍在生成，后台点「停止回答」；然后收起弹出层并结束专属会话
    cleaning = true;
    if (win) {
      if (generationStarted && !finished) {
        try {
          const s = await readState();
          const stop = findButton(s.els, (l) => /停止回答|停止生成/.test(l));
          if (stop) await press(s, stop);
        } catch {
          /* ignore */
        }
      }
      await closePopovers();
    }
    try {
      await execCua("end_session", { session }, { timeoutMs: 10_000 });
    } catch {
      /* ignore */
    }
  }
}
