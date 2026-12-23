'use strict';
const { closeNativeProxy } = require('./agy-native-transport');

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ProxyAgent } = require('undici');
const { AccountStoragePermissions } = require('./account-storage-permissions');

function invalid(message, status = 400) { return Object.assign(new Error(message), { status, code: 'proxy_management_error' }); }
function decodeCredentialPart(raw) {
  if (!raw) return '';
  try { return decodeURIComponent(raw); }
  catch { throw invalid('代理认证凭据包含无效的百分号编码。'); }
}
function parseProxyCredentials(value) {
  const url = new URL(value);
  const username = decodeCredentialPart(url.username);
  const password = decodeCredentialPart(url.password);
  const authenticated = Boolean(url.username || url.password);
  const token = authenticated ? `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}` : '';
  return {
    uri: `${url.protocol}//${url.host}`,
    username,
    password,
    authenticated,
    token
  };
}
function defaultProxyAgentFactory(rawUrl) {
  const parsed = parseProxyCredentials(rawUrl);
  return parsed.authenticated
    ? new ProxyAgent({ uri: parsed.uri, token: parsed.token })
    : new ProxyAgent(parsed.uri);
}
function classifyProxyCheckError(error) {
  const status = Number(error?.statusCode || error?.status || error?.cause?.statusCode || error?.cause?.status || 0);
  const code = String(error?.code || error?.cause?.code || '').toUpperCase();
  const name = String(error?.name || error?.cause?.name || '');
  const message = `${error?.message || ''} ${error?.cause?.message || ''}`;
  if (status === 407 || /\b407\b|proxy\s+auth(?:entication)?\s+required/i.test(message)) {
    return { status: 407, errorType: 'proxy_auth_failed', error: '代理鉴权失败（HTTP 407），请检查代理用户名和密码。' };
  }
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'ETIMEDOUT'
    || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT'
    || /timed?\s*out|timeout/i.test(message)) {
    return { errorType: 'timeout', error: '代理连通性检测超时。' };
  }
  return { errorType: 'network', error: '代理连通性检测失败（网络或连接错误）。' };
}
function endpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw invalid('代理地址无效。'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.pathname !== '/' || url.search || url.hash) {
    throw invalid('代理地址须为 HTTP/HTTPS URL，不支持路径、查询参数或片段。');
  }
  // Validate percent-encoding of embedded credentials eagerly so bad URLs are rejected at save time.
  decodeCredentialPart(url.username);
  decodeCredentialPart(url.password);
  return url.href;
}
function id(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(value)) throw invalid('代理 ID 无效。');
  return value;
}

class ProxyManager {
  constructor({ configDir, fetchImpl = globalThis.fetch, agentFactory = defaultProxyAgentFactory, requireBinding = false, directoryGuard = null } = {}) {
    this.file = path.join(configDir, 'proxies.json');
    this.directoryGuard = directoryGuard;
    this.ownedRevision = null;
    this.permissions = new AccountStoragePermissions();
    this.fetchImpl = fetchImpl;
    this.agentFactory = agentFactory;
    this.agents = new Map();
    this.requireBinding = requireBinding;
    this.bindingUsers = new Map();
    this.checks = new Map();
    this.active = new Map();
    try { this.state = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw invalid('无法读取代理配置；为防止绕过绑定，拒绝启动。', 500);
      this.state = { version: 1, proxies: [], bindings: {} };
    }
    const supported = this.state.version === 1 || (this.state.version === 2 && this.state.pendingBinding);
    if (!supported || !Array.isArray(this.state.proxies) || !this.state.bindings || typeof this.state.bindings !== 'object' || Array.isArray(this.state.bindings)) throw invalid('代理配置格式错误。', 500);
    const ids = new Set();
    for (const proxy of this.state.proxies) {
      id(proxy.id); endpoint(proxy.url);
      if (ids.has(proxy.id)) throw invalid('代理 ID 重复。', 500);
      ids.add(proxy.id);
    }
    // Dangling bindings are retained and fail closed when used.
  }

