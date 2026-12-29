#!/usr/bin/env node
'use strict';

const { clientError, cooldownSeconds, rateLimitFields } = require('./src/client-error');
const { hasPrivateUpstreamDetails, publicUpstreamMessage } = require('./src/agy-upstream-error');

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { AgyError, AgyWorker, getVersion, listModels, resolveAgyCommand } = require('./src/agy-worker');
const { AccountPool } = require('./src/account-pool');
const { endStream } = require('./src/sse-writer');
const {
  beginSse,
  createAnthropicTextEmitter,
  createChatTextEmitter,
  createResponsesTextEmitter,
  emitAnthropicStream,
  emitAnthropicStreamError,
  emitChatStream,
  emitResponsesStream,
  sendSse,
  textStreamingAllowed
} = require('./src/sse-emitters');
const {
  ARGON_MODEL,
  createCatalogHelpers,
  displayModels,
  featuredModels,
  preferredFastModel: selectPreferredFastModel
} = require('./src/client-catalogs');
const { DEFAULT_IMAGE_MODEL, imageModelName } = require('./src/image-model-config');
const { estimateAnthropicInputTokens } = require('./src/token-estimate');
const { parseMultipart } = require('./src/multipart');
const { isConversionError } = require('./src/conversion-errors');
const { withAsyncSchemaBoundary } = require('./src/schema-contract');
const { pipeline } = require('node:stream/promises');
const { ByteBudget } = require('./src/resource-budget');
const { MediaAdmission, hasMedia } = require('./src/media-admission');
const { AdmissionError, Semaphore, executionSlots, MAX_CONCURRENCY, MAX_QUEUE } = require('./src/admission-control');
const { gracefulShutdown } = require('./src/graceful-shutdown');
const { ProxyManager } = require('./src/proxy-manager');
const { AccountStore } = require('./src/account-store');
const { imageArtifact, imageArtifacts, internalImageToolResult } = require('./src/artifacts');
const { handleAdminRequest, readAdminToken } = require('./src/admin-api');
const { AdminOAuth } = require('./src/admin-oauth');
const { KeyStore } = require('./src/key-store');
const keyContext = require('./src/key-context');
const { RequestLog, requestContext, runRequestLog } = require('./src/request-log');
const { ModelSettings } = require('./src/model-settings');
const { DiagnosticLog } = require('./src/diagnostic-log');
const { DirectAntigravityProvider, DirectProviderError } = require('./src/direct-provider');
const { requestedReasoningLevel } = require('./src/antigravity-model-config');
const { closeNativeTransport } = require('./src/agy-native-transport');
const { imageReferencePaths } = require('./src/agy-image-references');
const { nativeImageToolResponse } = require('./src/agy-tool-results');
const { LocalAccountImporter } = require('./src/local-account-importer');
const { MediaStore, MultimediaError, mediaParts, normalizeMime, imageFileExtension } = require('./src/multimedia');
const { OAuthFlow } = require('./src/oauth-flow');
const { ProviderRouter, ProviderRouterError } = require('./src/provider-router');
const { QuotaManager } = require('./src/quota-manager');
const { acquireDirectoryGuard } = require('./src/agy-file-lease');
const { manageService } = require('./src/service-manager');
const { publicModels, isUnlistedOfficialModel } = require('./src/model-visibility');
const { TerminalConsole, dashboard: renderUsageSummary } = require('./src/terminal-console');
const { UsageStore } = require('./src/usage-store');
const { SessionManager, SessionIdentityError, credentialScope, responseScope } = require('./src/session-manager');
const { version: GATEWAY_VERSION } = require('./package.json');
const {
  GatewayError,
  anthropicResponse,
  buildPrompt,
  chatResponse,
  finalizeModelResult, finalizeModelResultAsync, normalizeAnthropicAsync, normalizeChatAsync, normalizeResponsesAsync,
  normalizeAnthropic,
  normalizeChat,
  normalizeResponses,
  NATIVE_IMAGE_TOOL_NAME, upstreamTermination,
  prepareNativeMultimodal,
  responsesResponse,
  toolNarrationEnabled
} = require('./src/protocol');

const RUNTIME_USER = typeof process.getuid === 'function'
  ? String(process.getuid())
  : os.userInfo().username.replace(/[^A-Za-z0-9._-]/g, '_');
const RUNTIME = path.resolve(
  process.env.ANTIGRAVITY_GATEWAY_RUNTIME_DIR
    || path.join(os.tmpdir(), `antigravity-gateway-${RUNTIME_USER}`)
);
const CONFIG_DIR = path.resolve(
  process.env.ANTIGRAVITY_GATEWAY_CONFIG_DIR
    || path.join(os.homedir(), '.antigravity-gateway')
);
const RESPONSES_FAILURE = Symbol('responsesFailure');
const ANTHROPIC_FAILURE = Symbol('anthropicFailure');

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (['-h', '--help', '-help'].includes(arg)) result.help = true;
    else if (['-v', '--version'].includes(arg)) result.version = true;
    else if (['-p', '--port'].includes(arg)) result.port = argv[++index];
    else if (['-H', '--host'].includes(arg)) result.host = argv[++index];
    else if (arg === '--agy-path') result.agyPath = argv[++index];
    else if (['-m', '--model'].includes(arg)) result.model = argv[++index];
    else if (arg === '--codex-catalog-path') result.codexCatalogPath = true;
    else if (arg === '--claude-config-path') result.claudeConfigPath = true;
    else if (arg === '--claude-config') result.claudeConfig = true;
    else if (arg === '--models') result.models = true;
    else if (arg === '--diagnose-request') result.diagnoseRequest = argv[++index] || '';
    else if (arg === '--protocol') result.protocol = argv[++index] || '';
    else if (arg === 'stats' || arg === '--stats') result.stats = true;
    else if (arg === 'service') {
      result.serviceRequested = true;
      result.serviceAction = argv[++index] || '';
    }
    else if (require.main === module) throw new Error(`未知选项: ${arg}`);
  }
  return result;
}

