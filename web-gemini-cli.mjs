#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  WEB_GEMINI_ROLES,
  normalizeWebGeminiRole,
  getWebGeminiRoleInfo,
  wrapPromptWithRole,
  packProjectMaterials,
  packReviewMaterials,
  readLatestIndex,
  resolveLatestIndexPath,
  isValidGeminiAppUrl,
  executeWebGeminiDirect,
  normalizeWebGeminiTransport,
  diagnoseWebGeminiEnvironment
} from "./web-gemini-runner.js";
import {
  normalizeWebGeminiModel,
  normalizeWebGeminiThinking,
  getWebGeminiModelInfo,
  getWebGeminiThinkingInfo
} from "./outsource.js";

const CLI_VERSION = "0.8.0";

function printHelp() {
  const text = `web-gemini-cli v${CLI_VERSION} — Gemini 网页免费池后台命令行托管工具（0 消耗 AGY 额度）

用法:
  web-gemini-cli [选项]

常用选项:
  -h, --help                 显示本中文帮助与示例
  -v, --version              显示版本号 (${CLI_VERSION})
  --doctor                   一键体检官方桌面端 Gemini.app、专属浏览器 BrowserOS neo 与排队锁健康状态
  --latest                   读取 --cwd 下的 双子星外包成果/LATEST.json 最新索引摘要（不连浏览器）
  --role <角色>              工作流角色：none | research | plan | review（默认 none）
  --model <模型>             网页模型：carbon | neon | helium | auto（默认 plan/review=carbon，其余=neon；兼容 hydrogen）
  --thinking <强度>          思考强度：low | medium | high（默认 plan/review=high，其余=medium）
  --instruction <文本>       任务需求说明（如与 --instruction-file 同用，以后者为主或拼接）
  --instruction-file <路径>  从文件读取需求；传 "-" 表示从标准输入 (stdin) 读取
  --cwd <目录>               目标项目工作目录（默认当前目录）
  --files <路径1,路径2>      精准打包指定文件（可重复传参，不盲扫全仓）
  --attach-project           附带全项目脱敏材料包
  --git-diff                 强制使用复核差异包模式（git status + git diff + 改动文件 + 规划/回执/测试）
  --test-log <路径或文本>    附带一轮测试或构建输出摘要（文件路径或文本）
  --web-search               开启谷歌联网搜索（research 角色默认开启）
  --no-web-search            关闭谷歌联网搜索
  --keep-history             保留网页对话记录（默认无痕临时对话）
  --continue-url <url|auto>  续聊指定网页链接，或传 auto 自动读取 LATEST.json 中的 lastChatUrl
  --transport <通道>         执行通道：auto | desktop | web（默认 auto：官方桌面端 Gemini.app 优先，不可用时自动回退网页版；
                             desktop 仅桌面端不回退；web 仅 BrowserOS neo 网页版；也可用环境变量 DSH_GEMINI_TRANSPORT 设置）
  --json                     以结构化 JSON 格式输出极简结果摘要
  --dry-run                  仅本地打包、角色包装与参数校验，不连接浏览器（安全自测模式）

防爆窗说明:
  运行过程进度写往 stderr；执行完成后 stdout 仅输出极简结果摘要（路径、判定、约 300 字预览），绝不倾倒全文。

示例:
  web-gemini-cli --role plan --attach-project --instruction "设计缓存层重构方案" --cwd /path/to/repo
  web-gemini-cli --role review --git-diff --test-log ./test.log --instruction "复核本次改动" --cwd /path/to/repo
  web-gemini-cli --role research --instruction "调研 Node 22 原生 sqlite 稳定性" --json
  web-gemini-cli --latest --cwd /path/to/repo --json
`;
  process.stdout.write(text);
}

