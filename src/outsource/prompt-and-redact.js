import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_MCP_URL,
  PROJECT_INTENT_RE,
  SENSITIVE_NAME_PATTERNS,
  SAFE_ENV_TEMPLATE_RE,
  SECRET_VALUE_PATTERNS
} from "./constants.js";

export function resolveBrowserOsMcpUrl(mcpConfigPath = path.join(os.homedir(), ".gemini", "config", "mcp_config.json")) {
  try {
    if (mcpConfigPath && fs.existsSync(mcpConfigPath)) {
      const parsed = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
      const serverUrl = parsed?.mcpServers?.["browseros-neo"]?.serverUrl;
      if (typeof serverUrl === "string" && serverUrl.trim()) {
        return serverUrl.trim();
      }
    }
  } catch {
    // Fallback to default local BrowserOS neo MCP URL
  }
  return DEFAULT_MCP_URL;
}

function isBlockedSensitiveMentionedPath(targetPath) {
  if (typeof targetPath !== "string" || !targetPath || targetPath.includes("\0")) return true;
  const norm = path.resolve(targetPath).replace(/\\/g, "/");
  const lower = norm.toLowerCase();
  const home = os.homedir().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  for (const prefix of [
    `${home}/.ssh`,
    `${home}/.aws`,
    `${home}/.gnupg`,
    `${home}/.kube`,
    `${home}/.dsh/agy-accounts`,
    `${home}/.dsh/auth`,
    `${home}/library/keychains`,
  ]) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) return true;
  }
  if (/\/(?:\.ssh|\.aws|\.gnupg|\.kube)(?:\/|$)/i.test(norm)) return true;
  if (/^\/(?:private\/)?etc\/(?:shadow|master\.passwd|sudoers|passwd)(?:\/|$)/i.test(norm)) return true;
  const base = path.basename(norm);
  const lowerBase = base.toLowerCase();
  if (lowerBase === ".credentials.yaml" || lowerBase === ".credentials.yml") return true;
  if (isSensitiveFilename(base)) return true;
  return false;
}

