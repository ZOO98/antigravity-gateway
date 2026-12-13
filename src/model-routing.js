'use strict';

// 显式「模型 → 账号」路由表（model-routes.json）。
//
// 背景说明：
//   1. 全池 15 个启用账号里，只有 example-account@example.com 的目录含
//      gemini-4-hydrogen-{low,medium,high,xhigh}；其余 14 个账号目录只有
//      gemini-4-hydrogen-disabled（上游的禁用占位条目）。
//   2. 账号池的 supportedModels 精确匹配本可挡住误路由，但目录探测失败时
//      ensureModelCatalogs 会把 supportedModels 置 null，而 null 在
//      isEntryEligible 里的语义是「全模型支持」——这就是氢模型请求偶尔被
//      打到无权限账号的唯一窗口。
//   3. 唯一支撑账号被上游 Resource exhausted 后进入冷却，池子瞬间无候选，
//      客户端表现为超时。
//
// 本模块只做一件事：把「某个模型只允许哪些账号」变成显式、可运维、可热加载
// 的白名单。命中白名单时路由表是权威，目录探测结果只作参考，探测失败也不会
// 退化成「全账号支持」。

const fs = require('node:fs');
const path = require('node:path');

const ROUTE_FILE_NAME = 'model-routes.json';
const RELOAD_INTERVAL_MS = 2_000;

