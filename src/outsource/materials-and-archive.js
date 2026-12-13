import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  extractWordOrRtfText as driverExtractWordOrRtfText,
  extractXlsxText,
  extractPptxText,
  extractPdfText,
  extractStructuredDocumentText as driverExtractStructuredDocumentText
} from "../../gemini-desktop-driver.js";
import {
  SKIP_DIRS,
  SKIP_NOISE_FILE_PATTERNS,
  SKIP_LICENSE_PATH_RE,
  DSH_GO_DOMAIN_HINT_RE,
  CODE_FILE_RE,
  SRC_DIR_RE,
  CORE_LIB_SRC_DIR_RE,
  LOW_PRIORITY_DIR_RE,
  REFERENCE_ARCHIVE_DIR_RE,
  REFERENCE_ASK_HINT_RE,
  GENERATED_CODE_RE,
  CONNECTIVITY_HINT_RE,
  CONNECTIVITY_PATH_RE,
  SKIP_LOCK_FILES,
  SAFE_ENV_TEMPLATE_RE,
  ALLOWED_HIDDEN_FILES,
  TEXT_EXTS,
  DIRECT_FILE_EXTS,
  IMAGE_EXTS
} from "./constants.js";
import {
  extractMentionedPaths,
  normalizeWebGeminiRole,
  getWebGeminiRoleInfo,
  isValidGeminiAppUrl,
  extractReviewVerdict,
  formatMarkdownCodeFence,
  isSensitiveFilename,
  redactSecrets,
  isGenericWebGeminiRefusal
} from "./prompt-and-redact.js";

export { extractXlsxText, extractPptxText, extractPdfText };