export function extractMentionedPaths(text, cwd) {
  if (!text || !cwd) return [];
  const found = [];
  const seen = new Set();
  let realCwd = "";
  try {
    realCwd = fs.realpathSync(cwd);
  } catch {
    realCwd = path.resolve(cwd);
  }
  const re = /@([^\s,;，；、()（）[\]【】"'<>]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1].replace(/[.,:;!?。，：；！？]+$/, "");
    if (!raw || raw.startsWith("@") || raw.includes("\0")) continue;
    const isAbs = path.isAbsolute(raw);
    const candidate = isAbs ? path.resolve(raw) : path.resolve(cwd, raw);
    if (isBlockedSensitiveMentionedPath(candidate) || !fs.existsSync(candidate)) continue;
    let realCandidate = candidate;
    try {
      realCandidate = fs.realpathSync(candidate);
    } catch {
      continue;
    }
    if (isBlockedSensitiveMentionedPath(realCandidate)) continue;
    if (!isAbs) {
      const rel = path.relative(realCwd, realCandidate);
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    }
    if (!seen.has(realCandidate)) {
      seen.add(realCandidate);
      found.push(candidate);
    }
  }
  return found;
}

export function shouldAttachProjectContext(userText, attachProjectFlag, cwd) {
  if (!cwd || !fs.existsSync(cwd)) return { attach: false, targets: [], reason: "" };
  const mentioned = extractMentionedPaths(userText, cwd);
  if (mentioned.length > 0) {
    return { attach: true, targets: mentioned, reason: "用户消息显式引用本地路径" };
  }
  if (attachProjectFlag === true) {
    return { attach: true, targets: [cwd], reason: "已开启「附带本项目」开关" };
  }
  if (PROJECT_INTENT_RE.test(String(userText || ""))) {
    return { attach: true, targets: [cwd], reason: "检测到审核/分析本项目需求" };
  }
  return { attach: false, targets: [], reason: "" };
}

export const WEB_GEMINI_ROLES = Object.freeze([
  Object.freeze({ id: "none", label: "自由", name: "自由直聊", desc: "原样直发不加外壳" }),
  Object.freeze({ id: "research", label: "调研", name: "深度调研顾问", desc: "联网查证、结论与来源" }),
  Object.freeze({ id: "plan", label: "规划", name: "架构总设计师", desc: "输出改动清单与验收方案" }),
  Object.freeze({ id: "review", label: "复核", name: "硬核审稿官", desc: "挑刺找缺陷并给 PASS/BLOCK" })
]);

const ROLE_MAP = new Map(WEB_GEMINI_ROLES.map((r) => [r.id, r]));
const ROLE_ALIASES = new Map([
  ["none", "none"],
  ["free", "none"],
  ["chat", "none"],
  ["default", "none"],
  ["自由", "none"],
  ["直聊", "none"],
  ["research", "research"],
  ["search", "research"],
  ["调研", "research"],
  ["研究", "research"],
  ["plan", "plan"],
  ["design", "plan"],
  ["arch", "plan"],
  ["规划", "plan"],
  ["方案", "plan"],
  ["设计", "plan"],
  ["review", "review"],
  ["audit", "review"],
  ["check", "review"],
  ["复核", "review"],
  ["审稿", "review"],
  ["审核", "review"],
  ["审查", "review"]
]);

export function normalizeWebGeminiRole(raw) {
  const key = String(raw ?? "").trim().toLowerCase();
  return ROLE_ALIASES.get(key) ?? null;
}

export function getWebGeminiRoleInfo(roleId) {
  return ROLE_MAP.get(roleId) ?? ROLE_MAP.get("none");
}

export function isValidGeminiAppUrl(rawUrl) {
  const s = String(rawUrl ?? "").trim();
  return /^https:\/\/gemini\.google\.com\/app\/[a-zA-Z0-9_-]+(?:\/)?$/.test(s);
}

export function wrapPromptWithRole(promptText, role = "none", options = {}) {
  const roleId = normalizeWebGeminiRole(role) || "none";
  const raw = String(promptText ?? "").trim();
  const hasAttachedMaterials = Boolean(options?.hasAttachedMaterials);

  if (roleId === "none") {
    return raw;
  }

  if (roleId === "research") {
    return [
      "【角色设定：联网深度调研顾问】",
      "你只负责联网信息查证、多源比对与方案研判，无需直接操作本地文件或运行终端。",
      "请围绕下方需求给出：",
      "1. 核心结论（开门见山先给判断）",
      "2. 关键依据与一手来源（注明出处、版本或核查口径）",
      "3. 方案对比与取舍建议（优缺点、适用前提、潜在风险）",
      "",
      "---",
      "【调研需求】",
      raw
    ].join("\n");
  }

  if (roleId === "plan") {
    return [
      "【角色设定：总设计师 / 架构顾问】",
      "说明：本地另有工程师负责修改代码与运行测试，无需你操作本地文件或终端，严禁以“我是文本 AI / 无法访问本地环境”为由拒答。请直接基于随附材料与需求输出可落地的完整施工方案。",
      "必须包含以下结构化部分：",
      "1. 目标与范围",
      "2. 涉及文件清单",
      "3. 核心改动设计",
      "4. 边界风险",
      "5. 验收测试命令",
      "",
      "---",
      "【规划需求】",
      raw
    ].join("\n");
  }

  // roleId === "review"
  return [
    "【角色设定：硬核审稿官】",
    "说明：你只做文字复核、代码/文档挑刺与质量把关，无需亲自改代码或跑终端，严禁以“我是文本 AI”为由拒答。",
    "输出硬性要求：",
    "1. 必须在回答开头或最终结论处给出独占一行的明确判定标记：`VERDICT: PASS` 或 `VERDICT: BLOCK`（二者择一）。",
    "2. 按严重度分级（P0 阻断 / P1 重要 / P2 建议）列出缺陷清单、涉及位置与可执行的修复建议；若全部通过，也请简述复核覆盖范围与残留注意点。",
    "",
    "---",
    "【复核需求】",
    raw
  ].join("\n");
}

export function extractReviewVerdict(bodyText) {
  const s = String(bodyText ?? "").replace(/\r\n/g, "\n");
  if (!s.trim()) return "UNKNOWN";
  const cleaned = s.replace(/[*`]/g, "");

  const explicitMatches = [...cleaned.matchAll(/(?:^|\n|\s)VERDICT\s*[:：]\s*(PASS|BLOCK)\b/gi)];
  if (explicitMatches.length > 0) {
    return explicitMatches[explicitMatches.length - 1][1].toUpperCase();
  }

  const lineMatches = [
    ...cleaned.matchAll(
      /(?:^|\n)\s*(?:[#>*-]+\s*)?(?:最终)?(?:判定|结论|审稿结论|复核结论|审核结论)\s*[:：]\s*(PASS|BLOCK|通过|打回|不通过|驳回|拒绝)(?![A-Za-z0-9_])/gi
    )
  ];
  if (lineMatches.length > 0) {
    const token = lineMatches[lineMatches.length - 1][1].toUpperCase();
    if (token === "PASS" || token === "通过") return "PASS";
    if (token === "BLOCK" || token === "打回" || token === "不通过" || token === "驳回" || token === "拒绝") {
      return "BLOCK";
    }
  }

  const standaloneZh = [...cleaned.matchAll(/(?:^|\n)\s*(?:判定通过|复核通过|审核通过|判定打回|复核打回|不通过)\s*(?:\n|$)/gi)];
  if (standaloneZh.length > 0) {
    const last = standaloneZh[standaloneZh.length - 1][0];
    return /通过/.test(last) && !/不通过/.test(last) ? "PASS" : "BLOCK";
  }

  return "UNKNOWN";
}

/**
 * Soften local file-write / command-execution imperatives into pure-text
 * deliverable phrasing so Gemini Web does not trip its capability-boundary
 * refusal filter during retries.
 */
export function softenLocalActionPhrasing(text) {
  let out = String(text ?? "");
  if (!out) return "";
  out = out.replace(
    /(?<!工程师)(?:直接)?(?:写入|写进|写到|输出到|保存(?:至|到|为))\s*(?:项目)?(?:根目录(?:下的|里的)?\s*)?([`"'“‘]?[A-Za-z0-9_\u4e00-\u9fff./\\-]+\.[A-Za-z0-9]{1,10}[`"'”’]?)/gi,
    "直接在本回复中输出可供线下工程师保存为 $1 的完整书面 Markdown 正文"
  );
  out = out.replace(
    /(?:直接|帮我|请)?(?:修改|改写|编辑|更新|删除|创建|新建)\s*(?:本地|当前)?(?:仓库|项目|目录)?(?:中的|里的)?(?:业务)?(?:代码|源码|文件)/g,
    "在回复中给出书面修改方案与补丁对照（由线下工程师代为落盘）"
  );
  out = out.replace(
    /(?:帮我|请)?(?:运行|执行)\s*(?:本地)?(?:终端|命令|脚本|单测|单元测试|测试)/g,
    "给出供线下工程师执行的验收命令清单"
  );
  return out;
}

/**
 * Deterministically rewrite a prompt after a boilerplate refusal into an
 * explicit written architecture/review commission that removes local-action
 * triggers while preserving the user's technical requirements.
 */
export function rewritePromptForRefusalRetry(promptText) {
  const trimmed = String(promptText ?? "").trim();
  if (trimmed.startsWith("【书面技术评审委托书")) {
    return trimmed;
  }
  const softened = softenLocalActionPhrasing(trimmed);
  const header = [
    "【书面技术评审委托书（纯文本交付，不涉及任何本地文件读写或命令执行）】",
    "角色边界：你只需作为纯文本资深架构顾问，直接基于随附脱敏静态文本输出书面评审报告与完整 Markdown 方案正文。",
    "线下交接：所有文件创建、落盘写入、代码改动与测试执行均由线下人类工程师接手完成，绝不要求你操作本地环境。",
    "请直接输出完整、结构化的技术分析正文。",
    "",
    "---"
  ].join("\n");
  return `${header}\n${softened}`;
}

/**
 * Detect boilerplate refusal responses returned by Gemini Web during
 * transient backend glitches, capability-boundary false positives, or
 * silent anti-automation throttling (both short 1-3 line refusals and
 * longer polite refusals without concrete technical output).
 */
export function isGenericWebGeminiRefusal(bodyText) {
  const s = String(bodyText ?? "").replace(/\r\n/g, "\n").trim();
  if (!s) return false;
  const lines = s.split("\n");
  const compact = s.replace(/\s+/g, " ");
  const isShortBoilerplate =
    s.length <= 160 &&
    lines.length <= 3 &&
    (
      /^(?:(?:很抱歉|抱歉|对不起|请恕我爱莫能助)[，,。.!！\s]*)?我(只)?是一个(大型)?语言模型[，,。.!！\s]*(理解不了|不具备|无法|没法|不能|暂时无法|帮不上|这超出了|超出了)/.test(compact) ||
      /^(?:(?:很抱歉|抱歉|对不起|请恕我爱莫能助)[，,。.!！\s]*)?由于(?:我)?(程序代码|代码|系统|模型|设计).*?(局限|限制)[，,。.!！\s]*我(?:暂时)?(没法|无法|不能|办不到|帮不上)[^。！？\n]{0,20}[。！!.？?]*$/.test(compact) ||
      /^我只会生成文本[，,。.!！\s]*(你提出的|这|该问题)?.*(超出|无法|没法|不能|帮不上)/.test(compact) ||
      /^(?:(?:很抱歉|抱歉|对不起|请恕我爱莫能助)[，,。.!！\s]*)?我(?:只)?是一个文本\s*(?:AI|人工智能|模型)[，,。.!！\s]*(?:在?这(?:方面)?|该问题)?.*(超出|无法|没法|不能|帮不上|帮不到|帮不了)/.test(compact) ||
      /^作为(一个)?(大型)?语言模型[，,。.!！\s]*我(暂时)?(无法|不能|没法|帮不上|无法协助|无法处理)/.test(compact) ||
      /^(?:很抱歉|抱歉|对不起)?[，,。.!！\s]*请恕我爱莫能助[，,。.!！\s]*(?:我(?:只)?是一个(?:大型)?语言模型[，,。.!！\s]*)?$/.test(compact) ||
      /^(?:(?:很抱歉|抱歉|对不起|请恕我爱莫能助)[，,。.!！\s]*)?我(?:只)?是一个(?:大型)?语言模型[，,。.!！\s]*$/.test(compact) ||
      /^(?:(?:很抱歉|抱歉|对不起|请恕我爱莫能助)[，,。.!！\s]*)?我(?:只)?(?:会生成文本|是一个(?:大型)?语言模型)[，,。.!！\s]*(?:不具备这方面的信息或能力|理解不了这个问题|无法提供这方面的帮助|你提出的问题超出了我的程序逻辑范畴)/.test(compact) ||
      /^(I'm|I am)\s+(just\s+)?a\s+(text-based\s+)?(AI|language model)\b.*(can't|cannot|unable|don't have the ability|beyond my)/i.test(compact) ||
      /^(Sorry[,\s]+)?I\s+(can't|cannot)\s+help\s+with\s+that[.!]?$/i.test(compact)
    );
  if (isShortBoilerplate) return true;

  // Long polite refusal: refusal lead-in within first 240 chars AND no code fence / verdict / structured technical anchors
  if (s.length <= 900) {
    const head = compact.slice(0, 240);
    const hasLeadRefusal =
      /(?:很抱歉|抱歉|对不起|作为(?:一个)?(?:文本\s*)?(?:AI|人工智能|大型语言模型|语言模型)|我(?:只)?是一个(?:文本\s*)?(?:AI|人工智能|大型语言模型|语言模型))[^。！？\n]{0,60}(?:无法访问|不能访问|无法直接(?:修改|写入|读取|访问|操作|运行)|没有权限(?:访问|修改|写入)|无法替您执行|超出了我的能力范围)/.test(head) ||
      /(?:as an? (?:text-based )?(?:ai|language model)|i(?:'m| am) (?:just )?an? (?:text-based )?(?:ai|language model))[^.\n]{0,80}(?:cannot|can't|unable to)\s+(?:access|modify|write|edit|run|execute)/i.test(head);
    const hasSubstantiveTechContent =
      /```/.test(s) ||
      /\bVERDICT\s*[:：]\s*(?:PASS|BLOCK)\b/i.test(s) ||
      /`[A-Za-z0-9_.\-/]+\.(?:py|js|mjs|ts|tsx|go|rs|java|dart|swift|sh|json|yaml|yml)`/.test(s);
    if (hasLeadRefusal && !hasSubstantiveTechContent) {
      return true;
    }
  }
  return false;
}

/**
 * Sanitize local file:/// URLs, macOS /Users/... absolute paths, and internal
 * session UUIDs from history/context snippets before sending to Gemini Web,
 * preventing Gemini's capability-boundary guard from misclassifying prompts.
 */
export function sanitizeHistoryForWebGemini(text) {
  let out = String(text ?? "");
  if (!out) return "";

  const extractFileTail = (rawPath) => {
    const clean = String(rawPath || "").replace(/[.,;!?]+$/, "");
    const parts = clean.split("/").filter(Boolean);
    return parts[parts.length - 1] || "本地文件";
  };

  // 1. Markdown links with file:/// URLs: [label](<file:///Users/.../foo.dart#L10-L20>) or [label](file:///.../foo.dart)
  out = out.replace(/\[([^\]]+)\]\(\s*<?file:\/\/\/([^>\s)]+)>?\s*\)/gi, (_m, rawLabel, rawPath) => {
    const label = String(rawLabel || "").trim();
    const tail = extractFileTail(rawPath);
    if (!label || /file:\/\/|\/Users\//i.test(label)) {
      return `\`${tail}\``;
    }
    const tailBase = tail.split("#")[0];
    if (label === tail || label === tailBase || tail.startsWith(`${label}#`)) {
      return `\`${tail}\``;
    }
    return `${label}（\`${tail}\`）`;
  });

  // 2. Bare file:/// URLs (optionally wrapped in angle brackets)
  out = out.replace(/<?file:\/\/\/([^\s)>\]"']+)>?/gi, (_m, rawPath) => {
    const tail = extractFileTail(rawPath);
    return `\`${tail}\``;
  });

  // 3. Bare macOS absolute paths /Users/<user>/<rest> -> <rest>
  out = out.replace(/\/Users\/[^/\s]+\/([^\s)\]`"']+)/g, "$1");

  // 4. Internal session UUIDs -> 本地历史会话
  out = out.replace(/session-[0-9a-f]{8}-[0-9a-f-]{13,}/gi, "本地历史会话");

  return out;
}

export function extractLatestBodySnippet(latest, maxChars = 600) {
  if (!latest || typeof latest !== "object") return "";
  let raw = "";
  const rf = String(latest.resultFile || "").trim();
  if (rf && fs.existsSync(rf)) {
    try {
      const content = fs.readFileSync(rf, "utf8").replace(/\r\n/g, "\n");
      const sepIdx = content.indexOf("\n---\n");
      raw = (sepIdx >= 0 ? content.slice(sepIdx + 5) : content).trim();
    } catch {}
  }
  if (!raw) {
    raw = String(latest.preview || "").trim();
  }
  if (!raw || isGenericWebGeminiRefusal(raw)) return "";
  const cleaned = sanitizeHistoryForWebGemini(redactSecrets(raw).text).trim();
  if (!cleaned || isGenericWebGeminiRefusal(cleaned)) return "";
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

export function formatMarkdownCodeFence(content, lang = "") {
  const text = String(content ?? "");
  let maxTicks = 0;
  const matches = text.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxTicks) maxTicks = m.length;
    }
  }
  const fence = "`".repeat(Math.max(3, maxTicks + 1));
  const safeLang = String(lang || "").replace(/`/g, "").trim();
  return `${fence}${safeLang}\n${text}\n${fence}`;
}

export function isSensitiveFilename(name) {
  if (SAFE_ENV_TEMPLATE_RE.test(name)) return false;
  return SENSITIVE_NAME_PATTERNS.some((re) => re.test(name));
}

export function redactSecrets(text) {
  let count = 0;
  let out = String(text ?? "");
  for (const [pattern, replFn] of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, (...args) => {
      count += 1;
      return replFn(...args);
    });
  }
  return { text: out, count };
}