const CLI_ARGS = parseArgs(process.argv.slice(2));
const HOST = CLI_ARGS.host || process.env.ANTIGRAVITY_GATEWAY_HOST || '127.0.0.1';
const PORT = Number(CLI_ARGS.port || process.env.ANTIGRAVITY_GATEWAY_PORT || 9897);
const AGY_PATH = resolveAgyCommand(CLI_ARGS.agyPath || process.env.ANTIGRAVITY_CLI_PATH);
const AGY_PREFIX_ARGS = (() => {
  try {
    const value = JSON.parse(process.env.ANTIGRAVITY_CLI_PREFIX_ARGS || '[]');
    return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : [];
  } catch { return []; }
})();
const DEFAULT_MODEL = CLI_ARGS.model || process.env.ANTIGRAVITY_DEFAULT_MODEL || 'gemini-3.8-flash-high';
const FAST_MODEL = String(process.env.ANTIGRAVITY_FAST_MODEL || '').trim();
const API_KEY = process.env.ANTIGRAVITY_GATEWAY_API_KEY || '';
// The admin API is inert unless a token file exists. It is loopback-only and
// intentionally separate from the client API key so the data plane can keep
// running without a management service.
const ADMIN_TOKEN = readAdminToken();
const GATEWAY_STARTED_AT = new Date().toISOString();
// These are transport/memory guards measured in bytes, not model context
// windows measured in tokens. Keep them comfortably above Gemini 3.8 Flash's
// 1,048,576-token input window and let Cloud Code perform the authoritative
// token accounting.
const REQUEST_LIMIT = Number(process.env.ANTIGRAVITY_GATEWAY_BODY_LIMIT || 64 * 1024 * 1024);
const REQUEST_TIMEOUT = Number(process.env.ANTIGRAVITY_GATEWAY_TIMEOUT_MS || 300000);
const PROMPT_BYTE_LIMIT = Number(
  process.env.ANTIGRAVITY_GATEWAY_PROMPT_BYTE_LIMIT
  || process.env.ANTIGRAVITY_GATEWAY_CONTEXT_LIMIT
  || 64 * 1024 * 1024
);
const TRANSPORT = String(process.env.ANTIGRAVITY_GATEWAY_TRANSPORT || 'direct').trim().toLowerCase();
const MODEL_CACHE_MS = 60000;
function readKeyPepper() {
  const inline = String(process.env.AGY_KEY_PEPPER || '').trim();
  if (inline) return inline;
  try {
    return fs.readFileSync(process.env.AGY_KEY_PEPPER_FILE || '/etc/agy-manager/key-pepper', 'utf8').trim();
  } catch {
    return '';
  }
}
// 先取得目录守护，再初始化可能清理或落盘状态的账号池。
function initializeGateway(directoryGuard = null) {
if (require.main === module) {
  if (CLI_ARGS.help) { printHelp(); return; }
  if (CLI_ARGS.version) { console.log(GATEWAY_VERSION); return; }
  if (CLI_ARGS.codexCatalogPath || CLI_ARGS.claudeConfigPath) {
    const catalogs = createCatalogHelpers({ configDir: CONFIG_DIR });
    console.log(CLI_ARGS.codexCatalogPath ? catalogs.codexCatalogPath() : catalogs.claudeConfigPath());
    return;
  }
  if (CLI_ARGS.diagnoseRequest) {
    try {
      const { diagnoseRequestFile } = require('./src/client-compat-diagnose');
      const report = diagnoseRequestFile(CLI_ARGS.diagnoseRequest, {
        protocol: CLI_ARGS.protocol || '',
        model: CLI_ARGS.model || ''
      });
      console.log(JSON.stringify(report, null, 2));
    } catch (error) {
      console.error(`[Antigravity Gateway Error] 请求诊断失败：${error.message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (CLI_ARGS.stats) {
    const store = new AccountStore({ configDir: CONFIG_DIR, readOnly: true });
    const pool = new AccountPool({ store, proxyManager: new ProxyManager({ configDir: CONFIG_DIR }), providerFactory: () => ({}) });
    const quota = new QuotaManager({ configDir: CONFIG_DIR, accountPool: pool });
    console.log(renderUsageSummary(new UsageStore({ configDir: CONFIG_DIR }), pool, quota));
    return;
  }
  if (CLI_ARGS.serviceRequested) {
    void manageService(CLI_ARGS.serviceAction, {
      configDir: CONFIG_DIR,
      gatewayFile: __filename
    }).then((message) => console.log(message)).catch((error) => {
      const details = error.details ? `\n${error.details}` : '';
      console.error(`[Antigravity Gateway Error] ${error.message}${details}`);
      process.exitCode = 1;
    });
    return;
  }
}
const KEY_STORE = new KeyStore({
  configDir: CONFIG_DIR, pepper: readKeyPepper(), multiKey: process.env.AGY_MULTI_KEY === '1'
});
const DIAGNOSTIC_LOG = new DiagnosticLog({ directory: path.join(CONFIG_DIR, 'logs') });
let diagnosticsEnabled = false;
const diagnosticReporter = (event, fields) => {
  if (diagnosticsEnabled) DIAGNOSTIC_LOG.write(event, fields);
};
const DIRECT_PROVIDER = new DirectAntigravityProvider({ diagnosticReporter });
DIRECT_PROVIDER.localAuth.agyPath = AGY_PATH;
const ACCOUNT_STORE = new AccountStore({ configDir: CONFIG_DIR });
const USAGE_STORE = new UsageStore({ configDir: CONFIG_DIR, onSaveError: (error) => gatewayWarn(`[Antigravity Gateway] 用量保存失败，将重试 (${error.code})`) });
const ACCOUNT_LABELS = new (require('./src/account-labels').AccountLabels)({ configDir: CONFIG_DIR });
const MODEL_SETTINGS = new ModelSettings({ configDir: CONFIG_DIR });
USAGE_STORE.onClientRequest = () => KEY_STORE.recordRequest();
const REQUEST_LOG = new RequestLog({
  configDir: CONFIG_DIR,
  retentionDays: Number(process.env.AGY_LOG_RETENTION_DAYS || 30),
  maxBytes: Number(process.env.AGY_LOG_MAX_BYTES || 500 * 1024 * 1024)
});
USAGE_STORE.onRecord = (event) => {
  KEY_STORE.recordUsage(event);
  const log = requestContext();
  if (log) {
    if (event.model) log.model ||= event.model;
    if (event.accountId) log.account = event.accountId;
    if (event.usage?.total_tokens) {
      log.usage ||= {};
      for (const field of ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens']) {
        log.usage[field] = (log.usage[field] || 0) + (Number(event.usage[field]) || 0);
      }
    }
  }
};
const PROXY_MANAGER = new ProxyManager({ configDir: CONFIG_DIR, directoryGuard });

const ACCOUNT_POOL = new AccountPool({
  proxyManager: PROXY_MANAGER,
  store: ACCOUNT_STORE,
  fallbackProvider: DIRECT_PROVIDER,
  usageStore: USAGE_STORE,
  agyPath: AGY_PATH,
  diagnosticReporter
});
const QUOTA_MANAGER = new QuotaManager({ configDir: CONFIG_DIR, accountPool: ACCOUNT_POOL });
ACCOUNT_POOL.quotaManager = QUOTA_MANAGER;
const OAUTH_FLOW = new OAuthFlow({ agyPath: AGY_PATH });
// The management console gets its own flow so a browser-side add never
// interferes with the foreground terminal's `add` command.
const ADMIN_OAUTH = new AdminOAuth({
  flowFactory: ({ fetchImpl }) => new OAuthFlow({ agyPath: AGY_PATH, fetchImpl, openBrowserImpl: async () => false }),
  accountStore: ACCOUNT_STORE,
  accountPool: ACCOUNT_POOL,
  quotaManager: QUOTA_MANAGER,
  proxyManager: PROXY_MANAGER
});
const PROVIDER_ROUTER = new ProviderRouter({
  cloudcodePool: ACCOUNT_POOL
});
const LOCAL_ACCOUNT_IMPORTER = new LocalAccountImporter({
  provider: DIRECT_PROVIDER,
  store: ACCOUNT_STORE,
  accountPool: ACCOUNT_POOL
});
const MEDIA_STORE = new MediaStore({ directory: path.join(CONFIG_DIR, 'media') });
const SESSION_MANAGER = new SessionManager();
let TERMINAL = null;
let diagnosticHeartbeat = null;

function gatewayLog(message) { return TERMINAL ? TERMINAL.log(message) : console.log(message); }
function gatewayWarn(message) { return TERMINAL ? TERMINAL.log(message, 'warn') : console.warn(message); }
function gatewayError(message) { return TERMINAL ? TERMINAL.log(message, 'error') : console.error(message); }

function startDiagnosticHeartbeat() {
  if (diagnosticHeartbeat) return;
  let previous = Date.now();
  diagnosticHeartbeat = setInterval(() => {
    const now = Date.now();
    const gapMs = now - previous;
    if (gapMs > 90_000) diagnosticReporter('runtime_gap_detected', {
      gapMs,
      previousAt: new Date(previous).toISOString(),
      resumedAt: new Date(now).toISOString(),
      likelySleepOrSuspend: true
    });
    previous = now;
  }, 30_000);
  diagnosticHeartbeat.unref?.();
}

function stopDiagnosticHeartbeat() {
  if (diagnosticHeartbeat) clearInterval(diagnosticHeartbeat);
  diagnosticHeartbeat = null;
}

const activeWorkers = new Set();
const activeControllers = new Set();
const activeRequests = new Set();
let modelCache = { at: 0, attemptedAt: 0, models: [], error: null };
let modelRefresh;
let cloudcodeModelCache = { at: 0, models: [] };
let versionCache = null;

const requestSlots = executionSlots;
// Admit uploads before allocating/normalizing complete request bodies.
const uploadSlots = new Semaphore(MAX_CONCURRENCY, MAX_QUEUE);
const mediaAdmission = new MediaAdmission();
const mediaSlots = mediaAdmission.slots;
const imageSlots = new Semaphore(Math.max(1, Number(process.env.ANTIGRAVITY_GATEWAY_IMAGE_CONCURRENCY || 4)), MAX_QUEUE);
const resolvedMediaBudget = mediaAdmission.bytes;
const bodyBudget = new ByteBudget(Number(process.env.ANTIGRAVITY_GATEWAY_REQUEST_MEMORY_BYTES || 384 * 1024 * 1024));
const bodyReservations = new WeakMap();

function concurrencySnapshot() {
  const snapshot = pool => ({ active: pool.active, limit: pool.limit, queued: pool.waiters.length });
  return {
    requests: executionSlots.snapshot(), media: snapshot(mediaSlots), images: snapshot(imageSlots),
    memory: { body: { used: bodyBudget.used, limit: bodyBudget.limit }, resolvedMedia: { used: resolvedMediaBudget.used, limit: resolvedMediaBudget.limit } }
  };
}

function isLoopbackHost(host) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host).toLowerCase());
}


function requestBaseUrl(req) {
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const protocol = forwarded === 'https' ? 'https' : req.socket?.encrypted ? 'https' : 'http';
  return `${protocol}://${req.headers.host || `${HOST}:${PORT}`}`;
}

function configuredAliases() {
  let envAliases = {};
  try {
    const value = JSON.parse(process.env.ANTIGRAVITY_MODEL_ALIASES || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      envAliases = Object.fromEntries(Object.entries(value).filter(([source, target]) => source && typeof target === 'string' && target.trim()));
    }
  } catch { /* invalid env aliases are ignored */ }
  return { ...envAliases, ...MODEL_SETTINGS.aliases() };
}

function usesDirectTransport() {
  if (TRANSPORT === 'direct') return true;
  if (TRANSPORT === 'agy') return false;
  return DIRECT_PROVIDER.isConfigured();
}

function directAuthDescription() {
  if (ACCOUNT_POOL.hasManagedAccounts()) return `gateway account pool（${ACCOUNT_POOL.status().length} 个本地账号）`;
  const secureStore = process.platform === 'darwin'
    ? 'macOS Keychain / '
    : process.platform === 'linux'
      ? 'Linux Secret Service / '
      : process.platform === 'win32'
        ? 'Windows Credential Manager / '
        : '';
  if (DIRECT_PROVIDER.localAuth?.isConfigured?.()) return `${secureStore}local agy session（只读；刷新结果仅保存在内存）`;
  if (DIRECT_PROVIDER.isConfigured()) return 'explicit OAuth env/auth file (manual fallback)';
  return 'unavailable';
}

function hideUnlistedOfficialModelsEnabled() {
  return Boolean(MODEL_SETTINGS?.hideUnlistedOfficialModels?.());
}

function modelVisibilityOptions() {
  return {
    hideUnlistedOfficialModels: hideUnlistedOfficialModelsEnabled(),
    modelInfo: (id) => ACCOUNT_POOL.modelInfo?.(id) || null
  };
}

async function availableModels(force = false, { includeDisabled = false } = {}) {
  const visible = (items) => publicModels(items, modelVisibilityOptions()).filter(id => includeDisabled || !MODEL_SETTINGS.isDisabled(id));
  if (force) cloudcodeModelCache.at = 0;
  const fresh = Date.now() - modelCache.at < MODEL_CACHE_MS;
  const backingOff = modelCache.error && Date.now() - modelCache.attemptedAt < 5000;
  if (!force && ((fresh && !modelCache.error) || backingOff)) {
    if (!modelCache.models.length && modelCache.error) throw modelCache.error;
    return visible(modelCache.models);
  }
  if (!modelRefresh) {
    modelRefresh = (async () => {
      const attemptedAt = Date.now();
      try {
        const models = await PROVIDER_ROUTER.refreshModels(undefined, usesDirectTransport() ? {} : {
          cloudcodeDiscovery: () => listModels({ agyPath: AGY_PATH, prefixArgs: AGY_PREFIX_ARGS })
        });
        modelCache = { at: Date.now(), attemptedAt, models, error: null };
      } catch (error) {
        modelCache = { ...modelCache, attemptedAt, error };
        if (!modelCache.models.length) throw error;
      }
    })().finally(() => { modelRefresh = null; });
  }
  await modelRefresh;
  return visible(modelCache.models);
}

async function availableCloudCodeModels() {
  if (Date.now() - cloudcodeModelCache.at < MODEL_CACHE_MS && cloudcodeModelCache.models.length) {
    return publicModels(cloudcodeModelCache.models, modelVisibilityOptions());
  }
  const models = usesDirectTransport()
    ? await ACCOUNT_POOL.listModels(undefined, { force: true })
    : await listModels({ agyPath: AGY_PATH, prefixArgs: AGY_PREFIX_ARGS });
  cloudcodeModelCache = { at: Date.now(), models };
  return publicModels(models, modelVisibilityOptions());
}

function preferredFastModel(models) {
  return selectPreferredFastModel(models, { fastModel: FAST_MODEL, defaultModel: DEFAULT_MODEL });
}

function checkModelAccess(model) {
  KEY_STORE.checkModel(model);
  if (MODEL_SETTINGS.isDisabled(model)) {
    throw new GatewayError(`模型 ${model} 已在管理后台停用。`, { code: 'model_disabled', status: 404 });
  }
  if (hideUnlistedOfficialModelsEnabled() && isUnlistedOfficialModel(model, ACCOUNT_POOL.modelInfo?.(model))) {
    throw new GatewayError(`模型 ${model} 属于未列出的官方内部模型，已根据策略隐藏。`, { code: 'model_hidden', status: 404 });
  }
  return model;
}

async function resolveModel(requested, { preferFast = false, image = false } = {}) {
  const aliases = configuredAliases();
  const original = requested || (image ? DEFAULT_IMAGE_MODEL : DEFAULT_MODEL);
  const log = requestContext();
  if (log && !log.model) log.model = original;
  checkModelAccess(original);
  const hasExplicitAlias = Object.hasOwn(aliases, original);
  let mapped = hasExplicitAlias ? aliases[original] : original;
  // Codex Desktop 0.179+ emits internal OpenAI helper slugs (e.g. gpt-6-luna
  // for background titles/summaries and gpt-6.1-terra for background workers).
  if (!hasExplicitAlias && /^gpt-(?:5\.\d+|6(?:\.\d+)?)-(?:luna|terra)$/i.test(original)) {
    if (/-luna$/i.test(original)) {
      try { mapped = preferredFastModel(await availableCloudCodeModels()); }
      catch { mapped = FAST_MODEL || DEFAULT_MODEL; }
    } else {
      mapped = DEFAULT_MODEL;
    }
  }
  // Versionless gemini-helium resolves to an exact discovered gemini-helium
  // entry when present, or the preferred discovered gemini-helium tier.
  if (!hasExplicitAlias && /^gemini-helium$/i.test(mapped) && cloudcodeModelCache.models.length
    && !cloudcodeModelCache.models.includes(mapped)) {
    const discoveredHelium = ['gemini-helium-medium', 'gemini-helium-high', 'gemini-helium-low', 'gemini-helium-xhigh']
      .find((candidate) => cloudcodeModelCache.models.includes(candidate));
    if (discoveredHelium) mapped = discoveredHelium;
  }
  if (mapped !== original) checkModelAccess(mapped);
  let model = image ? imageModelName(mapped) : mapped;
  if (preferFast) {
    try { model = preferredFastModel(await availableCloudCodeModels()); }
    catch { model = FAST_MODEL || DEFAULT_MODEL; }
  }
  if (model !== mapped) checkModelAccess(model);
  return model;
}

async function upstreamModelDiagnostic(error, model) {
  if (!['direct_upstream_error', 'agy_upstream_error'].includes(error?.code)) return error;

  const detail = String(error.details || '').trim();
  if (error.code === 'agy_upstream_error' && detail && !String(error.message || '').includes(detail)) {
    error.message = `Antigravity 上游请求失败：${detail}`;
  } else {
    error.message = String(error.message || 'Antigravity 上游请求失败。')
      .replace(/^Antigravity 直连请求失败/, 'Antigravity 上游请求失败');
  }

  let models;
  try {
    // These error types originate from Cloud Code / agy only. Keep the same
    // short diagnostic cache TTL.
    models = await availableCloudCodeModels();
  } catch {
    return error;
  }
  if (models.includes(model)) return error;

  error.message += `\n\n网关诊断：\n请求模型 ${model} 未出现在当前发现的 Antigravity 模型目录中，可能是客户端模型配置错误、模型尚未向当前账号开放，或模型目录暂未刷新。\n请输入 /model 更换可用模型。`;
  return error;
}

const {
  codexModelInfo,
  codexCatalogPath,
  claudeConfigPath,
  codexCatalogBody,
  writeCodexCatalog,
  claudeConfigBody,
  writeClaudeConfig
} = createCatalogHelpers({
  configDir: CONFIG_DIR,
  version: GATEWAY_VERSION,
  usesDirectTransport,
  accountPool: ACCOUNT_POOL,
  modelSettings: MODEL_SETTINGS
});

async function refreshClientModelCatalogs() {
  const models = await availableModels(true);
  try { writeCodexCatalog(models); }
  catch (error) { gatewayWarn(`[Antigravity Gateway] Codex 模型目录写入失败：${error.message}`); }
  try { writeClaudeConfig(models); }
  catch (error) { gatewayWarn(`[Antigravity Gateway] Claude Code 模型配置写入失败：${error.message}`); }
  return models;
}

function credentialSourceDescription() {
  if (!usesDirectTransport()) return '官方 agy 系统 Keyring（由 agy 管理）';
  if (ACCOUNT_POOL.hasManagedAccounts()) return `${ACCOUNT_STORE.directory}（${ACCOUNT_POOL.status().length} 个账号）`;
  if (DIRECT_PROVIDER.localAuth?.last?.sourcePath) return DIRECT_PROVIDER.localAuth.last.sourcePath;
  if (DIRECT_PROVIDER.authFile) return DIRECT_PROVIDER.authFile;
  if (process.env.ANTIGRAVITY_ACCESS_TOKEN || process.env.ANTIGRAVITY_REFRESH_TOKEN) return '环境变量（值不显示）';
  return '未检测到';
}

function startupBanner({ models = [], modelError = '', credentialSource = credentialSourceDescription() } = {}) {
  const baseUrl = `http://${HOST}:${PORT}`;
  const apiKey = API_KEY
    ? '已配置（使用 ANTIGRAVITY_GATEWAY_API_KEY 的值）'
    : 'antigravity-gateway（任意内容）';
  const lines = [
    '=================================================================',
    ' 🚀 Antigravity Gateway 已启动',
    '-----------------------------------------------------------------',
    ` 网关版本: v${GATEWAY_VERSION}`,
    ' BaseURL:',
    `    Anthropic: ${baseUrl}`,
    `    OpenAI: ${baseUrl}/v1`,
    ` API Key: ${apiKey}`,
    ` 本地密钥: ${credentialSource}`,
    ` 传输模式: ${usesDirectTransport() ? '✅ 原生 Cloud Code 直连（跳过 agy 包装）' : 'agy CLI stream-json'}`,
    ' 可用模型:'
  ];
  const selected = featuredModels(models);
  if (selected.length) lines.push(...selected.map((model) => `    ${model}`));
  else lines.push(`    ${modelError ? `检测失败：${modelError}` : '未发现精选模型'}`);
  lines.push(' 更多模型: antigravity-gateway --models');
  lines.push(' Claude Code 模型配置: antigravity-gateway --claude-config-path');
  lines.push(' 用量统计: antigravity-gateway stats');
  lines.push('=================================================================');
  return lines.join('\n');
}

function printHelp() {
  console.log(`Antigravity Gateway ${GATEWAY_VERSION}

用法:
  antigravity-gateway [选项]
  antigravity-gateway stats
  antigravity-gateway service <start|status|restart|stop|logs|uninstall>

选项:
  -h, --help, -help       显示帮助
  -v, --version           显示版本
  -p, --port <number>     监听端口，默认 9897
  -H, --host <address>    监听地址，默认 127.0.0.1
  --agy-path <path>       agy 可执行文件路径
  -m, --model <id>        默认 Antigravity 模型
  --models                 显示当前账号的全部真实模型 ID
  --codex-catalog-path    显示自动生成的 Codex 模型目录绝对路径
  --claude-config-path    显示自动生成的 Claude Code 模型配置路径
  --claude-config         输出 Claude Code modelPicker 配置 JSON
  --diagnose-request <file> 本地干跑诊断客户端请求兼容情况（不调用上游；支持 - 读 stdin）
  --protocol <type>       配合 --diagnose-request 指定协议（anthropic / responses / chat）
  stats                   输出本地 Token 用量统计

后台保活:
  service start           自动注册开机/登录自启并立即后台启动；重复执行会更新并重启
  service status          显示配置与运行状态
  service restart         重启已配置的后台服务
  service stop            停止后台服务但保留自启配置
  service logs            显示最近的后台日志
  service uninstall       停止并移除后台服务（保留历史日志）

传输模式:
  ANTIGRAVITY_GATEWAY_TRANSPORT=auto|direct|agy
  默认 direct：从系统安全凭证存储或本地 agy 会话文件读取登录态并直连 Cloud Code。
  auto/agy 仅为显式兼容选项；手动凭据兜底可用 ANTIGRAVITY_AUTH_FILE。

行为开关:
  ANTIGRAVITY_GATEWAY_TOOL_NARRATION=1
  让模型按目的报告进度：每个目的一句话，同一目的下的多个工具连续调用、不再逐个插话
  （默认关闭，行为保持原样）。
  部分模型（例如 Cloud Code 背后的 Gemini）默认沉默地直接调用工具，界面在整轮
  结束前都没有输出；开启后所有模型都会被要求先给出一句进度说明。
  仅作用于带工具的请求；Claude Code Auto mode 分类器与结构化输出请求不受影响。
  仅 direct 传输支持：agy CLI 回退路径要求工具调用信封前后无正文。

接口:
  GET  /
  GET  /_admin/v1/*（仅回环管理接口）
  GET  /v1/models
  POST /v1/files
  GET  /v1/files/:id/content
  POST /v1/images/generations
  POST /v1/images/edits
  POST /v1/messages
  POST /v1/messages/count_tokens
  POST /v1/responses
  POST /v1/chat/completions`);
}

function sendJson(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    ...headers
  });
  res.end(data);
}

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin) {
    const allowed = String(process.env.ANTIGRAVITY_GATEWAY_CORS_ORIGIN || '').split(',').map((value) => value.trim());
    let sameOrigin = false;
    try {
      const url = new URL(origin);
      sameOrigin = url.origin === `http://${req.headers.host}`
        && (isLoopbackHost(url.hostname) || url.hostname === HOST);
    } catch { /* reject malformed origins */ }
    if (!sameOrigin && !allowed.includes(origin)) return false;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-api-key, anthropic-version, anthropic-beta, x-session-id, session-id, session_id, x-session-affinity, x-claude-session-id, x-claude-code-session-id, x-codex-session-id, x-deepseek-harness-session-id, x-deepseek-harness-user-id, x-deepseek-harness-compact, x-client-session-id, conversation-id, x-conversation-id, thread-id, x-codex-thread-id, x-thread-id, x-client-id, x-agent-id, x-client-name, parent-session-id, x-parent-session-id, x-affinity-id, x-routing-affinity-id, x-request-id, x-agy-retry-id');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
  return true;
}

function clientScope(req) {
  return credentialScope(req);
}

function clientSessionScope(req, payload = {}, normalized = {}, previous = null) {
  return SESSION_MANAGER.resolve(req, payload, normalized, previous);
}

function clientSessionIdentity(req, payload = {}, normalized = {}, previous = null, options) {
  return SESSION_MANAGER.resolveIdentity(req, payload, normalized, previous, options);
}

function taskIdentityOptions(model) {
  // Robin task ownership left with the Robin channel. Cloud Code keeps its
  // existing session and affinity derivation for every model.
  return {};
}

function identityTrace(identity = {}) {
  const short = (value) => String(value || '-').slice(0, 10);
  // The selected client profile decides whether declarations are translated.
  // Emitting it here is the only way to tell "not recognized" apart from
  // "recognized but the declaration did not match" after a deploy.
  return `request=${short(identity.requestId)} client=${identity.clientLabel || short(identity.clientId)} session=${short(identity.sessionId)} affinity=${short(identity.routingKey)}`
    + `${identity.nativeClientProfile ? ` profile=${identity.nativeClientProfile}` : ''}`;
}

function authorized(req) {
  return Boolean(keyContext.current()) || (!API_KEY && !KEY_STORE.multiKey) || KEY_STORE.legacyMatches(req);
}

async function readBuffer(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > REQUEST_LIMIT) throw new GatewayError('请求体过大。', { code: 'request_too_large', status: 413 });
    let release;
    try { release = bodyBudget.acquire(chunk.length * 3); }
    catch (error) { throw new GatewayError(error.message, { code: error.code, status: error.status }); }
    const reservations = bodyReservations.get(req) || [];
    reservations.push(release); bodyReservations.set(req, reservations);
    chunks.push(chunk);
  }
  req.bodyBytes = size;
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const buffer = await readBuffer(req);
  try {
    return JSON.parse(buffer.toString('utf8') || '{}');
  } catch {
    throw new GatewayError('请求体不是有效 JSON。', { code: 'invalid_json', status: 400 });
  }
}

