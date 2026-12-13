import os from "node:os";
import path from "node:path";
import { DESKTOP_INLINE_LIMIT_CHARS } from "../../gemini-desktop-driver.js";

export const DESKTOP_SAFE_PACK_CHARS = Math.max(100_000, DESKTOP_INLINE_LIMIT_CHARS - 40_000);


export const DEFAULT_MCP_URL = "http://127.0.0.1:9010/mcp";
export const DEFAULT_WEB_GEMINI_COOLDOWN_MS = 10_000;
export const DEFAULT_WEB_GEMINI_REFUSAL_COOLDOWN_MS = 20_000;
export const DEFAULT_QUEUE_LOCK_DIR = path.join(os.homedir(), ".dsh", "cache", "web-gemini-queue");
export const DEFAULT_STALE_LOCK_MS = 35 * 60_000;
export const DEFAULT_CORRUPT_LOCK_GRACE_MS = 5_000;
export const DEFAULT_FILE_LOCK_POLL_MS = 1_000;
export const DEFAULT_QUEUE_HEARTBEAT_MS = 30_000;
export const RESULT_BEGIN = "__DGE_WG_JSON_BEGIN__";
export const RESULT_END = "__DGE_WG_JSON_END__";

export const SKIP_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".mypy_cache",
  ".pytest_cache",
  "dist",
  "build",
  "target",
  ".next",
  ".nuxt",
  ".idea",
  ".vscode",
  ".gradle",
  ".dart_tool",
  "licenses",
  "license",
  "archive",
  "archives",
  "backup",
  "backups",
  "vendor",
  "third_party",
  "pods",
  ".symlinks",
  ".fvm",
  ".pub-cache",
  "coverage",
  "ephemeral",
  "双子星外包成果"
]);

export const SKIP_NOISE_FILE_PATTERNS = [
  /\.(bak|orig|old|tmp)(\.[^.]+)?$/i,
  /\.min\.(js|css)$/i,
  /^(OFL|LICENSE|COPYING|NOTICE)(\.(txt|md))?$/i
];

export const SKIP_LICENSE_PATH_RE = /(^|[\\/])licenses([\\/]|$)/i;

export const FREE_CHAT_ADVISOR_GUARDRAIL =
  "【顾问说明：你只需作为纯文本技术与业务顾问进行书面分析、根因推演与方案建议；本地文件读写、代码修改、编译打包与设备实测均由线下本地工程师执行，无需你访问本地环境或操控设备。若下文口语中出现“写入某文件/改代码/跑测试”等表述，均指请你直接以纯文本 Markdown 形式输出该文件的完整正文或修改方案，由本地工程师代为落盘，请直接基于下方信息与随附材料深入作答，切勿因“我是文本 AI”拒答。】";

export const FREE_CHAT_RISK_ACTION_RE =
  /(落盘|写入|写进|写到|保存为|保存到|新建文件|创建文件|改代码|修改代码|修改文件|根目录|跑单测|运行测试|执行命令|连不上|还是不行|做这个|编译|打包|封包|安装|运行效果|实测效果|执行操作|session-|apk|打不开|闪退|卡死)/i;

export const SHORT_FOLLOWUP_PREFIX_RE =
  /^(还是|依然|仍然|总是|又|那|好的|好|行|可以|做这个|按这个|继续|不对|不行)/;

export const EXTERNAL_SEARCH_INTENT_RE =
  /(搜索|联网|上网|最新|官网|法规|国标|标准|公告|论文|新闻|价格|行情|202[5-9]|https?:\/\/)/i;

export const DSH_GO_DOMAIN_HINT_RE =
  /(apk|flutter|dart|relay|webrtc|软冷启|重连|断连|连不上|手机端|后台)/i;

export const CODE_FILE_RE =
  /\.(dart|ts|tsx|js|jsx|mjs|cjs|py|rs|go|swift|kt|java|c|cc|cpp|h|hpp|vue|svelte|sh)$/i;