function looksLikeTextFile(filePath) {
  const base = path.basename(filePath).toLowerCase();
  const ext = path.extname(filePath).toLowerCase();
  if (SKIP_LOCK_FILES.has(base)) return false;
  if (
    TEXT_EXTS.has(ext) ||
    ALLOWED_HIDDEN_FILES.has(base) ||
    SAFE_ENV_TEMPLATE_RE.test(base) ||
    base === "makefile" ||
    base === "dockerfile" ||
    base === "readme" ||
    base === "license"
  ) {
    return true;
  }
  if (DIRECT_FILE_EXTS.has(ext)) return false;
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(2048);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (let i = 0; i < n; i++) {
      if (buf[i] === 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizeSlug(text, maxLen = 20) {
  const cleaned = String(text || "")
    .replace(/[\\/:*?"<>|\s]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (cleaned || "网页双子星").slice(0, maxLen);
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function decodeXmlEntities(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ""; }
    })
    .replace(/&#([0-9]+);/g, (_, num) => {
      try { return String.fromCodePoint(parseInt(num, 10)); } catch { return ""; }
    });
}

export function extractDocxText(filePath) {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0") || filePath.startsWith("-")) {
    return "";
  }
  try {
    const xml = execFileSync("unzip", ["-p", "--", filePath, "word/document.xml"], {
      encoding: "utf8",
      maxBuffer: 12 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"]
    });
    if (xml && xml.includes("<w:")) {
      const text = xml
        .replace(/<w:tab\b[^>]*\/>/g, "\t")
        .replace(/<w:br\b[^>]*\/>/g, "\n")
        .replace(/<\/w:tc>/g, " | ")
        .replace(/<\/w:tr>/g, "\n")
        .replace(/<\/w:p>/g, "\n")
        .replace(/<[^>]+>/g, "");
      const cleaned = decodeXmlEntities(text)
        .replace(/[ \t]*\|[ \t]*\n/g, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (cleaned) return cleaned;
    }
  } catch {
    // Fallback to macOS textutil
  }
  try {
    const txt = execFileSync("textutil", ["-convert", "txt", "-stdout", "--", filePath], {
      encoding: "utf8",
      maxBuffer: 12 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"]
    });
    return String(txt || "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  } catch {
    return "";
  }
}

/** .docx 复用 extractDocxText；.doc/.rtf 走 macOS textutil。 */
export function extractWordOrRtfText(filePath, opts = {}) {
  return driverExtractWordOrRtfText(filePath, { docxFn: extractDocxText, ...opts });
}

/** 统一分发 .docx/.doc/.rtf/.xlsx/.pptx/.pdf 的零依赖正文提取。 */
export function extractStructuredDocumentText(filePath, opts = {}) {
  return driverExtractStructuredDocumentText(filePath, { docxFn: extractDocxText, ...opts });
}

const OFFICE_EXTRACT_EXTS = new Set([".doc", ".rtf", ".xlsx", ".pptx", ".pdf"]);
const OFFICE_KIND_LABEL = { word: "Word 正文提取", excel: "Excel 表格提取", ppt: "PPT 讲稿提取", pdf: "PDF 正文提取" };

export function stripHtmlToCleanText(html, maxChars = 6000) {
  const noCode = String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeXmlEntities(noCode)
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...（网页快照正文已精简截断，原长 ${text.length} 字）`;
}

function isSnapshotHtmlFile(filePath, sizeBytes) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== ".html" && ext !== ".htm") return false;
  const name = path.basename(filePath);
  if (sizeBytes > 80 * 1024) return true;
  return /(题录页|国家标准|公开系统|原文|核验台|汇总|存档|snapshot|archive)/i.test(name);
}

/**
 * Pack & redact local text/code/Word (.docx) files into a single clean Markdown bundle for Web Gemini.
 * - Text/code files up to 1.5 MB are included cleanly.
 * - Directory `.docx` files are extracted into clean text (preserving tables) and deduplicated when both
 *   marked-up review copies and clean final copies exist.
 * - Large saved webpage `.html` snapshots are stripped of raw tags/scripts and deprioritized so they never
 *   bloat the bundle or choke Web Gemini search.
 */
function extractPromptKeywords(promptHint) {
  const raw = String(promptHint || "").trim();
  if (!raw) return [];
  const stopWords = new Set([
    "项目", "当前", "这个", "代码", "文件", "一下", "帮我", "分析", "优化", "修改", "问题", "方案", "建议",
    "请", "把", "的", "了", "和", "与", "以及", "关于", "针对", "进行", "需要", "可以", "如何", "怎么",
    "this", "that", "with", "from", "have", "code", "file", "files", "project", "please", "make", "check"
  ]);
  const tokens = new Set();
  for (const m of raw.matchAll(/[a-zA-Z][a-zA-Z0-9_-]{2,32}/g)) {
    const t = m[0].toLowerCase();
    if (!stopWords.has(t)) tokens.add(t);
  }
  for (const m of raw.matchAll(/[\u4e00-\u9fa5]{2,8}/g)) {
    const seg = m[0];
    if (!stopWords.has(seg) && seg.length <= 6) tokens.add(seg);
    if (seg.length >= 4) {
      for (let i = 0; i <= seg.length - 2; i += 2) {
        const sub = seg.slice(i, i + 2);
        if (!stopWords.has(sub)) tokens.add(sub);
      }
    }
  }
  return Array.from(tokens).slice(0, 24);
}

/**
 * Deterministic zero-token quality gate for Gemini outputs.
 * Checks refusal, unclosed markdown code fences, missing role contract sections, and severe truncation.
 */
export function evaluateOutputQuality(bodyText, { role = "none", includedFiles = [] } = {}) {
  const text = String(bodyText ?? "").replace(/\r\n/g, "\n").trim();
  const normRole = normalizeWebGeminiRole(role) || "none";
  const warnings = [];
  if (!text) {
    return { status: "INCOMPLETE", charCount: 0, unclosedFence: false, missingSections: [], warnings: ["回复正文为空"] };
  }
  if (isGenericWebGeminiRefusal(text)) {
    return { status: "REFUSAL", charCount: text.length, unclosedFence: false, missingSections: [], warnings: ["检测到疑似短时罐头拒答"] };
  }

  // Check balanced fenced code blocks
  let openFenceLen = 0;
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^(`{3,})/);
    if (!m) continue;
    if (openFenceLen === 0) {
      openFenceLen = m[1].length;
    } else if (m[1].length >= openFenceLen && line.trim() === "`".repeat(m[1].length)) {
      openFenceLen = 0;
    }
  }
  const unclosedFence = openFenceLen > 0;
  if (unclosedFence) {
    warnings.push("检测到未闭合的 Markdown 代码块围栏（疑似输出被截断）");
  }

  const missingSections = [];
  if (normRole === "review") {
    if (extractReviewVerdict(text) === "UNKNOWN") {
      missingSections.push("VERDICT 明确判定");
    }
  } else if (normRole === "plan") {
    const checks = [
      ["目标与范围", /(目标|范围|定位)/],
      ["涉及文件清单", /(文件清单|涉及文件|变更文件|改动文件)/],
      ["核心改动设计", /(改动设计|核心设计|实现方案|架构设计|核心改动)/],
      ["验收测试", /(验收|测试命令|验证方式|单测)/]
    ];
    for (const [label, re] of checks) {
      if (!re.test(text)) missingSections.push(label);
    }
  } else if (normRole === "research") {
    if (!/(结论|摘要|核心判断|总结)/.test(text)) {
      missingSections.push("核心结论");
    }
  }
  if (missingSections.length > 0) {
    warnings.push(`缺少建议章节：${missingSections.join("、")}`);
  }

  if (normRole !== "none" && text.length < 120) {
    warnings.push(`正文偏短（仅 ${text.length} 字），可能不够充分`);
  }

  // Optional lightweight file-path hallucination hint when bundle included files are known
  let unverifiedPathCount = 0;
  if (Array.isArray(includedFiles) && includedFiles.length > 0) {
    const knownBases = new Set(includedFiles.map((f) => path.basename(String(f || "")).toLowerCase()));
    const knownRels = new Set(includedFiles.map((f) => String(f || "").replace(/\\/g, "/").toLowerCase()));
    const cited = new Set();
    for (const m of text.matchAll(/`([a-zA-Z0-9_.\-/]+\.(?:js|mjs|cjs|ts|tsx|py|go|rs|java|kt|swift|dart|md|json|yml|yaml))`/g)) {
      cited.add(m[1]);
    }
    if (cited.size >= 4) {
      for (const p of cited) {
        const low = p.replace(/^\.\//, "").toLowerCase();
        const base = path.basename(low);
        if (!knownRels.has(low) && !knownBases.has(base)) {
          unverifiedPathCount += 1;
        }
      }
      if (unverifiedPathCount >= 3 && unverifiedPathCount / cited.size > 0.5) {
        warnings.push(`正文中引用了 ${unverifiedPathCount}/${cited.size} 个不在随附材料清单内的路径，请人工核实`);
      }
    }
  }

  const status = unclosedFence ? "INCOMPLETE" : (warnings.length > 0 ? "WARN" : "PASS");
  return {
    status,
    charCount: text.length,
    unclosedFence,
    missingSections,
    unverifiedPathCount,
    warnings
  };
}

export function packProjectMaterials({
  targets = [],
  cwd = "",
  title = "项目分析",
  promptHint = "",
  maxBytes = 1.8 * 1024 * 1024,
  maxChars = 0,
  maxSingleFileBytes = 1.5 * 1024 * 1024,
  archiveRoot = ""
} = {}) {
  const now = new Date();
  const ts = formatTimestamp(now);
  const slug = sanitizeSlug(title);
  const baseOut = archiveRoot
    || (cwd && fs.existsSync(cwd) ? path.join(cwd, "双子星外包成果") : path.join(os.homedir(), ".dsh", "web-gemini-archive"));
  const taskDir = path.join(baseOut, `${ts}_${slug}`);
  fs.mkdirSync(taskDir, { recursive: true });

  const candidates = [];
  const directFiles = [];
  const skipped = [];
  const seen = new Set();

  const handleFile = (filePath, isExplicitSingleFile) => {
    let real;
    try {
      real = fs.realpathSync(filePath);
    } catch {
      real = path.resolve(filePath);
    }
    if (seen.has(real)) return;
    seen.add(real);

    const base = path.basename(real);
    if (isSensitiveFilename(base)) {
      skipped.push({ path: real, reason: "敏感文件名自动拦截" });
      return;
    }
    if (!isExplicitSingleFile && SKIP_LOCK_FILES.has(base.toLowerCase())) {
      skipped.push({ path: real, reason: "跳过锁文件" });
      return;
    }
    if (!isExplicitSingleFile) {
      if (SKIP_NOISE_FILE_PATTERNS.some((re) => re.test(base))) {
        skipped.push({ path: real, reason: "跳过备份/压缩/协议文本" });
        return;
      }
      if (SKIP_LICENSE_PATH_RE.test(real)) {
        skipped.push({ path: real, reason: "跳过第三方授权协议文本" });
        return;
      }
    }
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      return;
    }
    if (!st.isFile()) return;

    const ext = path.extname(real).toLowerCase();
    if (ext === ".docx") {
      if (st.size <= 12 * 1024 * 1024) {
        candidates.push({ path: real, size: st.size, kind: "docx" });
      } else {
        skipped.push({ path: real, reason: "Word 文档超过 12 MB 已跳过" });
      }
      return;
    }
    let officeFailReason = "";
    if (OFFICE_EXTRACT_EXTS.has(ext) && st.size <= 20 * 1024 * 1024) {
      const ex = extractStructuredDocumentText(real);
      if (ex?.ok && String(ex.text || "").trim()) {
        candidates.push({ path: real, size: st.size, kind: "office", text: ex.text, docKind: ex.kind });
        return;
      }
      officeFailReason = ex?.scanned ? "疑似扫描件 PDF（无文字层）" : (ex?.reason || "无法提取正文");
    }
    if (isExplicitSingleFile && DIRECT_FILE_EXTS.has(ext)) {
      if (directFiles.length < 20) {
        directFiles.push(real);
      } else {
        skipped.push({ path: real, reason: "直传附件超过 20 个上限" });
      }
      return;
    }
    if (officeFailReason) {
      skipped.push({ path: real, reason: `办公文档/PDF 未能提取正文：${officeFailReason}` });
      return;
    }
    if (looksLikeTextFile(real)) {
      if (isSnapshotHtmlFile(real, st.size)) {
        candidates.push({ path: real, size: st.size, kind: "html-snapshot" });
        return;
      }
      if (st.size > maxSingleFileBytes) {
        skipped.push({ path: real, reason: `单文件超过 ${Math.round(maxSingleFileBytes / 1024)} KB 已跳过` });
        return;
      }
      candidates.push({ path: real, size: st.size, kind: "text" });
    } else if (isExplicitSingleFile) {
      skipped.push({ path: real, reason: "非文本且非支持直传格式" });
    }
  };

  for (const rawTarget of targets) {
    if (!rawTarget || !fs.existsSync(rawTarget)) continue;
    let st;
    try {
      st = fs.statSync(rawTarget);
    } catch {
      continue;
    }
    if (st.isFile()) {
      handleFile(rawTarget, true);
    } else if (st.isDirectory()) {
      const walk = (dir, depth) => {
        if (depth > 6) return;
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of entries) {
          if (ent.isDirectory()) {
            if (SKIP_DIRS.has(ent.name) || SKIP_DIRS.has(ent.name.toLowerCase()) || ent.name.startsWith(".")) continue;
            walk(path.join(dir, ent.name), depth + 1);
          } else if (ent.isFile()) {
            if (isSensitiveFilename(ent.name)) {
              skipped.push({ path: path.join(dir, ent.name), reason: "敏感文件名自动拦截" });
              continue;
            }
            if (
              ent.name.startsWith(".") &&
              !ent.name.endsWith(".md") &&
              !ALLOWED_HIDDEN_FILES.has(ent.name.toLowerCase()) &&
              !SAFE_ENV_TEMPLATE_RE.test(ent.name)
            ) {
              continue;
            }
            handleFile(path.join(dir, ent.name), false);
          }
        }
      };
      walk(rawTarget, 0);
    }
  }

  // Deduplicate twin .docx copies (e.g. marked-up review vs clean final) and root .md/.docx pairs
  const realCwd = (() => {
    if (!cwd) return "";
    try { return fs.realpathSync(cwd); } catch { return path.resolve(cwd); }
  })();
  const relOf = (fp) => (realCwd ? path.relative(realCwd, fp) || path.basename(fp) : fp);
  const rootMdStems = new Set(
    candidates
      .filter((c) => c.kind === "text" && path.extname(c.path).toLowerCase() === ".md" && !relOf(c.path).includes(path.sep))
      .map((c) => path.basename(c.path, ".md"))
  );
  const cleanDocxNames = new Set(
    candidates
      .filter((c) => c.kind === "docx" && /(正式|干净|成品|最终|定稿|备案)/.test(relOf(c.path)))
      .map((c) => path.basename(c.path))
  );

  const filteredCandidates = [];
  for (const c of candidates) {
    const rel = relOf(c.path);
    const base = path.basename(c.path);
    if (c.kind === "docx") {
      if (!rel.includes(path.sep) && rootMdStems.has(path.basename(base, ".docx"))) {
        skipped.push({ path: c.path, reason: "已有同名 Markdown 版本，跳过重复 Word" });
        continue;
      }
      if (/(标红|审阅版|草稿)/.test(rel) && cleanDocxNames.has(base)) {
        skipped.push({ path: c.path, reason: "已有正式干净版，跳过重复标红副本" });
        continue;
      }
    }
    filteredCandidates.push(c);
  }

  // Identify matched top-level subdirectories when scanning a multi-project workspace
  const topSubdirs = new Set();
  for (const c of filteredCandidates) {
    const relPosix = relOf(c.path).split(path.sep).join("/");
    const slashIdx = relPosix.indexOf("/");
    if (slashIdx > 0) {
      topSubdirs.add(relPosix.slice(0, slashIdx));
    }
  }
  const matchedTopDirs = new Set();
  const hintStr = String(promptHint || "").trim();
  if (topSubdirs.size > 1 && hintStr) {
    const normToken = (v) => String(v || "").toLowerCase().replace(/[-_\s]+/g, "");
    const normHint = normToken(hintStr);
    for (const dir of topSubdirs) {
      const nd = normToken(dir);
      if (nd.length >= 2 && normHint.includes(nd)) {
        matchedTopDirs.add(dir);
      }
    }
    if (DSH_GO_DOMAIN_HINT_RE.test(hintStr) && topSubdirs.has("dsh-go")) {
      matchedTopDirs.add("dsh-go");
    }
  }

  const boostConnectivityPaths = CONNECTIVITY_HINT_RE.test(hintStr);
  const needsReferenceOriginals = REFERENCE_ASK_HINT_RE.test(hintStr);
  const promptKeywords = extractPromptKeywords(hintStr);

  filteredCandidates.sort((a, b) => {
    const rank = (item) => {
      const rel = relOf(item.path);
      const relPosix = rel.split(path.sep).join("/");
      const lower = relPosix.toLowerCase();
      const base = path.basename(relPosix);
      const slashIdx = relPosix.indexOf("/");
      const isRoot = slashIdx === -1;
      const topDir = isRoot ? "" : relPosix.slice(0, slashIdx);

      let projectTier = 0;
      if (matchedTopDirs.size > 0) {
        if (topDir && matchedTopDirs.has(topDir)) projectTier = 0;
        else if (isRoot) projectTier = 1;
        else projectTier = 2;
      }

      let score;
      if (item.kind === "html-snapshot") {
        score = 10;
      } else if (!needsReferenceOriginals && REFERENCE_ARCHIVE_DIR_RE.test(relPosix)) {
        score = 9.5;
      } else if (LOW_PRIORITY_DIR_RE.test(lower) || GENERATED_CODE_RE.test(lower)) {
        score = 9;
      } else if (CORE_LIB_SRC_DIR_RE.test(lower) && CODE_FILE_RE.test(lower)) {
        score = boostConnectivityPaths && CONNECTIVITY_PATH_RE.test(lower) ? 1.5 : 2;
      } else if (SRC_DIR_RE.test(lower) && CODE_FILE_RE.test(lower)) {
        score = boostConnectivityPaths && CONNECTIVITY_PATH_RE.test(lower) ? 2.5 : 3;
      } else if (/^package\.json$|^pubspec\.yaml$|^pyproject\.toml$/i.test(base)) {
        score = 1;
      } else if (/^readme\.md$/i.test(base) && isRoot) {
        score = 0;
      } else if (isRoot && lower.endsWith(".md")) {
        score = 3;
      } else if (/^readme\.md$/i.test(base)) {
        score = 4;
      } else if (item.kind === "docx" && /(正式|干净|成品|最终|定稿|备案)/.test(relPosix)) {
        score = 4;
      } else if (CODE_FILE_RE.test(lower)) {
        score = 5;
      } else if (lower.startsWith("docs/") || lower.includes("/docs/")) {
        score = 6;
      } else if (item.kind === "docx" && !/(引用|法规|参考|原文)/.test(relPosix)) {
        score = 6;
      } else if (item.kind === "text") {
        score = 7;
      } else {
        score = 8;
      }

      // Boost files whose relative path matches explicit keywords from the user prompt
      if (promptKeywords.length > 0 && score < 9) {
        let hits = 0;
        for (const kw of promptKeywords) {
          if (lower.includes(kw) || relPosix.includes(kw)) {
            hits += 1;
            if (hits >= 2) break;
          }
        }
        if (hits > 0) {
          score -= Math.min(2.2, hits * 1.1);
        }
      }

      return { projectTier, score };
    };
    const ra = rank(a);
    const rb = rank(b);
    if (ra.projectTier !== rb.projectTier) return ra.projectTier - rb.projectTier;
    if (ra.score !== rb.score) return ra.score - rb.score;
    return a.path.localeCompare(b.path);
  });

  let bundlePath = null;
  let redactedCount = 0;
  const includedFiles = [];
  let includedDocxCount = 0;
  let includedHtmlSnapshotCount = 0;
  const truncatedFiles = [];

  if (filteredCandidates.length > 0) {
    const baseHeaderLines = [
      `# 项目脱敏参考材料包：${title}`,
      `- 工作目录：\`${cwd || "(未指定)"}\``,
      `- 打包时间：${now.toLocaleString("zh-CN", { hour12: false })}`,
      `- 候选文件数：${filteredCandidates.length}（实际收录：000000）`,
      "",
      "## 目录索引",
      ""
    ];
    const overflowLineReserve = 128;
    const baseHeaderText = baseHeaderLines.join("\n");
    let usedBytes = Buffer.byteLength(baseHeaderText, "utf8") + overflowLineReserve;
    let usedChars = baseHeaderText.length + overflowLineReserve;
    const includedEntries = [];

    for (let i = 0; i < filteredCandidates.length; i++) {
      const f = filteredCandidates[i];
      const rel = relOf(f.path);
      let rawText = "";
      try {
        if (f.kind === "docx") {
          rawText = extractDocxText(f.path);
          if (!rawText) {
            skipped.push({ path: f.path, reason: "Word 正文为空或无法提取" });
            continue;
          }
        } else if (f.kind === "office") {
          rawText = String(f.text || "");
          if (!rawText.trim()) continue;
        } else if (f.kind === "html-snapshot") {
          const rawHtml = fs.readFileSync(f.path, "utf8");
          rawText = stripHtmlToCleanText(rawHtml, 4000);
          if (!rawText) continue;
        } else {
          rawText = fs.readFileSync(f.path, "utf8");
        }
      } catch (err) {
        skipped.push({ path: f.path, reason: `读取失败：${String(err)}` });
        continue;
      }
      const { text: cleanText, count } = redactSecrets(rawText);
      const ext = f.kind === "docx" || f.kind === "html-snapshot" || f.kind === "office"
        ? "text"
        : (path.extname(f.path).replace(/^\./, "") || "text");
      const seqNum = includedEntries.length + 1;
      const indexLine = `${seqNum}. \`${rel}\`${f.kind === "docx" ? "（Word 正文提取）" : f.kind === "office" ? `（${OFFICE_KIND_LABEL[f.docKind] || "正文提取"}）` : f.kind === "html-snapshot" ? "（网页正文精简）" : ""}`;
      const block = `\n---\n## 文件 ${seqNum}：\`${rel}\`\n\n${formatMarkdownCodeFence(cleanText, ext)}\n`;
      const deltaBytes = Buffer.byteLength(`${indexLine}\n`, "utf8") + Buffer.byteLength(`${block}\n`, "utf8");
      const deltaChars = indexLine.length + 1 + block.length + 1;
      if (usedBytes + deltaBytes > maxBytes || (maxChars > 0 && usedChars + deltaChars > maxChars)) {
        truncatedFiles.push(rel);
        continue;
      }
      usedBytes += deltaBytes;
      usedChars += deltaChars;
      redactedCount += count;
      includedEntries.push({ rel, indexLine, block, kind: f.kind });
      includedFiles.push(rel);
      if (f.kind === "docx") includedDocxCount += 1;
      if (f.kind === "html-snapshot") includedHtmlSnapshotCount += 1;
    }

    if (includedEntries.length > 0) {
      const safeProjectLabel = cwd ? path.basename(cwd) : "(未指定)";
      const skeletonLines = [];
      if (truncatedFiles.length > 0 || filteredCandidates.length > 8) {
        const shownTruncated = truncatedFiles.slice(0, 100);
        skeletonLines.push(
          "## L0 项目文件全貌骨架",
          `- 已全文收录：${includedEntries.length} 个文件；因预算略过全文：${truncatedFiles.length} 个文件。`,
          ...(shownTruncated.length > 0
            ? [
                "- 仅保留路径未附全文的文件（如需细看可在回答中点名）：",
                ...shownTruncated.map((rel) => `  - \`${rel}\``),
                ...(truncatedFiles.length > shownTruncated.length ? [`  - *（其余 ${truncatedFiles.length - shownTruncated.length} 个路径省略）*`] : [])
              ]
            : []),
          ""
        );
      }
      const finalHeaderLines = [
        `# 项目脱敏参考材料包：${title}`,
        `- 项目标识：\`${safeProjectLabel}\``,
        `- 打包时间：${now.toLocaleString("zh-CN", { hour12: false })}`,
        `- 候选文件数：${filteredCandidates.length}（实际收录：${includedEntries.length}）`,
        "",
        ...skeletonLines,
        "## 目录索引",
        ...includedEntries.map((e) => e.indexLine),
        ...(truncatedFiles.length > 0 ? [`- *（另有 ${truncatedFiles.length} 个低优先级文件因体积上限略过）*`] : []),
        ""
      ];
      const parts = [...finalHeaderLines, ...includedEntries.map((e) => e.block)];
      bundlePath = path.join(taskDir, "01_项目脱敏材料包.md");
      fs.writeFileSync(bundlePath, parts.join("\n"), "utf8");
    }
  }

  const uploadFiles = [];
  if (bundlePath) uploadFiles.push(bundlePath);
  for (const df of directFiles) uploadFiles.push(df);

  const warnings = [];
  if (uploadFiles.length > 10) {
    warnings.push(`随附上传文件数量达 ${uploadFiles.length} 个（超过建议上限 10 个），网页端可能拒绝或截断，建议精简范围。`);
  }

  let bundleChars = 0;
  if (bundlePath && fs.existsSync(bundlePath)) {
    try {
      bundleChars = fs.readFileSync(bundlePath, "utf8").length;
    } catch {}
  }

  return {
    taskDir,
    bundlePath,
    uploadFiles,
    resultFile: path.join(taskDir, "03_双子星成品.md"),
    stats: {
      includedCount: includedFiles.length,
      includedDocxCount,
      includedHtmlSnapshotCount,
      includedTopFiles: includedFiles.slice(0, 6),
      includedFiles,
      hasSkeleton: truncatedFiles.length > 0 || filteredCandidates.length > 8,
      bundleChars,
      cappedForDesktop: Boolean(maxChars > 0 && truncatedFiles.length > 0),
      directCount: directFiles.length,
      skippedCount: skipped.length,
      truncatedCount: truncatedFiles.length,
      redactedCount,
      bundleBytes: bundlePath && fs.existsSync(bundlePath) ? fs.statSync(bundlePath).size : 0,
      warnings
    }
  };
}