function errorBody(error, protocol) {
  const detail = clientError(error);
  if (protocol === 'anthropic') return { type: 'error', error: detail };
  return { error: detail };
}

function rateLimitRetry(req, payload) {
  const rawId = req.headers['x-agy-retry-id'];
  const id = typeof rawId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(rawId)
    ? rawId : '';
  // Client IDs and request contents narrow a gateway-issued proof. They cannot
  // establish ownership on their own, even when a gateway key is shared.
  const scope = () => crypto.createHash('sha256').update(JSON.stringify([
    keyContext.current()?.id, responseScope(req, payload), req.url.split('?')[0], payload
  ])).digest('hex');
  return { id, scope };
}

function mapAgyError(error) {
  if (isConversionError(error) || error instanceof AdmissionError || error instanceof GatewayError || error instanceof AgyError || error instanceof DirectProviderError
    || error instanceof MultimediaError || error instanceof ProviderRouterError
    || error instanceof SessionIdentityError) return error;
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || /request aborted/i.test(String(error?.message || ''))) {
    return new GatewayError('客户端已取消请求。', { code: 'request_aborted', status: 499 });
  }
  return new GatewayError('Antigravity Gateway 内部错误。', {
    code: 'internal_error',
    status: 500,
    details: String(error?.stack || error?.message || error || 'unknown error')
  });
}