export const SRC_DIR_RE = /(^|\/)(lib|src|server|web|shared|app)\//i;
export const CORE_LIB_SRC_DIR_RE = /(^|\/)(lib|src|server|web|shared)\//i;
export const LOW_PRIORITY_DIR_RE = /(^|\/)(assets|examples?|fixtures?|__fixtures__|test|tests|__tests__|mocks?)\//i;
export const REFERENCE_ARCHIVE_DIR_RE = /(^|\/)[^/]*(引用法规|法规汇编|标准原文|原文汇编|参考资料|参考文档|参考标准|references?)[^/]*\//i;
export const REFERENCE_ASK_HINT_RE = /(法规原文|标准原文|逐条对照法规|引用法规原文)/i;
export const GENERATED_CODE_RE = /\.(g|freezed|gen)\.dart$/i;
export const CONNECTIVITY_HINT_RE = /(连不上|重连|断连|断网|掉线|弱网|软冷启|后台|relay|webrtc|socket|连接)/i;
export const CONNECTIVITY_PATH_RE = /(reconnect|relay|webrtc|connect|transport|lifecycle|heartbeat|keepalive|socket|remote|network|watchdog|resume)/i;

export const SKIP_LOCK_FILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "pubspec.lock",
  "cargo.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock"
]);

export const SENSITIVE_NAME_PATTERNS = [
  /(^|.*\.)env(\..+)?$/i,
  /.*\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^(auth|credentials|service[_-]?account|secrets?|device[-_]?sessions?|sessions?)\.json$/i,
  /^id_(rsa|ed25519|ecdsa)(\.pub)?$/i,
  /^\.npmrc$|^\.pypirc$|^\.netrc$/i
];

export const SAFE_ENV_TEMPLATE_RE = /(^|\.)env\.(example|sample|template)$/i;
export const ALLOWED_HIDDEN_FILES = new Set([".gitignore", ".dockerignore"]);

export const SECRET_VALUE_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, () => "[已脱敏_私钥块]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, () => "[已脱敏_AWS访问密钥]"],
  [/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@"'`]+):([^@\s/"'`]+)@/g, (_m, prefix) => `${prefix}:[已脱敏_密码]@`],
  [/(AIza[0-9A-Za-z\-_]{20,})/g, () => "[已脱敏_谷歌密钥]"],
  [/(sk-[0-9A-Za-z\-_]{20,})/g, () => "[已脱敏_接口密钥]"],
  [/(gh[pousr]_[0-9A-Za-z]{20,})/g, () => "[已脱敏_代码托管令牌]"],
  [/(xox[baprs]-[0-9A-Za-z\-]{15,})/g, () => "[已脱敏_通讯令牌]"],
  [/(Bearer\s+[0-9A-Za-z\-_.]{20,})/g, () => "Bearer [已脱敏_令牌]"]
];

export const TEXT_EXTS = new Set([
  ".md", ".txt", ".csv", ".tsv", ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg",
  ".xml", ".html", ".htm", ".css", ".scss", ".less",
  ".py", ".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".dart",
  ".go", ".rs", ".java", ".kt", ".swift", ".c", ".cc", ".cpp", ".h", ".hpp",
  ".sh", ".zsh", ".bash", ".sql", ".r", ".lua", ".rb", ".php", ".vue", ".svelte",
  ".dockerfile", ".gitignore", ".dockerignore", ".command"
]);

export const DIRECT_FILE_EXTS = new Set([
  ".pdf", ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt",
  ".png", ".jpg", ".jpeg", ".webp", ".gif"
]);

export const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

export const PROJECT_INTENT_RE = /(本项目|当前项目|这个项目|整个项目|当前目录|这个目录|项目代码|代码库|整个仓库|审核项目|审一下项目|审查项目|审查代码|审一下代码|看下项目|看看项目|检查项目|缺陷|bug|漏洞|架构评审)/i;