export function resolveArchiveBaseDir(cwd, archiveRoot = "") {
  if (archiveRoot) return archiveRoot;
  if (cwd && fs.existsSync(cwd)) return path.join(cwd, "双子星外包成果");
  return path.join(os.homedir(), ".dsh", "web-gemini-archive");
}

export function resolveLatestIndexPath(cwd = "", archiveRoot = "") {
  return path.join(resolveArchiveBaseDir(cwd, archiveRoot), "LATEST.json");
}

export function makeCleanPreview(text, maxChars = 300) {
  const clean = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…`;
}

export function readLatestIndex(cwd = "", archiveRoot = "") {
  try {
    const idxPath = resolveLatestIndexPath(cwd, archiveRoot);
    if (!fs.existsSync(idxPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(idxPath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function updateLatestIndex(cwd = "", entry = {}, archiveRoot = "") {
  const idxPath = resolveLatestIndexPath(cwd, archiveRoot);
  fs.mkdirSync(path.dirname(idxPath), { recursive: true });
  const prev = readLatestIndex(cwd, archiveRoot);
  const role = normalizeWebGeminiRole(entry.role) || "none";
  const url = String(entry.url || "").trim();
  const record = {
    role,
    title: String(entry.title || "").trim(),
    resultFile: String(entry.resultFile || "").trim(),
    bundleFile: String(entry.bundleFile || "").trim(),
    url,
    actualLabel: String(entry.actualLabel || "").trim(),
    verdict: entry.verdict || "UNKNOWN",
    qualityStatus: String(entry.qualityStatus || "PASS"),
    charCount: Number(entry.charCount || 0),
    preview: makeCleanPreview(entry.preview || entry.body || "", 300),
    sessionId: String(entry.sessionId || "").trim(),
    channel: entry.channel === "desktop" ? "desktop" : "web",
    createdAt: entry.createdAt || new Date().toISOString()
  };

  const prevByRole = prev?.byRole && typeof prev.byRole === "object" ? prev.byRole : {};
  const byRole = {
    research: prevByRole.research ?? null,
    plan: prevByRole.plan ?? null,
    review: prevByRole.review ?? null,
    none: prevByRole.none ?? null
  };
  byRole[role] = record;

  const nextLastChatUrl = isValidGeminiAppUrl(url) ? url : String(prev?.lastChatUrl || "");
  const nextIndex = {
    version: 1,
    updatedAt: new Date().toISOString(),
    latest: record,
    byRole,
    lastChatUrl: nextLastChatUrl
  };

  const tmpPath = `${idxPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(nextIndex, null, 2), "utf8");
  fs.renameSync(tmpPath, idxPath);
  return { indexPath: idxPath, data: nextIndex };
}