function cleanupResponseStore() {
  SESSION_MANAGER.cleanup();
}
setInterval(cleanupResponseStore, 60_000).unref();

function combinedUsage(...values) {
  return values.reduce((total, value) => ({
    input_tokens: total.input_tokens + (Number(value?.input_tokens) || 0),
    output_tokens: total.output_tokens + (Number(value?.output_tokens) || 0),
    total_tokens: total.total_tokens + (Number(value?.total_tokens) || 0),
    thinking_tokens: total.thinking_tokens + (Number(value?.thinking_tokens) || 0),
    cache_read_tokens: total.cache_read_tokens + (Number(value?.cache_read_tokens) || 0)
  }), { input_tokens: 0, output_tokens: 0, total_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 });
}

function imageReferences(normalized, requested = []) {
  const images = mediaParts(normalized, (part) => String(part.mediaType || '').startsWith('image/'));
  if (!Array.isArray(requested) || !requested.length) return [];
  const wanted = new Set(requested.map(String));
  return images.filter((part) => wanted.has(String(part.id)) || wanted.has(String(part.fileId)) || wanted.has(String(part.filename))
    || imageReferencePaths(part).some(file => wanted.has(file))).slice(0, 3);
}

function artifactUrl(base, id) {
  return base ? `${String(base).replace(/\/$/, '')}/v1/files/${encodeURIComponent(id)}/content` : '';
}

function hasVideoInput(normalized) {
  const parts = (normalized.messages || []).flatMap((message) => (message.parts || []).flatMap((part) => (
    part?.type === 'tool_result' && Array.isArray(part.media) ? part.media : [part]
  )));
  return parts.some((part) => part?.type === 'media'
    && normalizeMime(part.mediaType, part.filename || part.filePath || part.url).startsWith('video/'));
}

async function argonVideoFallbackModel() {
  const fallback = await resolveModel(DEFAULT_MODEL);
  if (fallback === ARGON_MODEL) {
    throw new GatewayError('Argon 视频理解需要一个非 Argon 的默认 Antigravity 模型。', {
      code: 'argon_video_fallback_unavailable', status: 503
    });
  }
  return fallback;
}

async function runTurn(normalized, model, signal, { sessionId, routingKey, requestId, clientId, clientLabel, auxiliaryScope, nativeCompaction, nativeClientProfile, onDelta, onThinkingDelta, onAdmitted, onUpstreamAccepted, rateLimitRetry, reuseConversation = false, mediaScope = '', publicBaseUrl = '' } = {}) {
  const releaseRequest = usesDirectTransport() ? () => {} : await requestSlots.acquire(signal);
  let mediaLease;
  try {
    if (hasMedia(normalized)) mediaLease = await mediaAdmission.acquire(signal);
  } catch (error) { releaseRequest(); throw error; }
  const reserveBytes = mediaLease?.reserve;
  const release = () => { mediaLease?.release(); releaseRequest(); };
  const taskScope = auxiliaryScope ? { auxiliaryScope } : {};
  if (usesDirectTransport()) {
    try {
      const resolved = await MEDIA_STORE.resolveNormalized(normalized, { scope: mediaScope, signal, reserveBytes });
      // Gemini App performed its own local frame extraction for video rather
      // than offering reliable native Argon video understanding. With the
      // Gemini App channel removed, video-bearing Argon turns continue to use
      // the configured Antigravity default model and the Cloud Code account
      // pool.
      const argonVideoFallback = model === ARGON_MODEL && hasVideoInput(resolved);
      const upstreamModel = argonVideoFallback ? await argonVideoFallbackModel() : model;
      const logContext = requestContext();
      if (logContext) logContext.upstreamModel = upstreamModel;
      const markTtft = () => {
        if (logContext && logContext.ttftMs == null) logContext.ttftMs = Math.max(0, Date.now() - logContext.at);
      };
      const trackedOnDelta = onDelta
        ? (text, part) => { markTtft(); return onDelta(text, part); }
        : (text) => { if (text) markTtft(); };
      const trackedOnThinkingDelta = normalized.includeThinking && onThinkingDelta
        ? (text, part) => { markTtft(); return onThinkingDelta(text, part); }
        : undefined;
      const providerType = 'cloudcode';
      const prepared = prepareNativeMultimodal(resolved);
      const finalize = async (raw) => {
        markTtft();
        try { return await finalizeModelResultAsync(normalized, raw, { signal }); }
        catch (error) { throw error; }
      };
      const trace = identityTrace({ sessionId, routingKey, requestId, clientId, clientLabel });
      if (argonVideoFallback) {
        gatewayLog(`[Antigravity Gateway] Argon 视频请求转入原有多媒体路径 model=${upstreamModel} requested=${model} ${trace}`);
      }
      const onAccountSelected = ({ accountId, email, source, attempt }) => {
        onAdmitted?.();
        gatewayLog(`[Antigravity Gateway] 路由账号=${email || accountId} source=${source} model=${upstreamModel} attempt=${attempt} ${trace}`);
      };
      let raw = await PROVIDER_ROUTER.send(prepared.normalized, upstreamModel, {
        signal, sessionId, routingKey, requestId, clientId, clientLabel, onDelta: trackedOnDelta, onAccountSelected, onUpstreamAccepted, reuseConversation, ...taskScope,
        ...(providerType === 'cloudcode' && nativeCompaction ? { nativeCompaction } : {}),
        ...(nativeClientProfile ? { nativeClientProfile } : {}),
        onThinkingDelta: trackedOnThinkingDelta, rateLimitRetry
      });
      const initialUsage = raw.usage;
      const internalCalls = prepared.imageToolInjected
        ? (raw.toolCalls || []).filter((call) => call.name === NATIVE_IMAGE_TOOL_NAME)
        : [];
      if (internalCalls.length) {
        if (upstreamTermination(raw) !== 'complete') throw new GatewayError('上游生图工具调用未完整结束，未执行生图。', { code: 'incomplete_native_image_call', status: 502 });
        if (internalCalls.length > 1 || (raw.toolCalls || []).some((call) => call.name !== NATIVE_IMAGE_TOOL_NAME)) {
          throw new GatewayError('原生生图工具必须单独调用且每轮只能调用一次。', { code: 'invalid_native_image_call', status: 502 });
        }
        const call = internalCalls[0];
        const args = call.arguments || {};
        const references = imageReferences(resolved, args.ImagePaths);
        if (process.env.ANTIGRAVITY_GATEWAY_DEBUG === '1') {
          gatewayLog(`[Antigravity Gateway Debug] native-image-call=${JSON.stringify({
            prompt: String(args.Prompt || '').slice(0, 120),
            requestedReferences: args.ImagePaths || [],
            availableReferences: mediaParts(resolved, (part) => String(part.mediaType || '').startsWith('image/')).map((part) => ({ id: part.id, fileId: part.fileId, filename: part.filename }))
          })}`);
        }
        if ((args.ImagePaths || []).length !== references.length) {
          throw new GatewayError('生图工具引用了不存在或非图片类型的附件。', { code: 'invalid_image_reference', status: 400 });
        }
        const imageModel = await resolveModel(DEFAULT_IMAGE_MODEL, { image: true });
        const imageStartedAt = Date.now();
        const releaseImage = await imageSlots.acquire(signal);
        let generated, saved;
        try {
          generated = await ACCOUNT_POOL.generateImage({
            model: imageModel, prompt: args.Prompt,
            aspectRatio: args.AspectRatio || '1:1',
            images: references
          }, {
            signal,
            sessionId,
            routingKey,
            bindRouting: false,
            accountId: raw.accountId,
            onAccountSelected: ({ accountId, email, source, attempt }) => {
              gatewayLog(`[Antigravity Gateway] 生图账号=${email || accountId} source=${source} model=${imageModel} attempt=${attempt} ${trace}`);
            }
          });
          saved = await MEDIA_STORE.saveAsync(Buffer.from(generated.data, 'base64'), {
            mediaType: generated.mimeType,
            filename: `${String(args.ImageName || 'generated_image').replace(/[^a-z0-9_-]+/gi, '_')}.${imageFileExtension(generated.mimeType)}`,
            purpose: 'generated',
            scope: mediaScope
          });
        } finally { releaseImage(); }
        const image = {
          id: saved.id,
          mimeType: generated.mimeType,
          data: generated.data,
          filename: saved.filename,
          bytes: saved.bytes,
          gatewayLocalPath: MEDIA_STORE.contentPath(saved.id),
          url: artifactUrl(publicBaseUrl, saved.id),
          prompt: args.Prompt,
          name: args.ImageName || 'generated_image'
        };
        const internalResult = internalImageToolResult(image);
        const continuation = {
          ...prepared.normalized,
          stream: false,
          // Keep the caller's tools available for legitimate follow-up work;
          // only the gateway's private image tool is removed after generation.
          tools: resolved.tools,
          toolChoice: resolved.toolChoice,
          messages: [
            ...prepared.normalized.messages,
            { role: 'assistant', text: raw.text || '', parts: [
              ...(raw.text ? [{ type: 'text', text: raw.text }] : []),
              { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments, thoughtSignature: call.thoughtSignature }
            ] },
            { role: 'user', text: '', parts: [{
              type: 'tool_result', id: call.id, name: call.name,
              content: JSON.stringify(internalResult),
              // Local structured metadata remains available to the API/client
              // layer; only the native text projection goes to Cloud Code.
              response: nativeImageToolResponse(image, { createdAt: imageStartedAt }),
              media: [{ type: 'media', id: saved.id, mediaType: generated.mimeType, data: generated.data, filename: saved.filename }]
            }] }
          ]
        };
        raw = await PROVIDER_ROUTER.send(continuation, upstreamModel, {
          signal, sessionId, routingKey, requestId, clientId, clientLabel, onAccountSelected, reuseConversation, ...taskScope,
          clientProjection: { source: prepared.normalized, images: [image], streamedPrefix: onDelta ? raw.streamedText || raw.text || '' : '' }
        });
        const final = await finalize(raw);
        return { ...final, images: [image], usage: combinedUsage(initialUsage, generated.usage, raw.usage) };
      }
      try {
        return await finalize(raw);
      } catch (error) {
        if (error.code === 'invalid_auto_mode_classifier_output') {
          raw = await PROVIDER_ROUTER.send(prepared.normalized, upstreamModel, { signal, sessionId, routingKey, requestId, clientId, clientLabel, onAccountSelected, reuseConversation, ...taskScope, repairInstruction: 'Return only the XML verdict required by the client contract. No prose or Markdown.' });
          return await finalize(raw);
        }
        if (error.code === 'invalid_structured_output') {
          raw = await PROVIDER_ROUTER.send(prepared.normalized, upstreamModel, { signal, sessionId, routingKey, requestId, clientId, clientLabel, onAccountSelected, reuseConversation, ...taskScope, repairInstruction: `Return only one valid JSON value conforming to this schema: ${JSON.stringify(normalized.structuredSchema)}` });
          return await finalize(raw);
        }
        throw error;
      }
    } finally {
      release();
    }
  }
  let prompt;
  try { prompt = buildPrompt(normalized); } catch (error) { release(); throw error; }
  if (Buffer.byteLength(prompt) > PROMPT_BYTE_LIMIT) {
    release();
    throw new GatewayError('请求编码后超过网关的字节安全上限；这不是模型上下文窗口判定。', {
      code: 'prompt_bytes_too_large', status: 413
    });
  }
  const workerId = crypto.randomUUID();
  const workDir = path.join(RUNTIME, 'workspaces', workerId);
  // agy requires a log path. Keep it inside the per-request directory so the
  // gateway can remove it with the isolated workspace after the turn.
  const logFile = path.join(workDir, 'agy.log');
  let worker;
  try { worker = new AgyWorker({
    agyPath: AGY_PATH,
    prefixArgs: AGY_PREFIX_ARGS,
    model,
    cwd: workDir,
    logFile,
    timeoutMs: REQUEST_TIMEOUT
  }); } catch (error) { release(); throw error; }
  activeWorkers.add(worker);
  try {
    onAdmitted?.();
    const trackedSend = async (input, sendOptions) => {
      try {
        const output = await worker.send(input, sendOptions);
        USAGE_STORE.recordUpstream({ accountId: 'agy-cli', model, usage: output.usage, success: true });
        return output;
      } catch (error) {
        USAGE_STORE.recordUpstream({ accountId: 'agy-cli', model, success: false });
        throw error;
      }
    };
    let raw = await trackedSend(prompt, { signal, onDelta });
    try {
      return await finalizeModelResultAsync(normalized, raw, { signal });
    } catch (error) {
      if (error.code === 'invalid_auto_mode_classifier_output') {
        raw = await trackedSend('AUTO_MODE_XML_REPAIR: Return only the XML verdict required by the original system contract. No prose or Markdown.', { signal, onDelta });
        return await finalizeModelResultAsync(normalized, raw, { signal });
      }
      if (error.code === 'invalid_structured_output') {
        raw = await trackedSend(`STRUCTURED_OUTPUT_REPAIR: Return only one valid JSON value conforming to this schema: ${JSON.stringify(normalized.structuredSchema)}`, { signal, onDelta });
        return await finalizeModelResultAsync(normalized, raw, { signal });
      }
      throw error;
    }
  } finally {
    await worker.close();
    activeWorkers.delete(worker);
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* owned temporary directory */ }
    release();
  }
}