function makePreview(text, maxChars = 300) {
  const clean = String(text ?? "").replace(/\r\n/g, "\n").replace(/\n{2,}/g, "\n").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…`;
}

function parseCliArgs(argv) {
  const opts = {
    help: false,
    version: false,
    doctor: false,
    latest: false,
    role: "none",
    model: "",
    thinking: "",
    instruction: "",
    instructionFile: "",
    cwd: process.cwd(),
    files: [],
    attachProject: false,
    gitDiff: false,
    testLog: "",
    webSearch: null,
    keepHistory: false,
    continueUrl: "",
    transport: "",
    json: false,
    dryRun: false
  };

  const needValue = (flag, idx) => {
    if (idx + 1 >= argv.length) {
      throw new Error(`参数 ${flag} 缺少取值`);
    }
    return argv[idx + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "-v" || arg === "--version") {
      opts.version = true;
    } else if (arg === "--doctor") {
      opts.doctor = true;
    } else if (arg === "--latest") {
      opts.latest = true;
    } else if (arg === "--role") {
      const val = needValue(arg, i++);
      const r = normalizeWebGeminiRole(val);
      if (!r) throw new Error(`不支持的 --role 值：${val}（可选：${WEB_GEMINI_ROLES.map((x) => x.id).join(" / ")}）`);
      opts.role = r;
    } else if (arg.startsWith("--role=")) {
      const val = arg.slice(7);
      const r = normalizeWebGeminiRole(val);
      if (!r) throw new Error(`不支持的 --role 值：${val}`);
      opts.role = r;
    } else if (arg === "--model") {
      const val = needValue(arg, i++);
      const m = normalizeWebGeminiModel(val);
      if (!m) throw new Error(`不支持的 --model 值：${val}（可选：carbon / neon / hydrogen / auto）`);
      opts.model = m;
    } else if (arg.startsWith("--model=")) {
      const val = arg.slice(8);
      const m = normalizeWebGeminiModel(val);
      if (!m) throw new Error(`不支持的 --model 值：${val}`);
      opts.model = m;
    } else if (arg === "--thinking") {
      const val = needValue(arg, i++);
      const t = normalizeWebGeminiThinking(val);
      if (!t) throw new Error(`不支持的 --thinking 值：${val}（可选：low / medium / high）`);
      opts.thinking = t;
    } else if (arg.startsWith("--thinking=")) {
      const val = arg.slice(11);
      const t = normalizeWebGeminiThinking(val);
      if (!t) throw new Error(`不支持的 --thinking 值：${val}`);
      opts.thinking = t;
    } else if (arg === "--instruction") {
      opts.instruction = needValue(arg, i++);
    } else if (arg.startsWith("--instruction=")) {
      opts.instruction = arg.slice(14);
    } else if (arg === "--instruction-file") {
      opts.instructionFile = needValue(arg, i++);
    } else if (arg.startsWith("--instruction-file=")) {
      opts.instructionFile = arg.slice(19);
    } else if (arg === "--cwd") {
      opts.cwd = path.resolve(needValue(arg, i++));
    } else if (arg.startsWith("--cwd=")) {
      opts.cwd = path.resolve(arg.slice(6));
    } else if (arg === "--files") {
      const val = needValue(arg, i++);
      for (const item of val.split(",")) {
        const clean = item.trim();
        if (clean) opts.files.push(clean);
      }
    } else if (arg.startsWith("--files=")) {
      const val = arg.slice(8);
      for (const item of val.split(",")) {
        const clean = item.trim();
        if (clean) opts.files.push(clean);
      }
    } else if (arg === "--attach-project") {
      opts.attachProject = true;
    } else if (arg === "--git-diff") {
      opts.gitDiff = true;
    } else if (arg === "--test-log") {
      opts.testLog = needValue(arg, i++);
    } else if (arg.startsWith("--test-log=")) {
      opts.testLog = arg.slice(11);
    } else if (arg === "--web-search") {
      opts.webSearch = true;
    } else if (arg === "--no-web-search") {
      opts.webSearch = false;
    } else if (arg === "--transport" || arg.startsWith("--transport=")) {
      const val = arg === "--transport" ? needValue(arg, i++) : arg.slice(12);
      const tr = normalizeWebGeminiTransport(val);
      if (!tr) throw new Error(`不支持的 --transport 值：${val}（可选：auto / desktop / web）`);
      opts.transport = tr;
    } else if (arg === "--keep-history") {
      opts.keepHistory = true;
    } else if (arg === "--continue-url") {
      opts.continueUrl = needValue(arg, i++);
    } else if (arg.startsWith("--continue-url=")) {
      opts.continueUrl = arg.slice(15);
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else {
      throw new Error(`未识别参数：${arg}（可用 --help 查看用法）`);
    }
  }

  return opts;
}

function resolveInstructionText(opts) {
  let fromFile = "";
  if (opts.instructionFile) {
    if (opts.instructionFile === "-") {
      fromFile = fs.readFileSync(0, "utf8");
    } else {
      const abs = path.isAbsolute(opts.instructionFile)
        ? opts.instructionFile
        : path.resolve(opts.cwd, opts.instructionFile);
      if (!fs.existsSync(abs)) {
        throw new Error(`找不到指令文件：${abs}`);
      }
      fromFile = fs.readFileSync(abs, "utf8");
    }
  }
  const inline = String(opts.instruction || "").trim();
  const filePart = String(fromFile || "").trim();
  if (inline && filePart) return `${inline}\n\n${filePart}`;
  return filePart || inline;
}

function resolveTestSummary(rawTestLog, cwd) {
  const s = String(rawTestLog || "").trim();
  if (!s) return "";
  const cand = path.isAbsolute(s) ? s : path.resolve(cwd, s);
  if (fs.existsSync(cand)) {
    try {
      const st = fs.statSync(cand);
      if (st.isFile()) {
        const content = fs.readFileSync(cand, "utf8");
        return content.length > 8000 ? content.slice(content.length - 8000) : content;
      }
    } catch {}
  }
  return s.length > 8000 ? s.slice(s.length - 8000) : s;
}

function resolveRoleDefaults(opts) {
  const role = opts.role || "none";
  const model = opts.model || (role === "plan" || role === "review" ? "carbon" : "neon");
  const thinking = opts.thinking || (role === "plan" || role === "review" ? "high" : "medium");
  const webSearch = opts.webSearch !== null ? opts.webSearch : role === "research";
  return { role, model, thinking, webSearch };
}

function emitResult(payload, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  const lines = [
    `状态: ${payload.status}`,
    ...(payload.role ? [`角色: ${payload.role}`] : []),
    ...(payload.verdict && payload.verdict !== "UNKNOWN" ? [`判定: ${payload.verdict}`] : []),
    ...(payload.actualLabel ? [`模型: ${payload.actualLabel}`] : []),
    ...(payload.elapsedSec !== undefined ? [`耗时: ${payload.elapsedSec}s`] : []),
    ...(payload.charCount !== undefined ? [`字数: ${payload.charCount}`] : []),
    ...(payload.resultFile ? [`成品文件: ${payload.resultFile}`] : []),
    ...(payload.bundleFile ? [`材料包: ${payload.bundleFile}`] : []),
    ...(payload.latestIndex ? [`索引文件: ${payload.latestIndex}`] : []),
    ...(payload.url ? [`网页链接: ${payload.url}`] : []),
    ...(payload.reason ? [`原因: ${payload.reason}`] : []),
    ...(payload.preview ? [`摘要预览: ${payload.preview}`] : [])
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`参数错误：${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.version) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return;
  }

  if (opts.doctor) {
    const report = await diagnoseWebGeminiEnvironment({ cwd: opts.cwd });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      const q = report.queue || {};
      const lines = [
        `Gemini 免费池双通道健康体检（v${CLI_VERSION}）`,
        `- 官方桌面端 Gemini.app: ${report.desktop?.available ? `就绪 (${report.desktop.title || report.desktop.reason})` : `不可用 (${report.desktop?.reason || "未运行"})`}`,
        `- 专属浏览器 BrowserOS neo: ${report.web?.available ? `在线 (${report.web.mcpUrl} · ${report.web.latencyMs}ms · Gemini 标签 ${report.web.geminiTabCount} 个)` : `离线 (${report.web?.reason || "未连接"})`}`,
        `- 同账号排队锁: ${q.busy ? `占用中 (${q.activeLabel || ""})` : (q.cooldownRemainMs > 0 ? `冷却中 (${Math.ceil(q.cooldownRemainMs / 1000)}s)` : "空闲就绪")}`,
        ...(report.recommendations || []).map((r) => `- 建议: ${r}`)
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
    }
    if (!report.ok) process.exit(1);
    return;
  }

  if (opts.latest) {
    const idx = readLatestIndex(opts.cwd);
    const idxPath = resolveLatestIndexPath(opts.cwd);
    if (!idx || !idx.latest) {
      const emptyPayload = {
        status: "empty",
        cwd: opts.cwd,
        latestIndex: idxPath,
        latest: null,
        byRole: null
      };
      emitResult(
        opts.json
          ? emptyPayload
          : { status: "empty", latestIndex: idxPath, reason: "当前目录尚无 LATEST.json 记录" },
        opts.json
      );
      return;
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ status: "ok", cwd: opts.cwd, latestIndex: idxPath, ...idx }, null, 2)}\n`);
      return;
    }
    const l = idx.latest;
    emitResult(
      {
        status: "ok",
        role: l.role,
        verdict: l.verdict,
        actualLabel: l.actualLabel,
        charCount: l.charCount,
        resultFile: l.resultFile,
        latestIndex: idxPath,
        url: l.url || idx.lastChatUrl || "",
        preview: l.preview || ""
      },
      false
    );
    return;
  }

  let promptText = "";
  try {
    promptText = resolveInstructionText(opts);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }

  if (!promptText) {
    process.stderr.write("缺少任务需求：请通过 --instruction 或 --instruction-file 提供提示词。\n");
    process.exit(2);
  }

  const { role, model, thinking, webSearch } = resolveRoleDefaults(opts);
  const testSummary = resolveTestSummary(opts.testLog, opts.cwd);

  let resolvedContinueUrl = "";
  if (opts.continueUrl) {
    if (opts.continueUrl.toLowerCase() === "auto") {
      const idx = readLatestIndex(opts.cwd);
      resolvedContinueUrl = isValidGeminiAppUrl(idx?.lastChatUrl) ? idx.lastChatUrl : "";
      if (!resolvedContinueUrl) {
        process.stderr.write("提示：--continue-url auto 未在 LATEST.json 中找到有效链接，将降级为新开对话。\n");
      }
    } else if (!isValidGeminiAppUrl(opts.continueUrl)) {
      process.stderr.write(`非法的 --continue-url（仅允许 https://gemini.google.com/app/<id>）：${opts.continueUrl}\n`);
      process.exit(2);
    } else {
      resolvedContinueUrl = opts.continueUrl.trim();
    }
  }

  const state = {
    enabled: true,
    role,
    roleInfo: getWebGeminiRoleInfo(role),
    model,
    modelInfo: getWebGeminiModelInfo(model),
    thinking,
    thinkingInfo: getWebGeminiThinkingInfo(thinking),
    webSearch,
    keepHistory: Boolean(opts.keepHistory) || Boolean(resolvedContinueUrl),
    attachProject: Boolean(opts.attachProject),
    continueChat: Boolean(resolvedContinueUrl),
    lastChatUrl: resolvedContinueUrl,
    transport: opts.transport
  };

  if (opts.dryRun) {
    const resolvedFiles = opts.files.map((f) => (path.isAbsolute(f) ? f : path.resolve(opts.cwd, f)));
    const missingFiles = resolvedFiles.filter((f) => !fs.existsSync(f));
    if (missingFiles.length > 0) {
      process.stderr.write(`找不到指定文件：${missingFiles.join(", ")}\n`);
      process.exit(2);
    }

    let packResult = null;
    if (opts.gitDiff || (role === "review" && resolvedFiles.length === 0)) {
      packResult = packReviewMaterials({
        cwd: opts.cwd,
        title: path.basename(opts.cwd || "代码复核"),
        extraFiles: resolvedFiles,
        testSummary
      });
    } else if (resolvedFiles.length > 0) {
      packResult = packProjectMaterials({
        targets: resolvedFiles,
        cwd: opts.cwd,
        title: path.basename(opts.cwd || "指定文件分析")
      });
    } else if (opts.attachProject) {
      packResult = packProjectMaterials({
        targets: [opts.cwd],
        cwd: opts.cwd,
        title: path.basename(opts.cwd || "项目分析")
      });
    }

    const wrappedPrompt = wrapPromptWithRole(promptText, role, {
      hasAttachedMaterials: Boolean(packResult?.uploadFiles?.length)
    });
    const dryPayload = {
      status: "dry-run",
      role,
      model,
      thinking,
      webSearch,
      keepHistory: state.keepHistory,
      continueUrl: resolvedContinueUrl,
      cwd: opts.cwd,
      bundleFile: packResult?.bundlePath || "",
      resultFile: packResult?.resultFile || "",
      latestIndex: resolveLatestIndexPath(opts.cwd),
      uploadFiles: packResult?.uploadFiles || [],
      packStats: packResult?.stats || null,
      preview: makePreview(wrappedPrompt, 300)
    };
    emitResult(dryPayload, opts.json);
    return;
  }

  let finalEvent = null;
  for await (const ev of executeWebGeminiDirect({
    promptText,
    cwd: opts.cwd,
    state,
    files: opts.files,
    includeGitDiff: Boolean(opts.gitDiff),
    testSummary,
    continueUrl: resolvedContinueUrl,
    transport: opts.transport
  })) {
    if (ev.kind === "progress" && ev.text) {
      process.stderr.write(ev.text);
    } else if (ev.kind === "done" || ev.kind === "blocked") {
      finalEvent = ev;
    }
  }

  if (!finalEvent) {
    emitResult({ status: "error", role, reason: "未收到网页执行结果" }, opts.json);
    process.exit(1);
  }

  if (finalEvent.kind === "blocked") {
    emitResult(
      {
        status: "blocked",
        role,
        ...(finalEvent.channel ? { channel: finalEvent.channel } : {}),
        pageId: finalEvent.pageId ?? null,
        url: finalEvent.url || "",
        resultFile: finalEvent.resultFile || "",
        reason: finalEvent.reason || "网页端执行受阻"
      },
      opts.json
    );
    process.exit(1);
  }

  emitResult(
    {
      status: "done",
      role: finalEvent.role || role,
      verdict: finalEvent.verdict || "UNKNOWN",
      qualityStatus: finalEvent.qualityReport?.status || "PASS",
      ...(finalEvent.extractMethod ? { extractMethod: finalEvent.extractMethod } : {}),
      actualLabel: finalEvent.actualLabel || "",
      channel: finalEvent.channel || "web",
      ...(finalEvent.fallbackReason ? { fallbackReason: finalEvent.fallbackReason } : {}),
      elapsedSec: finalEvent.elapsedSec || 0,
      charCount: String(finalEvent.body || "").length,
      resultFile: finalEvent.resultFile || "",
      bundleFile: finalEvent.bundleFile || "",
      latestIndex: finalEvent.latestIndexFile || resolveLatestIndexPath(opts.cwd),
      url: finalEvent.url || "",
      preview: makePreview(finalEvent.body, 300)
    },
    opts.json
  );
}

main().catch((err) => {
  process.stderr.write(`执行异常：${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