  save(next) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      this.permissions.file(temporary);
      this.permissions.preserveOwner(temporary, this.file);
      fs.renameSync(temporary, this.file);
    } finally { fs.rmSync(temporary, { force: true }); }
    this.state = next;
  }

  snapshot() {
    return {
      proxies: this.state.proxies.map((proxy) => {
        const url = new URL(proxy.url);
        return { id: proxy.id, name: proxy.name, endpoint: `${url.protocol}//${url.host}`, authenticated: Boolean(url.username || url.password),
          activeRequests: this.active.get(proxy.id) || 0, health: this.checks.get(proxy.id) || null };
      }),
      bindings: { ...this.state.bindings }
    };
  }

  upsert(value) {
    if (this.state.pendingBinding) this.recoverBinding(this.accountStore);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('代理配置须为 JSON 对象。');
    const proxyId = id(value.id || crypto.randomUUID());
    const old = this.state.proxies.find((p) => p.id === proxyId);
    if (this.bindingUsers.has(proxyId) || this.active.get(proxyId)) throw invalid('代理仍有请求在途，请稍后重试。', 409);
    const proxy = { id: proxyId, name: String(value.name || old?.name || proxyId).trim().slice(0, 120), url: value.url ? endpoint(value.url) : old?.url };
    if (!proxy.url) throw invalid('请填写代理地址。');
    this.save({ ...this.state, proxies: [...this.state.proxies.filter((p) => p.id !== proxyId), proxy] });
    this.checks.delete(proxyId);
    if (old?.url !== proxy.url) this.retire(old?.url);
    return this.snapshot();
  }

  remove(proxyId) {
    if (this.state.pendingBinding) this.recoverBinding(this.accountStore);
    const proxy = this.state.proxies.find((p) => p.id === proxyId);
    if (!proxy) throw invalid('代理不存在。', 404);
    if (Object.values(this.state.bindings).includes(proxyId) || this.bindingUsers.has(proxyId) || this.active.get(proxyId)) throw invalid('代理仍被账号绑定或正在使用。', 409);
    this.save({ ...this.state, proxies: this.state.proxies.filter((p) => p.id !== proxyId) });
    this.checks.delete(proxyId); this.retire(proxy.url);
    return this.snapshot();
  }

  nextBindings(accountId, proxyId) {
    if (typeof accountId !== 'string' || !accountId || ['__proto__', 'constructor', 'prototype'].includes(accountId)) throw invalid('账号 ID 无效。');
    const previous = this.state.bindings[accountId];
    if (proxyId !== null && !this.state.proxies.some((p) => p.id === proxyId)) throw invalid('代理不存在。', 404);
    if ((previous ?? null) === proxyId) return this.state.bindings;
    if (this.bindingUsers.has(previous) || this.active.get(previous)) throw invalid('账号代理仍有请求在途，请稍后重试。', 409);
    const bindings = { ...this.state.bindings };
    if (proxyId === null) delete bindings[accountId]; else bindings[accountId] = proxyId;
    return bindings;
  }

  bind(accountId, proxyId) {
    if (this.state.pendingBinding) this.recoverBinding(this.accountStore);
    const bindings = this.nextBindings(accountId, proxyId);
    if (bindings !== this.state.bindings) this.save({ ...this.state, bindings });
    return this.snapshot();
  }

  randomizeBindings(accountIds, { proxyIds } = {}) {
    if (this.state.pendingBinding) this.recoverBinding(this.accountStore);
    const availableProxies = Array.isArray(proxyIds) && proxyIds.length
      ? this.state.proxies.filter((p) => proxyIds.includes(p.id))
      : this.state.proxies.slice();
    if (!availableProxies.length) throw invalid('没有可用的出口代理可供分配。', 400);
    const ids = [...new Set((Array.isArray(accountIds) ? accountIds : []).map((v) => String(v || '').trim()).filter(Boolean))];
    if (!ids.length) return { snapshot: this.snapshot(), updated: 0, skipped: [], counts: {} };

    const shuffle = (arr) => {
      const copy = arr.slice();
      for (let i = copy.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    };

    const shuffledProxies = shuffle(availableProxies);
    const shuffledAccounts = shuffle(ids);
    const bindings = { ...this.state.bindings };
    const skipped = [];
    const counts = Object.fromEntries(shuffledProxies.map((p) => [p.id, 0]));
    const assignable = [];

    for (const accountId of shuffledAccounts) {
      if (['__proto__', 'constructor', 'prototype'].includes(accountId)) continue;
      const previous = this.state.bindings[accountId];
      if (previous && (this.bindingUsers.has(previous) || this.active.get(previous))) {
        skipped.push(accountId);
        if (Object.hasOwn(counts, previous)) counts[previous] += 1;
        continue;
      }
      assignable.push(accountId);
    }

    // Greedy least-loaded round-robin across shuffled proxies so final counts differ by at most 1
    let updated = 0;
    for (const accountId of assignable) {
      let best = shuffledProxies[0];
      for (const candidate of shuffledProxies) {
        if (counts[candidate.id] < counts[best.id]) best = candidate;
      }
      if (bindings[accountId] !== best.id) updated += 1;
      bindings[accountId] = best.id;
      counts[best.id] += 1;
    }

    if (updated > 0 || assignable.length > 0) this.save({ ...this.state, bindings });
    const namedCounts = Object.fromEntries(shuffledProxies.map((p) => [p.name || p.id, counts[p.id]]));
    return { snapshot: this.snapshot(), updated, skipped, counts: namedCounts };
  }

  // The account rename commits the change. proxies.json stores only the
  // intended binding and a revision, so recovery never duplicates a token.
  commitBinding(store, account, name, proxyId, writeAccount) {
    const bindings = this.nextBindings(account.id, proxyId);
    if (bindings === this.state.bindings) return writeAccount();
    const revision = crypto.randomUUID();
    const pendingBinding = { accountId: account.id, name, proxyId, revision };
    // An older reader must refuse a directory whose account/binding decision is pending.
    this.save({ ...this.state, version: 2, pendingBinding });
    this.ownedRevision = revision;
    account.bindingRevision = revision;
    try {
      writeAccount(revision);
    } catch (error) {
      if (!this.recoverBinding(store)) throw error;
      return account;
    }
    this.finishBinding(bindings, true);
    return account;
  }

  finishBinding(bindings, deferCleanup = false) {
    const next = { ...this.state, version: 1, bindings };
    delete next.pendingBinding;
    try {
      this.save(next);
      this.ownedRevision = null;
    } catch (error) {
      // Keep the committed routing decision in memory, and retry the journal
      // on the next mutation or restart if final cleanup could not be written.
      this.state = { ...this.state, bindings };
      if (!deferCleanup) throw error;
    }
  }

  recoverBinding(store) {
    this.accountStore = store;
    if (this.directoryGuard && !this.directoryGuard.isActive()) {
      throw invalid('数据目录的独占守护已关闭。', 503);
    }
    const pending = this.state.pendingBinding;
    if (!pending) return;
    if (this.ownedRevision !== pending.revision && !this.directoryGuard?.coversDirectory(path.dirname(this.file))) {
      throw invalid('账号出口正在提交或等待持锁恢复，请稍后重试；停机后可运行 recover-account-binding.js。', 503);
    }
    if (typeof pending.accountId !== 'string' || !pending.accountId || ['__proto__', 'constructor', 'prototype'].includes(pending.accountId)
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(pending.revision)
      || (pending.proxyId !== null && !this.state.proxies.some(proxy => proxy.id === pending.proxyId))) {
      throw invalid('账号绑定恢复记录无效。', 500);
    }
    const committed = store.hasBindingRevision(pending.name, pending.revision);
    const bindings = { ...this.state.bindings };
    if (committed) {
      if (pending.proxyId === null) delete bindings[pending.accountId];
      else bindings[pending.accountId] = pending.proxyId;
    }
    this.finishBinding(bindings);
    return committed;
  }

  retire(url) {
    if (!url || this.state.proxies.some((p) => p.url === url)) return;
    closeNativeProxy(url);
    const agent = this.agents.get(url); this.agents.delete(url);
    if (agent) Promise.resolve(agent.close()).catch(() => {});
  }

  async via(proxy, input, init = {}, fetchImpl = this.fetchImpl) {
    let agent = this.agents.get(proxy.url);
    if (!agent) { agent = this.agentFactory(proxy.url); this.agents.set(proxy.url, agent); }
    this.active.set(proxy.id, (this.active.get(proxy.id) || 0) + 1);
    let released = false;
    const release = () => { if (!released) { released = true; this.active.set(proxy.id, Math.max(0, (this.active.get(proxy.id) || 1) - 1)); } };
    try {
      const response = await fetchImpl(input, { ...init, dispatcher: agent, nativeProxy: proxy.url });
      // Keep the binding busy until the streaming body finishes, not just headers.
      if (!response.body) { release(); return response; }
      const reader = response.body.getReader();
      const body = new ReadableStream({
        async pull(controller) {
          try { const { done, value } = await reader.read(); if (done) { release(); controller.close(); } else controller.enqueue(value); }
          catch (error) { release(); controller.error(error); }
        },
        async cancel(reason) { try { await reader.cancel(reason); } finally { release(); } }
      });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) { release(); throw error; }
  }

  boundProxy(accountId) {
    const proxyId = this.state.bindings[accountId];
    return proxyId ? this.state.proxies.find(proxy => proxy.id === proxyId) : undefined;
  }

  // Keep refresh, generation and streaming on the binding checked at admission.
  holdBinding(accountId, expected) {
    if (!expected || this.boundProxy(accountId) !== expected) throw invalid('账号出口已变更。', 503);
    return this.holdProxy(expected);
  }

  holdProxy(expected) {
    if (!this.state.proxies.includes(expected)) throw invalid('选定的出口代理已变更。', 409);
    const id = expected.id;
    this.bindingUsers.set(id, (this.bindingUsers.get(id) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = this.bindingUsers.get(id) - 1;
      if (remaining) this.bindingUsers.set(id, remaining);
      else this.bindingUsers.delete(id);
    };
  }

  accountFetch(accountId, fetchImpl = this.fetchImpl) {
    return (input, init) => {
      const proxyId = this.state.bindings[accountId];
      if (!Object.hasOwn(this.state.bindings, accountId)) {
        if (this.requireBinding) return Promise.reject(invalid('账号未绑定出口代理。', 503));
        return fetchImpl(input, init);
      }
      const proxy = this.state.proxies.find((p) => p.id === proxyId);
      if (!proxy) return Promise.reject(invalid('账号绑定代理不可用；未回落默认代理或直连。', 503));
      return this.via(proxy, input, init, fetchImpl);
    };
  }

  async check(proxyId) {
    const proxy = this.state.proxies.find((p) => p.id === proxyId);
    if (!proxy) throw invalid('代理不存在。', 404);
    const start = Date.now();
    let result;
    try {
      const response = await this.via(proxy, 'https://www.gstatic.com/generate_204', { signal: AbortSignal.timeout(10_000), redirect: 'error' });
      await response.body?.cancel();
      if (response.status === 407) {
        result = {
          ok: false,
          status: 407,
          errorType: 'proxy_auth_failed',
          checkedAt: new Date().toISOString(),
          latencyMs: Date.now() - start,
          error: '代理鉴权失败（HTTP 407），请检查代理用户名和密码。'
        };
      } else {
        result = { ok: response.status === 204, status: response.status, checkedAt: new Date().toISOString(), latencyMs: Date.now() - start };
      }
    } catch (error) {
      const classified = classifyProxyCheckError(error);
      result = {
        ok: false,
        ...(classified.status ? { status: classified.status } : {}),
        errorType: classified.errorType,
        checkedAt: new Date().toISOString(),
        latencyMs: Date.now() - start,
        error: classified.error
      };
    }
    if (this.state.proxies.find((p) => p.id === proxyId)?.url === proxy.url) this.checks.set(proxyId, result);
    return result;
  }

  async close({ force = false } = {}) { for (const url of this.agents.keys()) closeNativeProxy(url); await Promise.allSettled([...this.agents.values()].map((agent) => force && agent.destroy ? agent.destroy() : agent.close())); this.agents.clear(); }
}

module.exports = { ProxyManager, parseProxyCredentials, classifyProxyCheckError };