const activeTransactions = new Set();

function trackTransaction(promise) {
  const cleanup = () => { activeTransactions.delete(promise); };
  activeTransactions.add(promise);
  promise.then(cleanup, cleanup);
  return promise;
}

async function drainTransactions(timeoutMs = Infinity) {
  const until = Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : Infinity;
  while (activeTransactions.size) {
    const pending = Promise.allSettled([...activeTransactions]);
    if (until === Infinity) await pending;
    else {
      const left = until - Date.now();
      if (left <= 0) return false;
      let timer;
      try { await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, left); })]); }
      finally { clearTimeout(timer); }
    }
  }
  return true;
}


async function runTurnWithModelDiagnostic(normalized, model, signal, options) {
  // Reject unsupported Sonar effort locally before admission, account auth or
  // upstream retries. Other models keep their existing fixed contracts.
  requestedReasoningLevel(normalized, model);
  const transaction = (async () => {
    try {
      return await runTurn(normalized, model, signal, options);
    } catch (error) {
      throw await upstreamModelDiagnostic(error, model);
    }
  })();
  return await trackTransaction(transaction);
}

function aspectRatioFromSize(size, fallback = '1:1') {
  const match = String(size || '').match(/^(\d+)x(\d+)$/i);
  if (!match) return fallback;
  const ratio = Number(match[1]) / Number(match[2]);
  const supported = [['1:1', 1], ['2:3', 2 / 3], ['3:2', 3 / 2], ['3:4', 3 / 4], ['4:3', 4 / 3], ['9:16', 9 / 16], ['16:9', 16 / 9]];
  return supported.sort((left, right) => Math.abs(left[1] - ratio) - Math.abs(right[1] - ratio))[0][0];
}

async function generateImages(payload, req, signal, references = []) {
  const count = Math.max(1, Math.min(4, Number(payload.n) || 1));
  const prompt = String(payload.prompt || '').trim();
  if (!prompt) throw new GatewayError('生图请求缺少 prompt。', { code: 'image_prompt_missing', status: 400 });
  const model = await resolveModel(payload.model, { image: true });
  const log = requestContext();
  if (log) log.upstreamModel = model;
  const scope = clientScope(req);
  const identity = clientSessionIdentity(req, payload, { model: payload.model, messages: [{ role: 'user', text: prompt, parts: references }] });
  const trace = identityTrace(identity);
  const images = [];
  let accountId = '';
  for (let index = 0; index < count; index += 1) {
    const result = await ACCOUNT_POOL.generateImage({
      model, prompt,
      aspectRatio: payload.aspect_ratio || aspectRatioFromSize(payload.size),
      images: references
    }, {
      signal, sessionId: identity.sessionId, routingKey: identity.routingKey, accountId,
      onAccountSelected: ({ accountId: selected, email, source, attempt }) => {
        if (log) log.account = selected;
        gatewayLog(`[Antigravity Gateway] 生图账号=${email || selected} source=${source} model=${model} attempt=${attempt} ${trace}`);
      }
    });
    accountId = result.accountId;
    const saved = await MEDIA_STORE.saveAsync(Buffer.from(result.data, 'base64'), {
      mediaType: result.mimeType,
      filename: `generated_${Date.now()}_${index + 1}.${imageFileExtension(result.mimeType)}`, purpose: 'generated', scope
    });
    images.push({
      id: saved.id,
      mimeType: result.mimeType,
      data: result.data,
      filename: saved.filename,
      bytes: saved.bytes,
      gatewayLocalPath: MEDIA_STORE.contentPath(saved.id),
      url: artifactUrl(requestBaseUrl(req), saved.id)
    });
  }
  return images;
}

function imagesResponse(images, payload, headers = {}) {
  const preferInline = headers['x-agy-image-response-format'] === 'b64_json';
  const format = payload.response_format || (preferInline ? 'b64_json' : 'url');
  return {
    created: Math.floor(Date.now() / 1000),
    data: images.map((image) => ({
      ...(format === 'b64_json' ? { b64_json: image.data } : { url: image.url }),
      revised_prompt: payload.prompt,
      artifact: imageArtifact(image)
    })),
    artifacts: imageArtifacts(images)
  };
}

async function handleImageGeneration(payload, req, res, signal) {
  USAGE_STORE.recordClientRequest();
  const images = await generateImages(payload, req, signal);
  sendJson(res, 200, imagesResponse(images, payload, req.headers));
}

async function handleImageEdit(req, res, signal) {
  USAGE_STORE.recordClientRequest();
  const contentType = String(req.headers['content-type'] || '');
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    throw new GatewayError('图片编辑接口需要 multipart/form-data。', { code: 'invalid_multipart', status: 400 });
  }
  const { fields, files } = parseMultipart(await readBuffer(req), contentType);
  const sourceFiles = files.filter((file) => ['image', 'images[]', 'reference_image'].includes(file.name));
  if (!sourceFiles.length) throw new GatewayError('图片编辑请求缺少 image 文件。', { code: 'image_reference_missing', status: 400 });
  if (sourceFiles.length > 3) throw new GatewayError('参考图最多 3 张。', { code: 'too_many_reference_images', status: 400 });
  const references = sourceFiles.map((file, index) => ({
    type: 'media', id: `upload_${index + 1}`, mediaType: file.mediaType, data: file.buffer.toString('base64'), bytes: file.buffer.length, filename: file.filename
  }));
  const payload = { ...fields, n: Number(fields.n) || 1 };
  const images = await generateImages(payload, req, signal, references);
  sendJson(res, 200, imagesResponse(images, payload, req.headers));
}

async function handleFileUpload(req, res) {
  const contentType = String(req.headers['content-type'] || '');
  const scope = clientScope(req);
  let buffer;
  let filename = '';
  let mediaType = '';
  let purpose = 'assistants';
  if (contentType.toLowerCase().startsWith('multipart/form-data')) {
    const parsed = parseMultipart(await readBuffer(req), contentType);
    const file = parsed.files.find((item) => item.name === 'file') || parsed.files[0];
    if (!file) throw new GatewayError('文件上传请求缺少 file。', { code: 'file_missing', status: 400 });
    ({ buffer, filename, mediaType } = file);
    purpose = parsed.fields.purpose || purpose;
  } else {
    const payload = await readJson(req);
    filename = payload.filename || '';
    mediaType = payload.media_type || payload.mime_type || '';
    purpose = payload.purpose || purpose;
    const encoded = payload.data || payload.file_data || '';
    const match = String(encoded).match(/^data:([^;,]+)?;base64,(.+)$/s);
    buffer = Buffer.from(match ? match[2] : encoded, 'base64');
    if (match?.[1]) mediaType = match[1];
  }
  const saved = await MEDIA_STORE.saveAsync(buffer, { filename, mediaType, purpose, scope });
  sendJson(res, 200, saved);
}

function applyModelDefaults(payload) {
  const aliases = configuredAliases();
  const id = aliases[payload.model || DEFAULT_MODEL] || payload.model || DEFAULT_MODEL;
  const setting = MODEL_SETTINGS.get(id);
  return { ...payload,
    ...(payload.temperature == null && setting.defaultTemperature != null ? { temperature: setting.defaultTemperature } : {}),
    ...(payload.max_tokens == null && payload.max_output_tokens == null && payload.max_completion_tokens == null && setting.defaultMaxTokens != null ? { max_tokens: setting.defaultMaxTokens, max_output_tokens: setting.defaultMaxTokens } : {})
  };
}