function readOptionalTextWithLimit(filePath, maxChars = 120_000) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    let raw = "";
    if (path.extname(filePath).toLowerCase() === ".docx") {
      raw = extractDocxText(filePath);
    } else {
      raw = fs.readFileSync(filePath, "utf8");
    }
    if (!raw) return null;
    if (raw.length > maxChars) {
      return `${raw.slice(0, maxChars)}\n...（内容已按 ${maxChars} 字上限截断，原长 ${raw.length} 字）`;
    }
    return raw;
  } catch {
    return null;
  }
}

export function packReviewMaterials({
  cwd = "",
  title = "复核差异包",
  extraFiles = [],
  latestPlanPath = "",
  receiptPath = "",
  testSummary = "",
  maxDiffBytes = 180_000,
  maxFileBytes = 120_000,
  maxTotalBytes = 1_600_000,
  archiveRoot = ""
} = {}) {
  const now = new Date();
  const ts = formatTimestamp(now);
  const slug = sanitizeSlug(title);
  const baseOut = resolveArchiveBaseDir(cwd, archiveRoot);
  const taskDir = path.join(baseOut, `${ts}_${slug}`);
  fs.mkdirSync(taskDir, { recursive: true });

  const resolvedCwd = cwd ? path.resolve(cwd) : "";
  const isGitRepo = (() => {
    if (!resolvedCwd || !fs.existsSync(resolvedCwd)) return false;
    try {
      const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd: resolvedCwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      });
      return out.trim() === "true";
    } catch {
      return false;
    }
  })();

  let redactedCount = 0;
  const skipped = [];
  const truncatedFiles = [];
  const includedFiles = [];
  const directFiles = [];
  const warnings = [];
  const seenReal = new Set();

  let statusText = "";
  let diffText = "";
  let diffBytes = 0;
  let diffTruncated = false;
  let changedCount = 0;
  const candidateFiles = [];

  const tryQueueCandidate = (absPath, sourceTag = "changed") => {
    if (!absPath || !fs.existsSync(absPath)) return;
    let real;
    try {
      real = fs.realpathSync(absPath);
    } catch {
      real = path.resolve(absPath);
    }
    if (seenReal.has(real)) return;
    seenReal.add(real);

    const base = path.basename(real);
    if (isSensitiveFilename(base)) {
      skipped.push({ path: real, reason: "敏感文件名自动拦截" });
      return;
    }
    if (SKIP_LOCK_FILES.has(base.toLowerCase())) {
      skipped.push({ path: real, reason: "跳过锁文件" });
      return;
    }
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      return;
    }
    if (!st.isFile()) return;
    const ext = path.extname(real).toLowerCase();
    if (ext === ".docx") {
      if (st.size <= 12 * 1024 * 1024) {
        candidateFiles.push({ path: real, size: st.size, kind: "docx", sourceTag });
      } else {
        skipped.push({ path: real, reason: "Word 文档超过 12 MB 已跳过" });
      }
      return;
    }
    if (DIRECT_FILE_EXTS.has(ext) && sourceTag === "extra") {
      if (directFiles.length < 20) directFiles.push(real);
      else skipped.push({ path: real, reason: "直传附件超过 20 个上限" });
      return;
    }
    if (!looksLikeTextFile(real)) {
      skipped.push({ path: real, reason: "非文本文件已跳过" });
      return;
    }
    if (st.size > maxFileBytes) {
      skipped.push({ path: real, reason: `单文件超过 ${Math.round(maxFileBytes / 1024)} KB 已跳过` });
      return;
    }
    candidateFiles.push({ path: real, size: st.size, kind: "text", sourceTag });
  };

  if (isGitRepo) {
    const runGit = (args) => {
      try {
        return execFileSync("git", args, {
          cwd: resolvedCwd,
          encoding: "utf8",
          maxBuffer: 12 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"]
        });
      } catch {
        return "";
      }
    };
    const rawStatus = runGit(["status", "--short"]);
    const rawStaged = runGit(["diff", "--staged"]);
    const rawUnstaged = runGit(["diff"]);

    const redStatus = redactSecrets(rawStatus.trim());
    redactedCount += redStatus.count;
    statusText = redStatus.text;

    const combinedDiffParts = [];
    if (rawStaged.trim()) {
      combinedDiffParts.push("### 已暂存改动 (git diff --staged)\n" + rawStaged.trim());
    }
    if (rawUnstaged.trim()) {
      combinedDiffParts.push("### 未暂存改动 (git diff)\n" + rawUnstaged.trim());
    }
    const redDiff = redactSecrets(combinedDiffParts.join("\n\n"));
    redactedCount += redDiff.count;
    const rawDiffBuf = Buffer.from(redDiff.text, "utf8");
    diffBytes = rawDiffBuf.length;
    if (rawDiffBuf.length > maxDiffBytes) {
      diffTruncated = true;
      diffText = rawDiffBuf.subarray(0, maxDiffBytes).toString("utf8") +
        `\n...（Git Diff 已按 ${maxDiffBytes} 字节上限截断，原长 ${rawDiffBuf.length} 字节）`;
    } else {
      diffText = redDiff.text;
    }

    const porcelain = runGit(["status", "--porcelain"]);
    const relPaths = new Set();
    for (const line of porcelain.split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      const xy = line.slice(0, 2);
      if (xy.includes("D")) continue;
      let rel = line.slice(3).trim();
      const arrowIdx = rel.indexOf(" -> ");
      if (arrowIdx !== -1) rel = rel.slice(arrowIdx + 4).trim();
      rel = rel.replace(/^"|"$/g, "");
      if (!rel || rel.startsWith("双子星外包成果/")) continue;
      relPaths.add(rel);
    }
    changedCount = relPaths.size;
    for (const rel of relPaths) {
      tryQueueCandidate(path.resolve(resolvedCwd, rel), "changed");
    }
  } else if (resolvedCwd && fs.existsSync(resolvedCwd)) {
    // Non-Git directory fallback: snapshot recently modified text/doc files
    const recent = [];
    const walkRecent = (dir, depth) => {
      if (depth > 4) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
          walkRecent(path.join(dir, ent.name), depth + 1);
        } else if (ent.isFile()) {
          if (isSensitiveFilename(ent.name)) {
            skipped.push({ path: path.join(dir, ent.name), reason: "敏感文件名自动拦截" });
            continue;
          }
          if (
            ent.name.startsWith(".") &&
            !ent.name.endsWith(".md") &&
            !ALLOWED_HIDDEN_FILES.has(ent.name.toLowerCase()) &&
            !SAFE_ENV_TEMPLATE_RE.test(ent.name)
          ) {
            continue;
          }
          const full = path.join(dir, ent.name);
          try {
            const st = fs.statSync(full);
            recent.push({ path: full, mtimeMs: st.mtimeMs });
          } catch {}
        }
      }
    };
    walkRecent(resolvedCwd, 0);
    recent.sort((a, b) => b.mtimeMs - a.mtimeMs);
    changedCount = recent.length;
    for (const item of recent.slice(0, 25)) {
      tryQueueCandidate(item.path, "recent");
    }
  }

  for (const rawExtra of Array.isArray(extraFiles) ? extraFiles : []) {
    if (!rawExtra) continue;
    const abs = path.isAbsolute(rawExtra)
      ? rawExtra
      : path.resolve(resolvedCwd || process.cwd(), rawExtra);
    tryQueueCandidate(abs, "extra");
  }

  const realCwd = (() => {
    if (!resolvedCwd) return "";
    try { return fs.realpathSync(resolvedCwd); } catch { return resolvedCwd; }
  })();
  const relOf = (fp) => (realCwd ? path.relative(realCwd, fp) || path.basename(fp) : fp);

  const resolvedPlanPath = latestPlanPath
    || readLatestIndex(resolvedCwd, archiveRoot)?.byRole?.plan?.resultFile
    || "";
  const planContentRaw = readOptionalTextWithLimit(resolvedPlanPath, 60_000);
  let includedPlan = false;
  let planSection = "";
  if (planContentRaw) {
    const red = redactSecrets(planContentRaw);
    redactedCount += red.count;
    includedPlan = true;
    planSection = `## 最新规划方案（\`${relOf(resolvedPlanPath)}\`）\n\n${formatMarkdownCodeFence(red.text, "markdown")}\n`;
  }

  const defaultReceiptCandidates = resolvedCwd
    ? [
        path.join(resolvedCwd, "双子星外包成果", "最新施工回执.md"),
        path.join(resolvedCwd, "双子星外包成果", "receipt.md")
      ]
    : [];
  const resolvedReceiptPath = receiptPath || defaultReceiptCandidates.find((p) => fs.existsSync(p)) || "";
  const receiptRaw = readOptionalTextWithLimit(resolvedReceiptPath, 40_000);
  let includedReceipt = false;
  let receiptSection = "";
  if (receiptRaw) {
    const red = redactSecrets(receiptRaw);
    redactedCount += red.count;
    includedReceipt = true;
    receiptSection = `## 本地施工回执（\`${relOf(resolvedReceiptPath)}\`）\n\n${formatMarkdownCodeFence(red.text, "markdown")}\n`;
  }

  let includedTestSummary = false;
  let testSection = "";
  const trimmedTest = String(testSummary ?? "").trim();
  if (trimmedTest) {
    const clipped = trimmedTest.length > 8000 ? `${trimmedTest.slice(0, 8000)}\n...（测试摘要已截断）` : trimmedTest;
    const red = redactSecrets(clipped);
    redactedCount += red.count;
    includedTestSummary = true;
    testSection = `## 最近一轮测试 / 构建输出摘要\n\n${formatMarkdownCodeFence(red.text, "text")}\n`;
  }

  const headerLines = [
    `# 代码与文档复核差异包：${title}`,
    `- 工作目录：\`${resolvedCwd || "(未指定)"}\``,
    `- 打包时间：${now.toLocaleString("zh-CN", { hour12: false })}`,
    `- 仓库状态：${isGitRepo ? `Git 仓库（检测到 ${changedCount} 个变动文件）` : "非 Git 仓库，已降级为最近修改文件快照"}`,
    `- 附带规划成品：${includedPlan ? "是" : "无"} · 施工回执：${includedReceipt ? "是" : "无"} · 测试摘要：${includedTestSummary ? "是" : "无"}`,
    ""
  ];
  if (isGitRepo) {
    headerLines.push("## Git 变更状态（git status --short）\n");
    headerLines.push(formatMarkdownCodeFence(statusText || "（工作区无未提交变更）", "text"));
    headerLines.push("");
    if (diffText) {
      headerLines.push("## Git Diff 详情\n");
      headerLines.push(formatMarkdownCodeFence(diffText, "diff"));
      headerLines.push("");
    }
  }

  const parts = [headerLines.join("\n")];
  let usedBytes = Buffer.byteLength(parts[0], "utf8");

  for (const extraSec of [planSection, receiptSection, testSection]) {
    if (!extraSec) continue;
    const bytes = Buffer.byteLength(extraSec, "utf8");
    if (usedBytes + bytes <= maxTotalBytes) {
      parts.push(extraSec);
      usedBytes += bytes;
    }
  }

  if (candidateFiles.length > 0) {
    parts.push("## 变动 / 核心文件全文快照\n");
    for (let i = 0; i < candidateFiles.length; i++) {
      const f = candidateFiles[i];
      const rel = relOf(f.path);
      let rawText = "";
      try {
        rawText = f.kind === "docx" ? extractDocxText(f.path) : fs.readFileSync(f.path, "utf8");
      } catch (err) {
        skipped.push({ path: f.path, reason: `读取失败：${String(err)}` });
        continue;
      }
      if (!rawText) continue;
      const red = redactSecrets(rawText);
      redactedCount += red.count;
      const ext = f.kind === "docx" ? "text" : (path.extname(f.path).replace(/^\./, "") || "text");
      const block = `### 文件 ${i + 1}：\`${rel}\`\n\n${formatMarkdownCodeFence(red.text, ext)}\n`;
      const blockBytes = Buffer.byteLength(block, "utf8");
      if (usedBytes + blockBytes > maxTotalBytes) {
        truncatedFiles.push(rel);
        continue;
      }
      parts.push(block);
      usedBytes += blockBytes;
      includedFiles.push(rel);
    }
  }

  const bundlePath = path.join(taskDir, "01_复核差异包.md");
  fs.writeFileSync(bundlePath, parts.join("\n"), "utf8");

  const uploadFiles = [bundlePath, ...directFiles];
  if (uploadFiles.length > 10) {
    warnings.push(`随附上传文件数量达 ${uploadFiles.length} 个（超过建议上限 10 个），网页端可能拒绝或截断，建议精简范围。`);
  }

  return {
    taskDir,
    bundlePath,
    uploadFiles,
    resultFile: path.join(taskDir, "03_双子星成品.md"),
    stats: {
      isGitRepo,
      changedCount,
      diffBytes,
      diffTruncated,
      includedPlan,
      includedReceipt,
      includedTestSummary,
      includedCount: includedFiles.length,
      includedTopFiles: includedFiles.slice(0, 6),
      directCount: directFiles.length,
      skippedCount: skipped.length,
      truncatedCount: truncatedFiles.length,
      redactedCount,
      bundleBytes: fs.existsSync(bundlePath) ? fs.statSync(bundlePath).size : 0,
      warnings
    }
  };
}

