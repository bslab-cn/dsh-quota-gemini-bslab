import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MD_PAGE_CHARS = 10_000;
const MD_MAX_SCAN_FILES = 60;
const MD_MAX_FILE_BYTES = 4 * 1024 * 1024;
const MD_ALLOWED_EXT_RE = /\.(?:md|markdown)$/i;

function isBlockedSensitiveMdPath(targetPath) {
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

  for (const exact of [
    `${home}/.dsh/.credentials.yaml`,
    `${home}/.dsh/.credentials.yml`,
    `${home}/.gemini/oauth_creds.json`,
    `${home}/.gemini/google_accounts.json`,
    `${home}/.docker/config.json`,
    `${home}/.npmrc`,
    `${home}/.pypirc`,
    `${home}/.netrc`,
    `${home}/.git-credentials`,
  ]) {
    if (lower === exact) return true;
  }

  if (/\/(?:\.ssh|\.aws|\.gnupg|\.kube)(?:\/|$)/i.test(norm)) return true;
  if (/^\/(?:private\/)?etc\/(?:shadow|master\.passwd|sudoers|passwd)(?:\/|$)/i.test(norm)) return true;
  if (/^\/(?:proc|dev)(?:\/|$)/i.test(norm)) return true;

  const base = path.basename(norm).toLowerCase();
  if (base === ".credentials.yaml" || base === ".credentials.yml") return true;
  if ((base === ".env" || base.startsWith(".env.")) && !/^\.env\.(?:example|sample|template|dist)$/i.test(base)) {
    return true;
  }
  if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.pub)?$/i.test(base)) return true;
  if (/\.(?:pem|key|p12|pfx)$/i.test(base)) return true;
  return false;
}