let lastAdminModelTest = 0;
async function testAdminModel(id) {
  if (Date.now() - lastAdminModelTest < 2000) throw new GatewayError('请等待 2 秒后再测试。', { status: 429, code: 'test_rate_limited' });
  lastAdminModelTest = Date.now();
  const started = Date.now();
  // Use a short-lived, model-scoped key so management probes do not depend
  // on the optional legacy client key or charge a user's client key.
  const probe = KEY_STORE.multiKey ? KEY_STORE.create({ name: '后台模型测试', models: [id],
    expiresAt: new Date(Date.now() + 60000).toISOString(), actor: 'admin-model-test' }) : null;
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${probe?.secret || API_KEY || 'antigravity-gateway'}` },
      body: JSON.stringify({ model: id, messages: [{ role: 'user', content: 'Reply with exactly OK' }], stream: false }), signal: AbortSignal.timeout(25000)
    });
    const body = await response.json();
    if (!response.ok) throw new GatewayError(body.error?.message || '模型测试失败。', { status: response.status, code: body.error?.code || 'model_test_failed' });
    return { model: id, upstreamModel: response.headers.get('x-antigravity-model'), latencyMs: Date.now() - started, usage: body.usage, text: String(body.choices?.[0]?.message?.content || '').slice(0, 200) };
  } finally {
    if (probe) KEY_STORE.remove(probe.key.id);
  }
}

function streamStartHooks(req, start) {
  return usesDirectTransport() && req.headers['x-agy-defer-stream-start'] !== '0'
    ? { onUpstreamAccepted: start } : { onAdmitted: start };
}

async function handleAnthropic(payload, req, res, signal) {
  if (payload.safeguards != null && (!Array.isArray(payload.safeguards) || payload.safeguards.length)) throw new GatewayError('Server-side safeguards are not enabled; use the client permission workflow.', { code: 'unsupported_safeguards', status: 400 });
  payload = applyModelDefaults(payload);
  USAGE_STORE.recordClientRequest();
  const normalized = await normalizeAnthropicAsync(payload, { signal });
  const logContext = requestContext();
  if (logContext) { logContext.stream = Boolean(normalized.stream); logContext.bytes = Number(req.bodyBytes) || 0; }
  const model = await resolveModel(normalized.model, { preferFast: normalized.autoMode });
  const requestClass = normalized.autoMode ? 'auto-mode' : 'client';
  const identity = clientSessionIdentity(req, payload, normalized, null, taskIdentityOptions(model));
  gatewayLog(`[Antigravity Gateway] /v1/messages model=${model} requested=${normalized.model || '-'} class=${requestClass} bytes=${req.bodyBytes || 0} tools=${normalized.tools.length} maxOut=${normalized.generationConfig?.maxOutputTokens || '-'} stream=${normalized.stream} ${identityTrace(identity)}`);
  let stopHeartbeat = null;
  const onAdmitted = () => { if (normalized.stream && !stopHeartbeat) stopHeartbeat = beginSse(res); };
  const liveEmitter = textStreamingAllowed(normalized, { direct: usesDirectTransport() }) ? createAnthropicTextEmitter(res, normalized.model || model) : null;
  if (normalized.stream) {
    res[ANTHROPIC_FAILURE] = (error) => {
      if (liveEmitter) liveEmitter.fail(error);
      else emitAnthropicStreamError(res, error);
    };
  }
  let result;
  try { result = await runTurnWithModelDiagnostic(normalized, model, signal, { ...identity, mediaScope: clientScope(req), publicBaseUrl: requestBaseUrl(req), ...streamStartHooks(req, onAdmitted), onDelta: liveEmitter?.onDelta, onThinkingDelta: normalized.includeThinking ? liveEmitter?.onThinkingDelta : undefined }); } finally { stopHeartbeat?.(); }
  SESSION_MANAGER.bindToolCalls(identity, result.toolCalls);
  const body = anthropicResponse(normalized.model || model, result);
  if (liveEmitter) liveEmitter.finish(body);
  else if (normalized.stream) emitAnthropicStream(res, body); else sendJson(res, 200, body, { 'x-antigravity-model': model });
}

async function handleChat(payload, req, res, signal) {
  payload = applyModelDefaults(payload);
  USAGE_STORE.recordClientRequest();
  const normalized = await normalizeChatAsync(payload, { signal });
  const logContext = requestContext();
  if (logContext) { logContext.stream = Boolean(normalized.stream); logContext.bytes = Number(req.bodyBytes) || 0; }
  const model = await resolveModel(normalized.model);
  const identity = clientSessionIdentity(req, payload, normalized, null, taskIdentityOptions(model));
  gatewayLog(`[Antigravity Gateway] /v1/chat/completions model=${model} requested=${normalized.model || '-'} bytes=${req.bodyBytes || 0} tools=${normalized.tools.length} stream=${normalized.stream} ${identityTrace(identity)}`);
  let stopHeartbeat = null;
  const onAdmitted = () => { if (normalized.stream && !stopHeartbeat) stopHeartbeat = beginSse(res); };
  const liveEmitter = textStreamingAllowed(normalized, { direct: usesDirectTransport() }) ? createChatTextEmitter(res, normalized.model || model, { includeUsage: normalized.includeUsage }) : null;
  let result;
  try { result = await runTurnWithModelDiagnostic(normalized, model, signal, { ...identity, mediaScope: clientScope(req), publicBaseUrl: requestBaseUrl(req), rateLimitRetry: rateLimitRetry(req, payload), ...streamStartHooks(req, onAdmitted), onDelta: liveEmitter?.onDelta, onThinkingDelta: normalized.includeThinking ? liveEmitter?.onThinkingDelta : undefined }); } finally { stopHeartbeat?.(); }
  SESSION_MANAGER.bindToolCalls(identity, result.toolCalls);
  const body = chatResponse(normalized.model || model, result);
  if (liveEmitter) liveEmitter.finish(body);
  else if (normalized.stream) emitChatStream(res, body, { includeUsage: normalized.includeUsage }); else sendJson(res, 200, body, { 'x-antigravity-model': model });
}

async function handleResponses(payload, req, res, signal) {
  payload = applyModelDefaults(payload);
  USAGE_STORE.recordClientRequest();
  cleanupResponseStore();
  const previous = payload.previous_response_id ? SESSION_MANAGER.getResponse(payload.previous_response_id, req, payload) : null;
  if (payload.previous_response_id && !previous) {
    throw new GatewayError('previous_response_id 不属于当前客户端会话。', { code: 'previous_response_not_found', status: 400 });
  }
  const normalized = await normalizeResponsesAsync(payload, previous, { signal });
  const logContext = requestContext();
  if (logContext) { logContext.stream = Boolean(normalized.stream); logContext.bytes = Number(req.bodyBytes) || 0; }
  const model = await resolveModel(normalized.model);
  const identity = clientSessionIdentity(req, payload, normalized, previous, taskIdentityOptions(model));
  gatewayLog(`[Antigravity Gateway] /v1/responses model=${model} requested=${normalized.model || '-'} bytes=${req.bodyBytes || 0} tools=${normalized.tools.length} stream=${normalized.stream} ${identityTrace(identity)}`);
  if (process.env.ANTIGRAVITY_GATEWAY_DEBUG === '1') {
    const customTools = (payload.tools || []).filter((tool) => tool?.type === 'custom');
    if (customTools.length) gatewayLog(`[Antigravity Gateway Debug] custom-tools=${JSON.stringify(customTools).slice(0, 4000)}`);
  }
  let stopHeartbeat = null;
  const onAdmitted = () => { if (normalized.stream && !stopHeartbeat) stopHeartbeat = beginSse(res); };
  const responseId = `resp_${crypto.randomUUID().replaceAll('-', '')}`;
  const responseEmitter = createResponsesTextEmitter(res, normalized.model || model, responseId);
  const liveEmitter = textStreamingAllowed(normalized, { direct: usesDirectTransport() }) ? responseEmitter : null;
  res[RESPONSES_FAILURE] = responseEmitter.fail;
  let result;
  const sessionId = identity.sessionId;
  // A relay can hold the client stream itself while we wait for upstream
  // headers. Keep the response uncommitted so a refusal can carry Retry-After.
  try {
    result = await runTurnWithModelDiagnostic(normalized, model, signal, {
      ...identity, mediaScope: clientScope(req), publicBaseUrl: requestBaseUrl(req), rateLimitRetry: rateLimitRetry(req, payload),
      ...streamStartHooks(req, onAdmitted),
      onDelta: liveEmitter?.onDelta, onThinkingDelta: normalized.includeThinking ? liveEmitter?.onThinkingDelta : undefined
    });
  } finally { stopHeartbeat?.(); }
  SESSION_MANAGER.bindToolCalls(identity, result.toolCalls);
  const body = responsesResponse(normalized.model || model, result, responseId);
  body.store = false;
  if (payload.store !== false) {
    const pendingToolCalls = new Map(previous ? normalized.pendingToolCalls
      : SESSION_MANAGER.recoverResponseToolCalls(req, payload, normalized.messages));
    for (const call of result.toolCalls) pendingToolCalls.set(call.id, call.kind === 'custom' ? 'custom' : 'function');
    body.store = SESSION_MANAGER.bindResponse(responseId, req, {
      sessionId,
      ...(identity.anonymousTask ? { anonymousTask: true } : {}),
      routingKey: identity.routingKey,
      system: normalized.system,
      instructions: normalized.instructions,
      instructionMessages: normalized.instructionMessages || [],
      instructionPrefixLength: normalized.instructionPrefixLength,
      pendingToolCalls: [...pendingToolCalls],
      messages: [...normalized.messages, {
        role: 'assistant',
        text: result.text || '',
        parts: [
          ...(result.text ? [{ type: 'text', text: result.text }] : []),
          ...result.toolCalls.map((call) => ({
            type: 'tool_call',
            id: call.id,
            name: call.name,
            arguments: call.arguments,
            ...(call.kind === 'custom' ? { kind: 'custom', input: call.input } : {}),
            ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {})
          }))
        ]
      }]
    }, payload, body.output);
  }
  if (liveEmitter) liveEmitter.finish(body);
  else if (normalized.stream) emitResponsesStream(res, body);
  else sendJson(res, 200, body, { 'x-antigravity-model': model });
}

async function requestHandler(req, res) {
  if (!setCors(req, res)) { sendJson(res, 403, { error: { type: 'origin_not_allowed', message: '浏览器来源未获授权。' } }); return; }
  if (req.method === 'OPTIONS') { res.writeHead(204); endStream(res); return; }
  let route;
  let requestUrl;
  try {
    // Validate Host, but never use client-controlled Host as the URL parser base.
    if (req.headers.host) new URL(`http://${req.headers.host}`);
    requestUrl = new URL(req.url, 'http://localhost');
    route = requestUrl.pathname.replace(/\/$/, '') || '/';
  } catch { sendJson(res, 400, { error: { type: 'invalid_url', message: '请求 URL 或 Host 无效。' } }); return; }
  if (req.method === 'GET' && route === '/favicon.ico') {
    res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
    endStream(res);
    return;
  }
  if (route === '/_admin' || route.startsWith('/_admin/')) {
    await handleAdminRequest({
      req,
      res,
      route,
      requestUrl,
      deps: {
        token: ADMIN_TOKEN,
        version: GATEWAY_VERSION,
        startedAt: GATEWAY_STARTED_AT,
        transport: usesDirectTransport() ? 'direct' : 'agy',
        defaultModel: DEFAULT_MODEL,
        usageStore: USAGE_STORE,
        accountPool: ACCOUNT_POOL,
        accountLabels: ACCOUNT_LABELS,
        quotaManager: QUOTA_MANAGER,
        proxyManager: PROXY_MANAGER,
        keyStore: KEY_STORE,
        requestLog: REQUEST_LOG,
        diagnosticLog: DIAGNOSTIC_LOG,
        listModels: (force) => availableModels(force, { includeDisabled: true }),
        modelInfo: (id) => codexModelInfo(id, 0),
        modelDiscovery: () => ({ attemptedAt: modelCache.attemptedAt ? new Date(modelCache.attemptedAt).toISOString() : null, discoveredAt: modelCache.at ? new Date(modelCache.at).toISOString() : null, stale: Boolean(modelCache.error), error: modelCache.error ? '上游发现失败，保留上次目录' : null }),
        testModel: testAdminModel,
        catalogs: async () => { const models = await availableModels(); return { codex: codexCatalogBody(models), claude: claudeConfigBody(models) }; },
        modelSettings: MODEL_SETTINGS,
        refreshCatalogs: async () => { const models = await availableModels(true); writeCodexCatalog(models); writeClaudeConfig(models); return models; },
        adminOAuth: ADMIN_OAUTH,
        concurrency: concurrencySnapshot
      }
    });
    return;
  }
  if (route === '/dashboard' || route.startsWith('/dashboard/')) {
    sendJson(res, 404, { error: { type: 'legacy_dashboard_removed', message: '旧面板已剥离，请使用独立管理后台。' } });
    return;
  }
  const publicFileMatch = route.match(/^\/v1\/files\/(file_[a-f0-9]{32})\/content$/);
  if (['GET', 'HEAD'].includes(req.method) && publicFileMatch) {
    const metadata = await MEDIA_STORE.metadata(publicFileMatch[1], { allowPublic: true });
    if (!metadata) { sendJson(res, 404, { error: { type: 'file_not_found', message: '文件不存在。' } }); return; }
    res.writeHead(200, {
      'Content-Type': metadata.mediaType || 'application/octet-stream',
      'Content-Length': metadata.bytes,
      'Content-Disposition': `inline; filename="${String(metadata.filename || metadata.id).replace(/["\r\n]/g, '_')}"`,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff'
    });
    if (req.method === 'HEAD') endStream(res);
    else await pipeline(fs.createReadStream(MEDIA_STORE.contentPath(metadata.id)), res);
    return;
  }
  if (!authorized(req)) { sendJson(res, 401, errorBody(new GatewayError('API key 无效。', { code: 'authentication_error', status: 401 }), route.includes('messages') ? 'anthropic' : 'openai')); return; }
  const protocol = route === '/v1/messages' || route === '/v1/messages/count_tokens' ? 'anthropic' : 'openai';
  const controller = new AbortController();
  activeControllers.add(controller);
  let timedOut = false;
  let releaseUpload, releaseRoute, releaseFileRequest;
  const deadline = setTimeout(() => {
    timedOut = true;
    const error = new GatewayError('网关请求超时。', { code: 'request_timeout', status: 504 });
    const logContext = requestContext();
    if (logContext) { logContext.status = error.status; logContext.code = error.code; }
    controller.abort(error);
    // Uploads may be stalled; aborting upstream alone does not end readJson.
    if (!res.headersSent) sendJson(res, 504, errorBody(error, protocol));
    else if (!res.destroyed) {
      try {
        if (route === '/v1/responses' && res[RESPONSES_FAILURE]) res[RESPONSES_FAILURE](error);
        else if (protocol === 'anthropic' && res[ANTHROPIC_FAILURE]) res[ANTHROPIC_FAILURE](error);
        else if (protocol === 'anthropic') emitAnthropicStreamError(res, error);
        else {
          sendSse(res, null, { type: 'error', error: errorBody(error, protocol).error });
          endStream(res);
        }
      } catch { res.destroy(); }
    }
  }, REQUEST_TIMEOUT);
  deadline.unref();
  res.on('finish', () => { if (timedOut) req.destroy(); });
  req.on('aborted', () => controller.abort());
  req.on('error', () => controller.abort());
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  try {
    // Wait for the dedicated pool before holding a body-admission slot.
    if (req.method === 'POST' && route.startsWith('/v1/images/')) releaseRoute = await imageSlots.acquire(controller.signal);
    if (req.method === 'POST' && route === '/v1/files') { releaseRoute = await mediaSlots.acquire(controller.signal); releaseFileRequest = await requestSlots.acquire(controller.signal); }
    if (req.method === 'POST') releaseUpload = await uploadSlots.acquire(controller.signal);
    // Claude Code probes custom providers with this lightweight endpoint.
    // Treat it as a connectivity check instead of logging a false 404 error.
    if (route === '/api/hello' && ['GET', 'POST', 'HEAD'].includes(req.method)) {
      sendJson(res, 200, { status: 'ok', name: 'antigravity-gateway', version: GATEWAY_VERSION });
      return;
    }
    // Recent Claude Code releases post local telemetry batches to the configured
    // provider base URL. The gateway does not forward telemetry; acknowledge it
    // locally so the client neither retries nor produces a misleading 404.
    if (route === '/api/event_logging/batch' && ['POST', 'HEAD'].includes(req.method)) {
      res.writeHead(204);
      endStream(res);
      return;
    }
    if (req.method === 'GET' && route === '/') {
      const models = await availableModels();
      if (!versionCache) versionCache = await getVersion({ agyPath: AGY_PATH, prefixArgs: AGY_PREFIX_ARGS }).catch(() => 'unknown');
      sendJson(res, 200, {
        name: 'antigravity-gateway', version: GATEWAY_VERSION, status: 'ok',
        listen: `http://${HOST}:${PORT}`, agy: { path: AGY_PATH, version: versionCache },
        transport: usesDirectTransport() ? 'direct' : 'agy',
        auth: usesDirectTransport() ? directAuthDescription() : 'official-agy-keyring-session',
        credential_source: credentialSourceDescription(),
        codex_model_catalog: codexCatalogPath(),
        claude_model_config: claudeConfigPath(),
        default_model: DEFAULT_MODEL,
        fast_model: preferredFastModel(models),
        models: models.length,
        transport_limits: { request_body_bytes: REQUEST_LIMIT, normalized_prompt_bytes: PROMPT_BYTE_LIMIT },
        account_pool: {
          managed_accounts: ACCOUNT_POOL.status().length,
          accounts: ACCOUNT_POOL.status()
        },
        usage: { file: USAGE_STORE.file, ...USAGE_STORE.summary() },
        capabilities: { anthropic_messages: true, openai_responses: true, chat_completions: true, image_generation: true, image_edits: true, image_understanding: true, video_understanding: true, file_uploads: true, tools_experimental: true, direct_upstream_sse: usesDirectTransport(), local_agy_session_bridge: Boolean(DIRECT_PROVIDER.localAuth?.isConfigured?.()), multi_account: true, persistent_usage: true, web_dashboard: false, management_api: Boolean(ADMIN_TOKEN), interactive_console: true, credentials_read_by_gateway: usesDirectTransport(), tool_narration: toolNarrationEnabled() }
      });
      return;
    }
    if (req.method === 'GET' && route === '/v1/models') {
      const models = await availableModels(requestUrl.searchParams.get('force') === '1');
      sendJson(res, 200, {
        ...codexCatalogBody(models),
        default_model: DEFAULT_MODEL,
        fast_model: preferredFastModel(models)
      });
      return;
    }
    if (req.method === 'POST' && route === '/v1/files') return await handleFileUpload(req, res);
    const fileMatch = route.match(/^\/v1\/files\/(file_[a-f0-9]{32})$/);
    if (req.method === 'GET' && fileMatch) {
      const metadata = await MEDIA_STORE.metadata(fileMatch[1], { scope: clientScope(req) });
      if (!metadata) throw new GatewayError('文件不存在。', { code: 'file_not_found', status: 404 });
      sendJson(res, 200, metadata);
      return;
    }
    if (req.method === 'DELETE' && fileMatch) {
      if (!await MEDIA_STORE.deleteAsync(fileMatch[1], { scope: clientScope(req) })) throw new GatewayError('文件不存在。', { code: 'file_not_found', status: 404 });
      sendJson(res, 200, { id: fileMatch[1], object: 'file', deleted: true });
      return;
    }
    if (req.method === 'POST' && route === '/v1/images/edits') return await handleImageEdit(req, res, controller.signal);
    if (req.method === 'POST' && route === '/v1/messages/count_tokens') {
      const payload = await readJson(req);
      sendJson(res, 200, { input_tokens: estimateAnthropicInputTokens(payload) }, { 'x-token-count-estimated': 'true' });
      return;
    }
    const payload = await readJson(req);
    if (req.method === 'POST' && route === '/v1/images/generations') return await handleImageGeneration(payload, req, res, controller.signal);
    if (req.method === 'POST' && route === '/v1/messages') return await handleAnthropic(payload, req, res, controller.signal);
    if (req.method === 'POST' && route === '/v1/responses') return await handleResponses(payload, req, res, controller.signal);
    if (req.method === 'POST' && route === '/v1/chat/completions') return await handleChat(payload, req, res, controller.signal);
    throw new GatewayError(`接口不存在: ${route}`, { code: 'not_found', status: 404 });
  } catch (rawError) {
    const error = mapAgyError(rawError);
    const logContext = requestContext();
    if (logContext && !timedOut) logContext.code = error.code || '';
    // Claude Code may cancel an in-flight classifier/tool request as soon as a
    // newer branch wins. That is normal client control flow, not a gateway
    // failure, and the socket is already gone so no error body can be sent.
    if (timedOut || controller.signal.aborted || res.destroyed) {
      if (process.env.ANTIGRAVITY_GATEWAY_DEBUG === '1') {
        gatewayWarn(`[Antigravity Gateway] 请求已由客户端取消 (${error.code || 'request_aborted'})`);
      }
      return;
    }
    if (logContext) {
      logContext.status = error.status || 500;
      if (error.status === 429) logContext.rateLimit = rateLimitFields(error);
    }
    const diagnostic = !hasPrivateUpstreamDetails(error) && process.env.ANTIGRAVITY_GATEWAY_DEBUG === '1' && error.details
      ? ` (${error.details})` : '';
    gatewayError(`[Antigravity Gateway Error] ${publicUpstreamMessage(error)}${diagnostic}`);
    if (!res.headersSent) {
      const retryAfter = cooldownSeconds(error);
      if (retryAfter) res.setHeader('Retry-After', String(retryAfter));
      else if (error instanceof AdmissionError && error.status === 429) res.setHeader('Retry-After', '1');
      if (['memory_budget_exceeded', 'request_too_large'].includes(error.code)) {
        res.setHeader('Connection', 'close');
        res.once('finish', () => req.destroy());
      }
      sendJson(res, error.status || 500, errorBody(error, protocol));
    }
    else if (route === '/v1/responses' && res[RESPONSES_FAILURE]) {
      res[RESPONSES_FAILURE](error);
    } else if (protocol === 'anthropic' && res[ANTHROPIC_FAILURE]) {
      res[ANTHROPIC_FAILURE](error);
    } else if (protocol === 'anthropic') {
      emitAnthropicStreamError(res, error);
    } else {
      sendSse(res, null, { type: 'error', error: errorBody(error, protocol).error });
      endStream(res);
    }
  } finally {
    clearTimeout(deadline);
    activeControllers.delete(controller);
    releaseUpload?.();
    releaseRoute?.();
    releaseFileRequest?.();
  }
}

