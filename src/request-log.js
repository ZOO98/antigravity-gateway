'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { reverseLines, forwardLines } = require('./log-reader');
const { resolveClientIp } = require('./client-ip');
const { safeRetryAfter } = require('./agy-upstream-error');
const { pipeline } = require('node:stream/promises');
const { AsyncLocalStorage } = require('node:async_hooks');

const context = new AsyncLocalStorage();
const FLUSH_BYTES = 64 * 1024;
const FLUSH_MS = 200;

function dayKey(timestamp) {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function requestContext() {
  return context.getStore() || null;
}

function runRequestLog(entry, callback) {
  return context.run(entry, callback);
}

const UPSTREAM_429_REASONS = new Set([
  'RESOURCE_EXHAUSTED', 'QUOTA_EXHAUSTED', 'RATE_LIMIT_EXCEEDED',
  'CAPACITY_EXHAUSTED', 'MODEL_CAPACITY_EXHAUSTED', 'CONCURRENT_REQUESTS_EXCEEDED'
]);
const UPSTREAM_429_DETAIL_TYPES = new Map([
  ['type.googleapis.com/google.rpc.ErrorInfo', 'ErrorInfo'],
  ['type.googleapis.com/google.rpc.RetryInfo', 'RetryInfo'],
  ['type.googleapis.com/google.rpc.QuotaFailure', 'QuotaFailure']
]);

function safeUpstream429(response, body) {
  let parsed = body;
  if (typeof body === 'string') {
    try { parsed = body.length <= 65_536 ? JSON.parse(body) : null; }
    catch { parsed = null; }
  }
  const error = parsed?.error || parsed?.response?.error;
  const details = [];
  for (const detail of Array.isArray(error?.details) ? error.details.slice(0, 8) : []) {
    const type = UPSTREAM_429_DETAIL_TYPES.get(detail?.['@type']);
    if (!type) continue;
    const safe = { type };
    if (type === 'ErrorInfo' && UPSTREAM_429_REASONS.has(detail.reason)) safe.reason = detail.reason;
    if (type === 'RetryInfo' && typeof detail.retryDelay === 'string' && /^\d{1,9}(?:\.\d{1,9})?s$/.test(detail.retryDelay)) {
      safe.retryDelay = detail.retryDelay;
    }
    details.push(safe);
  }
  return {
    httpStatus: response?.status === 429 ? 429 : response?.status === 200 ? 200 : null,
    retryAfter: safeRetryAfter(response?.headers?.get('retry-after')),
    rpcStatus: error?.status === 'RESOURCE_EXHAUSTED' ? error.status : null,
    rpcCode: error?.code === 8 || error?.code === 429 ? error.code : null,
    details
  };
}

function observeUpstream429(provider, model, owner) {
  const entry = requestContext();
  let first, scope;
  return (response, body) => {
    const current = safeUpstream429(response, body);
    if (entry) {
      entry.upstream429Count = (entry.upstream429Count || 0) + 1;
      entry.firstUpstream429 ||= current;
      if (owner) {
        scope ||= crypto.createHash('sha256').update(JSON.stringify([model, owner])).digest('hex');
        entry.upstream429Scopes ||= new WeakMap();
        let scopes = entry.upstream429Scopes.get(provider);
        if (!scopes) entry.upstream429Scopes.set(provider, scopes = new Map());
        if (!scopes.has(scope)) scopes.set(scope, current);
        first = scopes.get(scope);
      }
    }
    first ||= current;
    return { upstream429: current, firstUpstream429: first };
  };
}

function recordUpstreamFailure(response, body, upstreamIndex) {
  const entry = requestContext();
  if (!entry) return;
  entry.upstreamFailures ||= [];
  if (entry.upstreamFailures.length >= 16) return;
  let error;
  try { error = typeof body === 'string' && body.length <= 65536 ? JSON.parse(body)?.error : null; }
  catch { error = null; }
  entry.upstreamFailures.push({
    httpStatus: response.status,
    upstreamIndex,
    retryAfter: safeRetryAfter(response.headers?.get('retry-after')),
    rpcStatus: ['UNAVAILABLE', 'RESOURCE_EXHAUSTED', 'PERMISSION_DENIED', 'INVALID_ARGUMENT', 'UNAUTHENTICATED'].includes(error?.status) ? error.status : null,
    reasons: [...new Set((Array.isArray(error?.details) ? error.details : [])
      .filter(d => d?.['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' && UPSTREAM_429_REASONS.has(d.reason))
      .map(d => d.reason))]
  });
}

const KNOWN_IDENTITY_CLIENTS = new Set(['claude', 'codex', 'hermes', 'dsh', 'pi']);
const KNOWN_CLIENT_PROFILES = new Set([
  'codex-exec-0.159.2', 'codex-exec-0.167.2',
  'claude-code-2.1.284', 'claude-code-2.1.285', 'claude-code-2.1.304', 'claude-code-generic',
  'hermes-0.21.7-captured', 'dsh-0.2.1-captured'
]);

// Persist counts and bounded protocol values only. Never serialize message text,
// tool names, schemas, signatures, project identifiers or arbitrary metadata.
function recordConversionSummary(normalized, request, diagnostics = {}) {
  const entry = requestContext();
  if (!entry) return;
  const roles = { user: 0, assistant: 0, other: 0 };
  for (const message of normalized.messages || []) {
    roles[Object.hasOwn(roles, message.role) ? message.role : 'other']++;
  }
  const wire = { messages: 0, parts: 0, calls: 0, signedCalls: 0, results: 0, media: 0 };
  for (const content of request.contents || []) {
    wire.messages++;
    for (const part of content.parts || []) {
      wire.parts++;
      if (part.functionCall) {
        wire.calls++;
        if (part.thoughtSignature) wire.signedCalls++;
      }
      if (part.functionResponse) wire.results++;
      if (part.inlineData || part.fileData) wire.media++;
    }
  }
  const mode = request.toolConfig?.functionCallingConfig?.mode;
  const thinking = request.generationConfig?.thinkingConfig;
  const rawClient = diagnostics.identityClient;
  const identityProfile = KNOWN_IDENTITY_CLIENTS.has(rawClient) ? rawClient : null;
  const clientProfile = KNOWN_CLIENT_PROFILES.has(diagnostics.clientProfile) ? diagnostics.clientProfile : null;
  const toolViews = { direct: 0, json: 0, native: 0, service: 0, legacy: 0 };
  for (const record of Array.isArray(diagnostics.toolRecords) ? diagnostics.toolRecords : []) {
    for (const view of Array.isArray(record?.views) ? record.views : []) {
      if (view?.mode === 'mcp-direct') toolViews.direct++;
      else if (view?.mode === 'mcp-json') toolViews.json++;
      else if (view?.mode === 'native') toolViews.native++;
      else if (view?.mode === 'native-service') toolViews.service++;
      else if (view?.mode === 'mcp-legacy') toolViews.legacy++;
    }
  }
  entry.conversion = {
    roles,
    instructionBlocks: normalized.instructionMessages?.length || 0,
    hasTopLevelInstructions: Boolean(normalized.instructions),
    hasWireSystemInstruction: Boolean(request.systemInstruction),
    wireSystemChars: (request.systemInstruction?.parts || []).reduce((n, part) => n + (typeof part.text === 'string' ? part.text.length : 0), 0),
    maxOutputTokens: Number.isSafeInteger(request.generationConfig?.maxOutputTokens) ? request.generationConfig.maxOutputTokens : null,
    clientTools: normalized.tools?.length || 0,
    wireDeclarations: (request.tools || []).reduce((n, item) => n + (item.functionDeclarations?.length || 0), 0),
    toolMode: ['AUTO', 'ANY', 'NONE'].includes(mode) ? mode : null,
    thinkingLevel: thinking?.thinkingLevel === 100 || ['LOW', 'MEDIUM', 'HIGH', 'MINIMAL'].includes(thinking?.thinkingLevel) ? thinking.thinkingLevel : null,
    thinkingBudget: Number.isSafeInteger(thinking?.thinkingBudget) ? thinking.thinkingBudget : null,
    identityProfile,
    clientProfile,
    envelopeApplied: Boolean(diagnostics.envelopeApplied),
    toolViews,
    schemaCache: { hits: Number(entry.schemaCacheHits) || 0, misses: Number(entry.schemaCacheMisses) || 0 },
    wire
  };
}

class RequestLog {
  constructor({ configDir, now = () => Date.now(), retentionDays = 30, maxBytes = 500 * 1024 * 1024 } = {}) {
    this.directory = path.join(configDir, 'logs', 'requests');
    this.now = now;
    this.retentionDays = Math.max(1, Number(retentionDays) || 30);
    this.maxBytes = Math.max(16 * 1024 * 1024, Number(maxBytes) || 500 * 1024 * 1024);
    this.pending = new Map();
    this.pendingBytes = 0;
    this.timer = setInterval(() => this.flush(), FLUSH_MS);
    this.timer.unref?.();
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), 3600000);
    this.pruneTimer.unref?.();
  }

  createContext(req, key) {
    return {
      at: this.now(),
      requestId: `req_${crypto.randomBytes(6).toString('hex')}`,
      method: String(req.method || 'GET'),
      path: String(req.url || '').split('?')[0],
      keyId: key?.id || '',
      keyName: key?.name || '',
      ip: resolveClientIp(req),
      ua: String(req.headers['user-agent'] || '').slice(0, 120),
      model: '',
      upstreamModel: '',
      account: '',
      stream: false,
      status: 0,
      code: '',
      latencyMs: 0,
      ttftMs: null,
      usage: null
    };
  }

  record(entry) {
    if (!entry || !entry.requestId) return;
    const day = dayKey(entry.at || this.now());
    const usage = entry.usage || {};
    const line = JSON.stringify({
      ts: entry.at,
      id: entry.requestId,
      key: entry.keyId || '',
      keyName: entry.keyName || '',
      model: entry.model || '',
      upstreamModel: entry.upstreamModel || '',
      account: entry.account || '',
      status: entry.status || 0,
      code: entry.code || '',
      latencyMs: Math.max(0, Number(entry.latencyMs) || 0),
      ttftMs: entry.ttftMs ?? null,
      stream: Boolean(entry.stream),
      input: Number(usage.input_tokens) || 0,
      output: Number(usage.output_tokens) || 0,
      cached: Number(usage.cache_read_tokens) || 0,
      thinking: Number(usage.thinking_tokens) || 0,
      total: Number(usage.total_tokens) || 0,
      ip: entry.ip || '',
      ua: entry.ua || '',
      tools: Number(entry.toolCount) || 0,
      mapped: Number(entry.mappedCount) || 0,
      bytes: Number(entry.bytes) || 0,
      ...(entry.upstreamFailures?.length ? { upstreamFailures: entry.upstreamFailures } : {}),
      ...(entry.emptyUpstreamResponse ? { emptyUpstreamResponse: true } : {}),
      ...(entry.conversion ? { conversion: entry.conversion } : {}),
      ...(entry.rateLimit ? {
        rateLimit: entry.rateLimit,
        upstreamGenerationAttempts: entry.upstreamGenerationAttempts || 0
      } : {}),
      ...(entry.firstUpstream429 ? { upstream429: entry.firstUpstream429 } : {}),
      ...(entry.firstUpstream429 || entry.rateLimit ? { upstream429Count: entry.upstream429Count || 0 } : {})
    });
    if (this.pendingBytes + Buffer.byteLength(line) > 256 * 1024) { this.dropped = (this.dropped || 0) + 1; return; }
    const bucket = this.pending.get(day) || [];
    bucket.push(line);
    this.pending.set(day, bucket);
    this.pendingBytes += Buffer.byteLength(line) + 1;
    if (this.pendingBytes >= FLUSH_BYTES) this.flush();
  }

  flush() {
    if (this.writing || this.clearing || !this.pending.size) return this.writing;
    const batch = this.pending;
    this.pending = new Map();
    this.pendingBytes = 0;
    this.writing = (async () => {
      try {
        await fs.promises.mkdir(this.directory, { recursive: true, mode: 0o700 });
        for (const [day, lines] of batch) await fs.promises.appendFile(path.join(this.directory, `${day}.jsonl`), `${lines.join('\n')}\n`, { mode: 0o600 });
      } catch {
        this.writeFailures = (this.writeFailures || 0) + 1;
      } finally { this.writing = null; }
    })();
    return this.writing;
  }

  async worker(operation, options) {
    if (this.readerBusy) throw Object.assign(new Error('日志查询繁忙，请稍后重试。'), { status: 503, code: 'log_busy' });
    this.readerBusy = true;
    try {
      await this.writing;
      await this.flush();
      if (operation === 'clear') this.clearing = true;
      return await new Promise((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: { operation, directory: this.directory, now: this.now(), options }, resourceLimits: { maxOldGenerationSizeMb: 48 } });
        const timer = setTimeout(() => { worker.terminate(); reject(new Error('日志操作超时。')); }, 15000);
        worker.once('message', message => { clearTimeout(timer); if (message.error) reject(new Error(message.error)); else resolve(message.data); });
        worker.once('error', error => { clearTimeout(timer); reject(error); });
        worker.once('exit', code => { clearTimeout(timer); if (code) reject(new Error('日志查询未完成。')); });
      });
    } finally { this.readerBusy = false; this.clearing = false; }
  }

  activity(options) { return require('./request-activity').activity(this, options); }

  async activityAsync(options) {
    const now = this.now();
    // Paging pins a snapshot time; small aggregate-only cache, no raw log retention.
    const scope = JSON.stringify([options.days, options.account]);
    const recent = this.activityCache?.get(scope);
    const stillToday = recent && Math.floor((recent.until + 28800000)/86400000) === Math.floor((now + 28800000)/86400000);
    const until = Math.min(options.until || (stillToday && now - recent.until < 5000 ? recent.until : now),now);
    const cached = recent?.until === until ? recent : null;
    const count = cached && (options.failuresOnly ? cached.failures : cached.totals).requests;
    if (cached && (options.page-1)*options.size >= count) return { summary:cached, items:[] };
    const data = await this.worker('activity', { ...options, until, pageOnly: !!cached });
    const summary = cached || data.summary;
    if (!cached) {
      this.activityCache ||= new Map();
      this.activityCache.delete(scope);
      if (this.activityCache.size >= 4) this.activityCache.delete(this.activityCache.keys().next().value);
      this.activityCache.set(scope,summary);
    }
    return { summary, items: data.items };
  }

  queryAsync(options) { return this.worker('query', options); }
  async clearAsync(options) { const result = await this.worker('clear', options); this.activityCache?.clear(); return result; }

  files() {
    try {
      return fs.readdirSync(this.directory)
        .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
        .sort();
    } catch {
      return [];
    }
  }

  prune() {
    const cutoff = dayKey(this.now() - this.retentionDays * 86400_000);
    const files = this.files();
    for (const name of files) {
      if (name.slice(0, 10) < cutoff) {
        try { fs.rmSync(path.join(this.directory, name), { force: true }); } catch { /* best effort */ }
      }
    }
    let total = 0;
    const kept = this.files().map((name) => {
      const file = path.join(this.directory, name);
      let size = 0;
      try { size = fs.statSync(file).size; } catch { /* missing */ }
      return { name, file, size };
    });
    for (const item of kept) total += item.size;
    for (const item of kept) {
      if (total <= this.maxBytes) break;
      try { fs.rmSync(item.file, { force: true }); total -= item.size; } catch { /* best effort */ }
    }
  }

  query({ days = 7, key = '', model = '', status = '', ip = '', page = 1, size = 20, bulk = false } = {}) {
    const limit = Math.max(1, Math.min(bulk ? 20000 : 200, Number(size) || 20));
    const currentPage = Math.max(1, Number(page) || 1);
    const now = this.now();
    const allTime = Number(days) === 0;
    const startDate = new Date(now);
    startDate.setHours(0, 0, 0, 0);
    if (allTime) startDate.setTime(0);
    else startDate.setDate(startDate.getDate() + 1 - Math.max(1, Math.min(365, Number(days) || 7)));
    const cutoff = allTime ? '' : dayKey(startDate);
    const cutoffTime = startDate.getTime();
    let bytesTruncated = false;
    const rows = [];
    let total = 0;
    let scanned = 0;
    const files = this.files().filter((name) => !cutoff || name.slice(0, 10) >= cutoff).reverse();
    for (const name of files) {
      const file = path.join(this.directory, name);
      bytesTruncated ||= fs.statSync(file).size > 32 * 1024 * 1024;
      for (const line of reverseLines(file)) {
        if (!line) continue;
        scanned += 1;
        if (scanned > 20_000) break;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (!(row.ts >= cutoffTime && row.ts <= now)) continue;
        if (key && row.key !== key && row.keyName !== key) continue;
        if (model && !String(row.model || '').toLowerCase().includes(String(model).toLowerCase())) continue;
        if (status) {
          if (status === '2xx' && !(row.status >= 200 && row.status < 300)) continue;
          else if (status === '4xx' && !(row.status >= 400 && row.status < 500)) continue;
          else if (status === '5xx' && !(row.status >= 500 && row.status < 600)) continue;
          else if (!['2xx', '4xx', '5xx'].includes(status) && String(row.status) !== String(status)) continue;
        }
        if (ip && !String(row.ip || '').startsWith(String(ip))) continue;
        rows.push(row);
        total += 1;
      }
      if (scanned > 20_000) break;
    }
    rows.sort((left, right) => Number(right.ts) - Number(left.ts));
    const start = (currentPage - 1) * limit;
    return { from: startDate.toISOString(), to: new Date(now).toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      items: rows.slice(start, start + limit), total, page: currentPage, size: limit, hasMore: start + limit < total, truncated: bytesTruncated || scanned > 20000 };
  }

  exportCsv({ file, accountLabels = {}, ...options }) {
    const data = this.query({ ...options, page: 1, size: 20000, bulk: true });
    const fields = ['ts', 'id', 'keyName', 'model', 'upstreamModel', 'account', 'status', 'latencyMs', 'ttftMs', 'stream', 'input', 'output', 'cached', 'thinking', 'total', 'ip'];
    const cell = value => `"${String(value ?? '').replace(/^[=+@-]/, "'$&").replace(/"/g, '""')}"`;
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeSync(fd, '\uFEFF' + fields.join(',') + '\r\n');
      for (const row of data.items) fs.writeSync(fd, fields.map(field => cell(field === 'account' ? accountLabels[row.account] || (row.account ? '已移除账号' : '') : row[field])).join(',') + '\r\n');
    } finally { fs.closeSync(fd); }
    return { rows: data.items.length, truncated: data.truncated };
  }

  async streamCsv(res, options) {
    await fs.promises.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, `.export-${crypto.randomUUID()}.csv`);
    try {
      const result = await this.worker('exportCsv', { ...options, file });
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="agy-request-logs.csv"', 'Cache-Control': 'no-store', 'X-Agy-Export-Rows': String(result.rows), 'X-Agy-Export-Truncated': String(Boolean(result.truncated)) });
      await pipeline(fs.createReadStream(file), res);
    } finally { await fs.promises.rm(file, { force: true }); }
  }

  clear({ before } = {}) {
    const cutoffTime = before ? Date.parse(before) : this.now();
    if (!Number.isFinite(cutoffTime) || cutoffTime > this.now()) throw Object.assign(new Error('清理时间无效或晚于当前时间。'), { status: 400, code: 'invalid_before' });
    const cutoff = dayKey(cutoffTime);
    let removed = 0;
    for (const name of this.files()) {
      const day = name.slice(0, 10);
      if (day < cutoff) {
        try { fs.rmSync(path.join(this.directory, name), { force: true }); removed += 1; } catch { /* best effort */ }
      } else if (day === cutoff) {
        const file = path.join(this.directory, name);
        try {
          const temporary = `${file}.clear-${process.pid}`;
          const fd = fs.openSync(temporary, 'w', 0o600);
          let kept = 0;
          try {
            for (const line of forwardLines(file)) {
              try { if (Number(JSON.parse(line).ts) >= cutoffTime) { fs.writeSync(fd, `${line}\n`); kept++; } } catch { /* malformed row */ }
            }
          } finally { fs.closeSync(fd); }
          if (kept) fs.renameSync(temporary, file);
          else { fs.rmSync(temporary, { force: true }); fs.rmSync(file, { force: true }); removed++; }
        } catch { /* best effort */ }
      }
    }
    return { before: new Date(Number.isFinite(cutoffTime) ? cutoffTime : this.now()).toISOString(), removedFiles: removed };
  }

  async stop() {
    clearInterval(this.timer);
    clearInterval(this.pruneTimer);
    await this.writing;
    await this.flush();
  }
}

module.exports = { RequestLog, requestContext, runRequestLog, observeUpstream429, recordUpstreamFailure, recordConversionSummary };

if (!isMainThread && workerData) {
  const log = Object.create(RequestLog.prototype);
  log.directory = workerData.directory;
  log.now = () => workerData.now;
  try { parentPort.postMessage({ data: log[workerData.operation](workerData.options) }); }
  catch (error) { parentPort.postMessage({ error: error.message }); }
}