export function archiveWebGeminiResult({
  resultFile,
  bundleFile = "",
  cwd,
  title,
  promptText,
  body,
  role = "none",
  verdict = "",
  sessionId = "",
  actualModel,
  actualThinking,
  webSearch,
  keepHistory,
  url,
  elapsedSec,
  packStats,
  channel = "web",
  extractMethod = "",
  qualityReport = null
}) {
  try {
    const isDesktopChannel = channel === "desktop";
    let targetPath = resultFile;
    if (!targetPath) {
      const baseOut = resolveArchiveBaseDir(cwd);
      const dir = path.join(baseOut, `${formatTimestamp()}_${sanitizeSlug(title || promptText)}`);
      fs.mkdirSync(dir, { recursive: true });
      targetPath = path.join(dir, "03_双子星成品.md");
    } else {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    }
    const normRole = normalizeWebGeminiRole(role) || "none";
    const isRefusal = isGenericWebGeminiRefusal(body);
    const resolvedVerdict = isRefusal ? "UNKNOWN" : (verdict || (normRole === "review" ? extractReviewVerdict(body) : "UNKNOWN"));
    const roleInfo = getWebGeminiRoleInfo(normRole);
    const quality = qualityReport || evaluateOutputQuality(body, {
      role: normRole,
      includedFiles: packStats?.includedFiles || packStats?.includedTopFiles || []
    });
    const qualityBadge = quality.status === "PASS"
      ? "PASS（完整通过）"
      : quality.status === "INCOMPLETE"
        ? `INCOMPLETE（疑似截断：${quality.warnings.join("；")}）`
        : quality.status === "REFUSAL"
          ? "REFUSAL（疑似罐头拒答）"
          : `WARN（${quality.warnings.join("；")}）`;
    const meta = [
      `# Gemini 网页免费池直通成品`,
      "",
      ...(normRole !== "none" ? [`- 工作流角色：${roleInfo.name}（${normRole}）`] : []),
      ...(isRefusal ? [`- 异常标记：疑似谷歌网页版短时罐头拒答（已保留此文件，未覆盖 LATEST.json）`] : []),
      ...(resolvedVerdict && resolvedVerdict !== "UNKNOWN" ? [`- 审稿判定：VERDICT: ${resolvedVerdict}`] : []),
      `- 质量门禁：${qualityBadge}`,
      `- 执行通道：${isDesktopChannel ? "官方桌面端 Gemini.app" : "专属浏览器网页版"}${extractMethod ? `（抓取方式：${extractMethod === "native-copy" ? "官方原生 Markdown 复制" : "高精度 DOM 解析"}）` : ""}`,
      `- ${isDesktopChannel ? "实际模型" : "实际网页模型"}：${actualModel || "未知"}`,
      ...(actualThinking ? [`- 思考强度：${actualThinking}`] : []),
      `- 谷歌联网搜索：${isDesktopChannel ? "桌面端无开关，由模型按需自动联网" : (webSearch ? "开启" : "关闭")}`,
      `- ${isDesktopChannel ? "桌面端会话记录" : "网页会话记录"}：${keepHistory ? "保留历史" : "无痕临时对话"}`,
      `- 执行耗时：${elapsedSec} 秒（反重力额度消耗：0）`,
      `- 完成时间：${new Date().toLocaleString("zh-CN", { hour12: false })}`,
      ...(url ? [`- 网页链接：${url}`] : []),
      ...(packStats ? [`- 随附脱敏材料：${packStats.includedCount} 个文本/源码文件（脱敏打码 ${packStats.redactedCount} 处）`] : []),
      "",
      "---",
      "",
      body,
      ""
    ];
    fs.writeFileSync(targetPath, meta.join("\n"), "utf8");
    if (!isRefusal) {
      try {
        updateLatestIndex(cwd, {
          role: normRole,
          title: title || sanitizeSlug(promptText),
          resultFile: targetPath,
          bundleFile,
          url,
          actualLabel: actualModel || "",
          verdict: resolvedVerdict,
          qualityStatus: quality.status,
          charCount: String(body || "").length,
          preview: body,
          sessionId,
          channel
        });
      } catch {
        // Non-fatal if index update fails
      }
    }
    return targetPath;
  } catch {
    return "";
  }
}

