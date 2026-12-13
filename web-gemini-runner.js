// Facade re-exporting modularized Gemini Desktop + Web outsource engine.
export {
  DESKTOP_SAFE_PACK_CHARS,
  DEFAULT_MCP_URL,
  DEFAULT_WEB_GEMINI_COOLDOWN_MS,
  DEFAULT_WEB_GEMINI_REFUSAL_COOLDOWN_MS
} from "./src/outsource/constants.js";

export {
  resolveBrowserOsMcpUrl,
  extractMentionedPaths,
  shouldAttachProjectContext,
  WEB_GEMINI_ROLES,
  normalizeWebGeminiRole,
  getWebGeminiRoleInfo,
  isValidGeminiAppUrl,
  wrapPromptWithRole,
  softenLocalActionPhrasing,
  rewritePromptForRefusalRetry,
  extractReviewVerdict,
  isGenericWebGeminiRefusal,
  sanitizeHistoryForWebGemini,
  formatMarkdownCodeFence,
  redactSecrets
} from "./src/outsource/prompt-and-redact.js";

export {
  extractXlsxText,
  extractPptxText,
  extractPdfText,
  extractDocxText,
  extractWordOrRtfText,
  extractStructuredDocumentText,
  stripHtmlToCleanText,
  packProjectMaterials,
  resolveLatestIndexPath,
  readLatestIndex,
  updateLatestIndex,
  packReviewMaterials,
  archiveWebGeminiResult,
  evaluateOutputQuality
} from "./src/outsource/materials-and-archive.js";

export {
  parseMcpResponseBody,
  extractMarkedJsonFromRunResult,
  BrowserOsMcpClient,
  buildSetupAndSendRunCode,
  buildPollAndExtractRunCode,
  buildClickRetryButtonRunCode,
  buildReloadAndCheckRunCode,
  buildClosePageRunCode,
  cleanExtractedGeminiBody,
  fetchWebGeminiPage,
  parseActualModelLabel,
  doesPickerLineMatchTarget,
  computeSafeStreamDelta,
  computeFinalStreamTail
} from "./src/outsource/browser-mcp.js";

export {
  createWebGeminiSerialQueue,
  WEB_GEMINI_TRANSPORTS,
  normalizeWebGeminiTransport,
  resolveWebGeminiTransport,
  describeWebGeminiChannel,
  getDefaultWebGeminiQueueStatus,
  diagnoseWebGeminiEnvironment,
  executeWebGeminiDirect
} from "./src/outsource/direct-engine.js";