function createServer({ directoryGuard = null } = {}) {
  if (directoryGuard) {
    DIRECT_PROVIDER.bindDirectoryGuard(directoryGuard);
    ACCOUNT_POOL.bindDirectoryGuard(directoryGuard);
  }
  const server = http.createServer((req, res) => {
    let context = null;
    const rawPath = String(req.url || '').split('?')[0].replace(/\/$/, '') || '/';
    const isApi = rawPath.startsWith('/v1/');
    const isPublicFileContent = ['GET', 'HEAD'].includes(req.method) && /^\/v1\/files\/file_[a-f0-9]{32}\/content$/.test(rawPath);
    const requiresApiAuth = isApi && req.method !== 'OPTIONS' && !isPublicFileContent;
    if (requiresApiAuth) {
      const auth = KEY_STORE.authenticate(req);
      if (auth.error) {
        sendJson(res, auth.error.status || 401, { error: { type: auth.error.code || 'authentication_error',
          message: auth.error.message || 'API key 无效。', ...rateLimitFields(auth.error) } });
        return;
      }
      context = auth.context;
    }
    const logContext = requiresApiAuth ? REQUEST_LOG.createContext(req, context) : null;
    const runHandler = () => keyContext.run(context, () => withAsyncSchemaBoundary(() => requestHandler(req, res)));
    const pending = trackTransaction(logContext ? runRequestLog(logContext, runHandler) : runHandler()).catch(() => {
      if (!res.headersSent && !res.destroyed) sendJson(res, 500, { error: { message: 'Antigravity Gateway 内部错误。' } });
      else res.destroy();
    });
    if (logContext) {
      let recorded = false;
      const recordOnce = (aborted = false) => {
        if (recorded) return;
        recorded = true;
        // SSE headers are already HTTP 200 when a later upstream failure occurs.
        if (aborted && !res.writableFinished) {
          logContext.status = logContext.status || 499;
          logContext.code = logContext.code || 'request_aborted';
        } else {
          logContext.status = logContext.status || res.statusCode;
        }
        logContext.latencyMs = Math.max(0, Date.now() - logContext.at);
        USAGE_STORE.recordRequestMetrics(logContext);
        KEY_STORE.recordLatency(logContext);
        REQUEST_LOG.record(logContext);
      };
      res.once('finish', () => recordOnce(false));
      res.once('close', () => recordOnce(true));
    }
    void pending.finally(() => { for (const release of bodyReservations.get(req) || []) release(); bodyReservations.delete(req); });
    activeRequests.add(pending);
    void pending.finally(() => activeRequests.delete(pending));
  });
  server.drainTransactions = drainTransactions;
  return server;
}