export function collectMarkdownFiles(roots, maxFiles = MD_MAX_SCAN_FILES) {
  const results = [];
  const seen = new Set();
  const ignoreDirs = new Set(["node_modules", ".git", ".next", "dist", "build", ".venv", "__pycache__", ".ssh", ".aws", ".gnupg", ".kube"]);

  function walk(dir, depth) {
    if (depth > 3 || results.length >= maxFiles * 2) return;
    if (isBlockedSensitiveMdPath(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") && ent.name !== ".dsh") continue;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (isBlockedSensitiveMdPath(full)) continue;
      if (ent.isDirectory()) {
        if (!ignoreDirs.has(ent.name)) walk(full, depth + 1);
      } else if (ent.isFile() && MD_ALLOWED_EXT_RE.test(ent.name)) {
        let real = full;
        try {
          real = fs.realpathSync(full);
        } catch {
          continue;
        }
        if (isBlockedSensitiveMdPath(real) || !MD_ALLOWED_EXT_RE.test(real)) continue;
        if (seen.has(real)) continue;
        seen.add(real);
        try {
          const st = fs.statSync(real);
          if (st.size > MD_MAX_FILE_BYTES) continue;
          results.push({
            path: full,
            name: ent.name,
            mtimeMs: st.mtimeMs,
            size: st.size
          });
        } catch {}
      }
    }
  }

  for (const r of roots) {
    if (typeof r === "string" && r.trim() && !r.includes("\0") && fs.existsSync(r)) {
      walk(path.resolve(r), 0);
    }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, maxFiles);
}

function isPathInsideRoots(targetPath, roots) {
  if (typeof targetPath !== "string" || !targetPath || targetPath.includes("\0")) return false;
  if (isBlockedSensitiveMdPath(targetPath)) return false;
  let resolvedTarget;
  try {
    resolvedTarget = fs.realpathSync(targetPath);
  } catch {
    return false;
  }
  if (isBlockedSensitiveMdPath(resolvedTarget)) return false;
  if (!MD_ALLOWED_EXT_RE.test(targetPath) || !MD_ALLOWED_EXT_RE.test(resolvedTarget)) {
    return false;
  }
  for (const r of roots) {
    if (!r || typeof r !== "string" || r.includes("\0")) continue;
    let resolvedRoot;
    try {
      resolvedRoot = fs.realpathSync(r);
    } catch {
      resolvedRoot = path.resolve(r);
    }
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

export function handleMdCommand(rawInput, roots, state) {
  if (typeof rawInput === "string" && rawInput.includes("\0")) {
    return { kind: "error", text: "路径包含非法空字节，已拒绝访问。" };
  }
  const trimmed = String(rawInput || "").trim();
  const tokens = trimmed ? trimmed.split(/\s+/) : [];
  const isNumberSelection = /^(?:toc\s+)?\d+(?:\s|$)/i.test(trimmed);
  const sessionKey = String(state.mdSessionKey || "default");
  const rootKey = roots.map((r) => path.resolve(String(r))).join("\0");
  if (!(state.lastMdLists instanceof Map)) state.lastMdLists = new Map();
  const listKey = `${sessionKey}\0${rootKey}`;
  // Keep the list snapshot for follow-up pagination/TOC calls so sorting
  // changes cannot silently point the same number at a different document.
  const files = isNumberSelection && Array.isArray(state.lastMdLists.get(listKey))
    ? state.lastMdLists.get(listKey)
    : collectMarkdownFiles(roots);
  if (!isNumberSelection || !Array.isArray(state.lastMdLists.get(listKey))) state.lastMdLists.set(listKey, files);
  state.lastMdList = files;

  if (tokens.length === 0 || tokens[0].toLowerCase() === "list") {
    if (files.length === 0) {
      return {
        kind: "success",
        text: `未在当前授权目录中找到 Markdown (.md) 文件。\n已扫描目录：\n${roots.map((r) => `- \`${r}\``).join("\n")}`
      };
    }
    const lines = [
      `### 可直接打开的 Markdown 文档（共 ${files.length} 份，按最近修改排序）`,
      `输入 \`/md 编号\` 即可直接排版阅读（例如 \`/md 1\`），大文件可用 \`/md 1 p2\` 翻页，\`/md toc 1\` 看目录：\n`
    ];
    files.slice(0, 20).forEach((f, idx) => {
      const kb = Math.max(1, Math.round(f.size / 1024));
      lines.push(`${idx + 1}. **${f.name}**（${kb} KB）— \`${f.path}\``);
    });
    return { kind: "success", text: lines.join("\n") };
  }

  let tocMode = false;
  let page = 1;
  const filtered = [];
  for (const tok of tokens) {
    if (tok.toLowerCase() === "toc") {
      tocMode = true;
    } else if (/^p(\d+)$/i.test(tok)) {
      page = Math.max(1, Number(tok.slice(1)));
    } else {
      filtered.push(tok);
    }
  }

  const query = filtered.join(" ").trim();
  let targetFile = null;

  if (/^\d+$/.test(query)) {
    const idx = Number(query) - 1;
    targetFile = files[idx] ?? null;
  } else if (query) {
    const candidate = path.isAbsolute(query) ? path.resolve(query) : path.resolve(roots[0] || process.cwd(), query);
    if (
      MD_ALLOWED_EXT_RE.test(candidate) &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile() &&
      isPathInsideRoots(candidate, roots)
    ) {
      targetFile = { path: candidate, name: path.basename(candidate) };
    } else {
      const low = query.toLowerCase();
      targetFile = files.find((f) => f.name.toLowerCase() === low)
        ?? files.find((f) => f.name.toLowerCase().includes(low))
        ?? files.find((f) => f.path.toLowerCase().includes(low))
        ?? null;
    }
  }

  if (!targetFile) {
    return {
      kind: "error",
      text: `未找到或无权访问匹配的 Markdown (.md/.markdown) 文件：\`${query}\`。\n请先发送 \`/md\` 查看可用文档编号。`
    };
  }

  let realTargetPath;
  try {
    realTargetPath = fs.realpathSync(targetFile.path);
  } catch {
    return { kind: "error", text: "无法解析目标 Markdown 文件真实路径。" };
  }
  if (!isPathInsideRoots(realTargetPath, roots)) {
    return { kind: "error", text: "拒绝访问授权目录之外或非 Markdown 文件。" };
  }

  let content;
  try {
    const st = fs.statSync(realTargetPath);
    if (!st.isFile() || st.size > MD_MAX_FILE_BYTES) {
      return { kind: "error", text: `Markdown 文件过大（上限 ${Math.round(MD_MAX_FILE_BYTES / (1024 * 1024))}MB）或不是普通文件。` };
    }
    content = fs.readFileSync(realTargetPath, "utf8");
  } catch {
    return { kind: "error", text: "读取文件失败。" };
  }

  if (tocMode) {
    const headings = content
      .split(/\r?\n/)
      .filter((line) => /^#{1,6}\s+/.test(line.trim()))
      .map((line) => line.trim());
    return {
      kind: "success",
      text: headings.length > 0
        ? `### 目录：${targetFile.name}\n\n${headings.join("\n")}`
        : `**${targetFile.name}** 中未检测到 Markdown 标题。`
    };
  }

  const totalPages = Math.max(1, Math.ceil(content.length / MD_PAGE_CHARS));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * MD_PAGE_CHARS;
  const slice = content.slice(start, start + MD_PAGE_CHARS);
  const header = `> **${targetFile.name}**（第 ${safePage}/${totalPages} 页 · 路径：\`${targetFile.path}\`）\n\n`;
  const footer = safePage < totalPages
    ? `\n\n---\n*还有后续内容，发送 \`/md ${query} p${safePage + 1}\` 查看下一页。*`
    : "";
  return { kind: "success", text: `${header}${slice}${footer}` };
}