function escapeRegExp(value) {
  return String(value).replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function patternToRegExp(pattern) {
  // 只支持 * 与 ? 两种通配，其余字符一律按字面量处理。
  const source = escapeRegExp(pattern).replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${source}$`, 'i');
}

function normalizePatterns(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return [...new Set(list.map((item) => String(item || '').trim()).filter(Boolean))];
}

function normalizeAccounts(value) {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === 'object'
      ? (Array.isArray(value.accounts) ? value.accounts : [])
      : typeof value === 'string'
        ? value.split(',')
        : [];
  return [...new Set(list.map((item) => String(item || '').trim().toLowerCase()).filter(Boolean))];
}

function accountKeys(account = {}) {
  const keys = [];
  if (account.id) keys.push(String(account.id).trim().toLowerCase());
  if (account.email) keys.push(String(account.email).trim().toLowerCase());
  if (account.subjectId) keys.push(String(account.subjectId).trim().toLowerCase());
  return keys.filter(Boolean);
}

class ModelRouteTable {
  constructor(file, { fsImpl = fs, now = () => Date.now() } = {}) {
    this.file = file || '';
    this.fs = fsImpl;
    this.now = now;
    this.rules = [];
    this.loadedAt = 0;
    this.mtimeMs = -1;
    this.lastError = '';
    this.lastLoadOk = false;
  }

  // 返回是否有变化（变化时需要重建 modelSupporters）。
  load(force = false) {
    if (!this.file) return false;
    const now = this.now();
    if (!force && now - this.loadedAt < RELOAD_INTERVAL_MS) return false;
    this.loadedAt = now;
    let stat;
    try {
      stat = this.fs.statSync(this.file);
    } catch (error) {
      // 文件不存在是合法状态：没有白名单时行为与改造前完全一致。
      if (this.rules.length || this.mtimeMs !== -1) {
        this.rules = [];
        this.fallbacks = [];
        this.mtimeMs = -1;
        this.lastLoadOk = false;
        this.lastError = '';
        return true;
      }
      return false;
    }
    if (!force && stat.mtimeMs === this.mtimeMs) return false;
    let raw;
    try {
      raw = JSON.parse(this.fs.readFileSync(this.file, 'utf8') || '{}');
    } catch (error) {
      // 解析失败保留上一次成功的规则，避免运维写坏文件导致路由瞬时放开。
      this.lastError = `model-routes.json 解析失败：${error.message}`;
      this.lastLoadOk = false;
      return false;
    }
    const routes = raw && typeof raw === 'object' ? (raw.routes || raw.models || {}) : {};
    const rules = [];
    for (const [pattern, value] of Object.entries(routes && typeof routes === 'object' ? routes : {})) {
      const accounts = normalizeAccounts(value);
      const denyIps = normalizePatterns(value && typeof value === 'object' ? (value.denyIps || value.deny_ips) : []);
      const name = String(pattern || '').trim();
      if (!name || (!accounts.length && !denyIps.length)) continue;
      rules.push({
        pattern: name,
        matcher: patternToRegExp(name),
        accounts: new Set(accounts),
        denyIps: denyIps.map((item) => patternToRegExp(item))
      });
    }
    // 模型级自动降级表：某模型整池不可用时（典型场景＝单支撑
    // 账号被上游分钟级配额打进冷却），用运维显式声明的替身模型完成本次请求，
    // 避免客户端在 6 次重试里等十分钟才拿到 429。未声明 fallbacks 时零行为变化。
    const fallbackSource = raw && typeof raw === 'object' ? (raw.fallbacks || raw.fallbackModels || {}) : {};
    const fallbacks = [];
    for (const [pattern, target] of Object.entries(fallbackSource && typeof fallbackSource === 'object' ? fallbackSource : {})) {
      const name = String(pattern || '').trim();
      // 值可以是字符串，也可以是降级链数组：
      // "x": ["m1","m2"] = 首个替身整池也不可用时继续试下一个，逐级下探。
      const list = Array.isArray(target) ? target : [target];
      const targets = list.map((item) => String(item || '').trim()).filter(Boolean);
      if (!name || !targets.length) continue;
      fallbacks.push({ pattern: name, matcher: patternToRegExp(name), targets, target: targets[0] });
    }
    fallbacks.sort((a, b) => (b.pattern.replace(/[*?]/g, '').length - a.pattern.replace(/[*?]/g, '').length)
      || (b.matcher.source.length - a.matcher.source.length));
    this.fallbacks = fallbacks;

    // 具体模型名优先于通配，长模式优先，保证 gemini-4-hydrogen-high 的
    // 专属规则不会被 gemini-4-* 的宽规则盖掉。
    rules.sort((a, b) => (b.pattern.replace(/[*?]/g, '').length - a.pattern.replace(/[*?]/g, '').length)
      || (Number(b.matcher.source.length) - Number(a.matcher.source.length)));
    this.rules = rules;
    this.mtimeMs = stat.mtimeMs;
    this.lastError = '';
    this.lastLoadOk = true;
    return true;
  }

  match(model) {
    const name = String(model || '').trim();
    if (!name || !this.rules.length) return null;
    return this.rules.find((rule) => rule.matcher.test(name)) || null;
  }

  allows(rule, account = {}) {
    if (!rule) return true;
    if (!rule.accounts.size) return true;
    return accountKeys(account).some((key) => rule.accounts.has(key));
  }

  // 模型级降级目标：返回首个替身模型 id；未声明返回空串。
  fallbackFor(model) {
    return this.fallbackChain(model)[0] || '';
  }

  // 模型级降级链：按声明顺序返回全部替身模型 id。
  fallbackChain(model) {
    const name = String(model || '').trim();
    if (!name || !Array.isArray(this.fallbacks) || !this.fallbacks.length) return [];
    const rule = this.fallbacks.find((item) => item.matcher.test(name));
    if (!rule) return [];
    return Array.isArray(rule.targets) && rule.targets.length ? rule.targets.slice() : (rule.target ? [rule.target] : []);
  }

  // 来源 IP 拒绝表：只切断指定来源对该模型的访问，不影响它用其它模型。
  denies(rule, ip) {
    if (!rule || !rule.denyIps?.length) return false;
    // 回环/双栈连接会带 ::ffff: 前缀，先归一成裸 IPv4 再比对。
    const value = String(ip || '').trim().replace(/^::ffff:/i, '');
    return Boolean(value) && rule.denyIps.some((matcher) => matcher.test(value));
  }

  describe() {
    return {
      file: this.file,
      loaded: this.lastLoadOk,
      error: this.lastError,
      rules: this.rules.map((rule) => ({ pattern: rule.pattern, accounts: [...rule.accounts], denyIps: rule.denyIps.map((matcher) => matcher.source) })),
      fallbacks: (this.fallbacks || []).map((rule) => ({ pattern: rule.pattern, to: rule.target, chain: (rule.targets || []).slice() }))
    };
  }
}

module.exports = { ModelRouteTable, ROUTE_FILE_NAME, patternToRegExp, accountKeys };