if (require.main === module) {
  if (CLI_ARGS.models || CLI_ARGS.claudeConfig) {
    return availableModels(true).then((models) => {
      console.log(CLI_ARGS.models ? displayModels(models).join('\n') : JSON.stringify(claudeConfigBody(models), null, 2));
    }).catch((error) => {
      console.error(`[Antigravity Gateway Error] ${error.message}`);
      process.exitCode = 1;
    });
  }
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    console.error('[Antigravity Gateway Error] 端口必须是 1-65535 的整数。');
    process.exitCode = 1;
    return;
  }
  if (!isLoopbackHost(HOST) && !API_KEY && !KEY_STORE.multiKey) {
    console.error('[Antigravity Gateway Error] 非本机监听必须设置 ANTIGRAVITY_GATEWAY_API_KEY 或启用 AGY_MULTI_KEY=1。');
    process.exitCode = 1;
    return;
  }
  diagnosticsEnabled = true;
  fs.mkdirSync(RUNTIME, { recursive: true, mode: 0o700 });
  const server = createServer({ directoryGuard });
  let shuttingDown = false;
  let shutdownPromise = null;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      TERMINAL?.stop();
      stopDiagnosticHeartbeat();
      diagnosticReporter('gateway_process_stopping', { pid: process.pid });
      directoryGuard.hold();
      QUOTA_MANAGER.stop();

      const quotaDrain = QUOTA_MANAGER.drain();
      const shutdownRequests = new Set([...activeRequests, ...activeTransactions, quotaDrain]);
      await gracefulShutdown({ server, controllers: activeControllers, requests: shutdownRequests, usageStore: USAGE_STORE,
        accountPool: ACCOUNT_POOL, quotaManager: QUOTA_MANAGER, proxyManager: PROXY_MANAGER,
        workers: activeWorkers, timeoutMs: Number(process.env.ANTIGRAVITY_GATEWAY_SHUTDOWN_TIMEOUT_MS || 30_000) });
      // Never hand the directory to a successor while an aborted task can still write.
      // A stuck task exits with failure and keeps ownership until process termination.
      if (!await drainTransactions(1000)) throw new Error('Shutdown transactions did not settle');
      await REQUEST_LOG.stop();
      KEY_STORE.stop();
      await quotaDrain;
      closeNativeTransport();
      DIRECT_PROVIDER.bindDirectoryGuard(null);
      ACCOUNT_POOL.bindDirectoryGuard(null);
      directoryGuard.close();
    })();
    return shutdownPromise;
  };
  const exitAfterShutdown = (code = 0) => {
    void shutdown().then(() => process.exit(code || process.exitCode || 0), error => {
      gatewayError(`[Antigravity Gateway Error] 排空退出失败：${error.message}`);
      process.exit(1);
    });
  };
  TERMINAL = new TerminalConsole({
    usageStore: USAGE_STORE,
    accountPool: ACCOUNT_POOL,
    quotaManager: QUOTA_MANAGER,
    oauthFlow: OAUTH_FLOW,
    accountStore: ACCOUNT_STORE,
    commands: {
      models: async () => displayModels(await refreshClientModelCatalogs()),
      status: async () => gatewayLog(`网关运行中：${HOST}:${PORT}，账号 ${ACCOUNT_POOL.status().length || '本地 agy'}，并发 ${requestSlots.active}/${MAX_CONCURRENCY}`),
      config: async () => [
        `Anthropic: http://${HOST}:${PORT}`,
        `OpenAI: http://${HOST}:${PORT}/v1`,
        `API Key: ${API_KEY ? '使用 ANTIGRAVITY_GATEWAY_API_KEY 的值' : 'antigravity-gateway（任意内容）'}`,
        `Claude Code 模型配置: ${claudeConfigPath()}`,
        `Codex 模型目录: ${codexCatalogPath()}`
      ].join('\n'),
      logs: async () => `后台日志目录：${path.join(CONFIG_DIR, 'logs')}`,
      stats: async () => renderUsageSummary(USAGE_STORE, ACCOUNT_POOL, QUOTA_MANAGER),
      version: async () => `Antigravity Gateway v${GATEWAY_VERSION}`,
      quit: async () => { await shutdown(); process.exit(0); }
    }
  });
  USAGE_STORE.start();
  QUOTA_MANAGER.start();
  server.requestTimeout = REQUEST_TIMEOUT + 10000;
  server.headersTimeout = 30000;
  server.listen(PORT, HOST, () => { void trackTransaction((async () => {
    diagnosticReporter('gateway_process_started', {
      pid: process.pid,
      version: GATEWAY_VERSION,
      transport: TRANSPORT,
      host: HOST,
      port: PORT,
      maxConcurrency: MAX_CONCURRENCY,
      accountCount: ACCOUNT_POOL.status().length
    });
    startDiagnosticHeartbeat();
    let models = [];
    let modelError = '';
    let localAccountImport = null;
    if (usesDirectTransport()) {
      try {
        localAccountImport = await LOCAL_ACCOUNT_IMPORTER.importIfNew();
        if (localAccountImport.status === 'imported') {
          void QUOTA_MANAGER.refreshAccount(localAccountImport.account.id, { force: true, summaryOnly: false }).catch(() => {});
        }
      } catch (error) {
        localAccountImport = { status: 'error', message: error.message };
      }
    }
    try {
      models = await refreshClientModelCatalogs();
    } catch (error) {
      modelError = error.message;
    }
    try {
      // Version detection is read-only and works for both the subprocess and
      // direct transports. Showing the real Windows CLI version is valuable
      // diagnostics even though direct mode does not invoke it per request.
      versionCache = await getVersion({ agyPath: AGY_PATH, prefixArgs: AGY_PREFIX_ARGS });
    } catch (error) {
      // Direct providers work on servers without a local CLI. An optional
      // version probe must not misreport successful model discovery as failed.
      if (!usesDirectTransport()) modelError = modelError || error.message;
    }
    gatewayLog(startupBanner({ models, modelError }));
    if (localAccountImport?.status === 'imported') {
      gatewayLog(`[Antigravity Gateway] ✅ 已将本地 agy 新账号加入账号池：${localAccountImport.account.email || localAccountImport.account.id}`);
    } else if (localAccountImport?.status === 'existing') {
      gatewayLog(`[Antigravity Gateway] 本地 agy 账号已在账号池，未重复导入：${localAccountImport.account.email || localAccountImport.account.id}`);
    } else if (localAccountImport?.status === 'removed') {
      gatewayLog(`[Antigravity Gateway] 本地 agy 账号已按用户删除设置从账号池排除：${localAccountImport.identity.email || localAccountImport.identity.subjectId}`);
    } else if (localAccountImport?.status === 'error') {
      gatewayWarn(`[Antigravity Gateway] 本地 agy 账号自动导入未完成：${localAccountImport.message}（不影响已有账号池和原有登录态）`);
    }
    if (!shuttingDown) {
      TERMINAL.showDashboard();
      TERMINAL.start();
    }
  })()).catch(error => gatewayWarn(`[Antigravity Gateway Warning] 启动初始化未完成：${error.message}`)); });
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') gatewayError(`[Antigravity Gateway Error] ${HOST}:${PORT} 已被占用，请关闭旧进程或设置 ANTIGRAVITY_GATEWAY_PORT。`);
    else gatewayError(`[Antigravity Gateway Error] ${error.message}`);
    diagnosticReporter('gateway_process_error', {
      pid: process.pid,
      errorCode: String(error.code || ''),
      message: String(error.message || error || '').slice(0, 1000)
    });
    exitAfterShutdown(1);
  });
  process.once('SIGINT', () => exitAfterShutdown());
  process.once('SIGTERM', () => exitAfterShutdown());
}

module.exports = {
  availableModels,
  claudeConfigBody,
  claudeConfigPath,
  clientSessionScope,
  clientSessionIdentity,
  codexCatalogBody,
  codexCatalogPath,
  codexModelInfo,
  createServer,
  concurrencySnapshot,
  createChatTextEmitter,
  createAnthropicTextEmitter,
  createResponsesTextEmitter,
  displayModels,
  emitAnthropicStream,
  emitChatStream,
  emitResponsesStream,
  featuredModels,
  imagesResponse,
  refreshClientModelCatalogs,
  resolveModel,
  runTurn,
  startupBanner,
  activeTransactions,
  drainTransactions
};

}

const informationQuery = [
  'help', 'version', 'serviceRequested', 'stats', 'codexCatalogPath',
  'claudeConfigPath', 'diagnoseRequest'
].some(key => CLI_ARGS[key]);
const catalogQuery = require.main === module && !informationQuery && (CLI_ARGS.models || CLI_ARGS.claudeConfig);
const daemonStart = require.main === module && !informationQuery && !catalogQuery;

if (daemonStart || catalogQuery) {
  void acquireDirectoryGuard(CONFIG_DIR).then(async guard => {
    try { await initializeGateway(guard); }
    catch (error) { guard.close(); throw error; }
    finally { if (catalogQuery) guard.close(); }
  }).catch(error => {
    if (catalogQuery && error.code === 'data_directory_busy') {
      try {
        const catalogs = createCatalogHelpers({ configDir: CONFIG_DIR });
        const file = CLI_ARGS.models ? catalogs.codexCatalogPath() : catalogs.claudeConfigPath();
        const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
        const models = CLI_ARGS.models ? snapshot.data?.map(item => item.id) : snapshot.modelPicker?.options?.map(item => item.model);
        if (!Array.isArray(models) || !models.every(model => typeof model === 'string' && model.trim())) throw Error('目录格式无效');
        console.error('[Antigravity Gateway] 数据目录正在使用，显示网关上次保存的模型目录。');
        console.log(CLI_ARGS.models ? models.join('\n') : JSON.stringify(snapshot, null, 2));
        return;
      } catch {
        console.error('[Antigravity Gateway Error] 数据目录正在使用，暂无可读取的模型目录快照。');
        process.exitCode = 1;
        return;
      }
    }
    console.error(`[Antigravity Gateway Error] ${error.message}`);
    process.exitCode = 1;
  });
} else if (require.main === module) {
  try { initializeGateway(); }
  catch (error) {
    console.error(`[Antigravity Gateway Error] ${error.message}`);
    process.exitCode = 1;
  }
} else initializeGateway();
