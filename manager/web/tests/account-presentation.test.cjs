'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const source = fs.readFileSync(path.join(__dirname, '../lib/account-presentation.ts'), 'utf8');
const argonSource = fs.readFileSync(path.join(__dirname, '../lib/argon.ts'), 'utf8');
const compileTs = (code) => ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const argonHelpers = {};
new Function('exports', compileTs(argonSource))(argonHelpers);
const helpers = {};
new Function('exports', 'require', compileTs(source))(helpers, (id) => (id === './argon' ? argonHelpers : require(id)));
const { accountHealth, accountPlan, quotaIsStale, matchesAccountFilter, resetTimeLabel } = helpers;
const base = { enabled: false, state: 'disabled', healthReason: '', healthMessage: '', lastError: '', lastSuccessAt: '', quota: null };

test('labels are separate from provider plans', () => {
  assert.equal(helpers.tierLabel(base), '未分类');
  assert.deepEqual(helpers.ADMIN_TIERS.slice(1).map(({ id }) => helpers.tierLabel({ adminTier: id })),
    ['Ultra 20×', 'Ultra 5×', '付费 Pro', '试用 Pro', 'Free']);
  assert.equal(accountPlan({ ...base, quota: { plan: 'free' }, adminTier: 'paidPro' }), 'Starter · 免费');
});

test('manual TOS reminder uses cached time with a 6-hour threshold', () => {
  const start = Date.parse('2026-01-01T00:00Z');
  const tos = { ...base, lastError: 'TOS_VIOLATION', healthCheckedAt: new Date(start).toISOString() };
  assert.equal(helpers.tosReviewDue(tos, start + 21600000 - 1), false);
  assert.equal(helpers.tosReviewDue(tos, start + 21600000), true);
  assert.equal(helpers.tosReviewDue({ ...tos, healthCheckedAt: '' }, start), true);
  assert.equal(helpers.tosReviewDue(tos, start - 1), true);
  assert.equal(helpers.tosReviewDue(base, start), false);
});

test('region totals count every visible binding once, including missing and ambiguous names', () => {
  const proxies = ['香港', 'Azure Tokyo', 'Seoul', 'Ohio', 'Hong Kong / Tokyo'].map((name, i) => ({ name, id: String(i) }));
  const bindings = { a: '0', b: '1', 'robin:c': '2', d: '3', e: '4', f: 'unknown' };
  const items = [...'abcdefg'].map(id => ({ ...base, id, providerType: id === 'c' ? 'robin' : 'cloudcode' }));
  assert.deepEqual(Object.fromEntries(helpers.regionSummary(items, { bindings, proxies })),
    { 香港: 1, 东京: 1, 首尔: 1, 俄亥俄: 1, 其他或未知: 2, 默认出口: 1 });
});

test('pausing an account keeps health and TOS separate and defaults healthy when no issue is detected', () => {
  const tos = { ...base, healthState: 'access_denied', lastError: '403 TOS_VIOLATION' };
  assert.equal(accountHealth(tos).key, 'tos');
  assert.equal(matchesAccountFilter(tos, 'tos'), true);
  assert.equal(matchesAccountFilter(tos, 'disabled'), true);
  assert.equal(matchesAccountFilter(tos, 'healthy'), false);
  assert.equal(accountHealth({ ...tos, enabled: true, state: 'available' }).key, 'tos');
  assert.equal(accountHealth({ ...base, healthState: 'access_denied', healthReason: 'account_access_denied' }).label, '访问受限');
  assert.equal(accountHealth({ ...base, lastError: '403 PERMISSION_DENIED' }).key, 'healthy', 'generic 403 alone does not trigger false error');
  assert.equal(accountHealth(base).label, '健康');
  assert.equal(accountHealth({ ...base, healthState: 'available', lastSuccessAt: '2026-11-26T01:00:00Z' }).key, 'healthy');
});

test('plans prefer explicit upstream data and fall back calmly without alarming labels', () => {
  assert.equal(accountPlan({ ...base, quota: { plan: 'g1-ultra-tier' } }), 'Google AI Ultra');
  assert.equal(accountPlan({ ...base, quota: { plan: 'g1-pro-tier' } }), 'Google AI Pro');
  assert.equal(accountPlan({ ...base, quota: { plan: 'free-tier' } }), 'Starter · 免费');
  assert.equal(accountPlan({ ...base, adminTier: 'paidPro', quota: { groups: [] } }), '付费 Pro');
  assert.equal(accountPlan({ ...base, quota: { groups: [] } }), '正常');
});

test('expired quota and elapsed reset times never imply replenished balance', () => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  assert.equal(quotaIsStale({ expiresAt: '2029-12-31T23:59:00Z' }, now), true);
  assert.equal(quotaIsStale({ expiresAt: '2030-01-02T00:00:00Z' }, now), false);
  assert.equal(quotaIsStale({ stale: true }, now), true);
  assert.equal(resetTimeLabel('2029-12-31T23:59:00Z', now), '已到重置时间，待刷新');
  assert.equal(resetTimeLabel('2030-01-01T01:30:00Z', now), '1 小时 30 分后重置');
  assert.equal(resetTimeLabel('', now), '重置时间未知');
});


test('tier marks are square monograms and every tier has a distinct identity', () => {
  const marks = ['ultra20x', 'ultra5x', 'paidPro', 'trialPro', 'free', ''].map((adminTier) => helpers.tierMark({ adminTier }));
  assert.deepEqual(marks.map((m) => m.id), ['ultra20x', 'ultra5x', 'paidPro', 'trialPro', 'free', 'none']);
  assert.equal(new Set(marks.map((m) => `${m.glyph}/${m.caption}`)).size, marks.length);
  assert.equal(helpers.tierMark({ adminTier: 'bogus' }).id, 'none');
});

test('schedule state separates keepalive-only from paused and active', () => {
  assert.equal(helpers.scheduleState({ enabled: true, keepaliveOnly: false }), 'active');
  assert.equal(helpers.scheduleState({ enabled: false, keepaliveOnly: false }), 'paused');
  assert.equal(helpers.scheduleState({ enabled: true, keepaliveOnly: true }), 'keepalive');
  assert.equal(helpers.scheduleState({ enabled: false, keepaliveOnly: true }), 'keepalive');
  assert.equal(helpers.matchesSchedule({ ...base, keepaliveOnly: true }, 'paused'), false);
  assert.equal(helpers.matchesTier({ ...base }, ''), true);
  assert.equal(helpers.matchesTier({ ...base, adminTier: 'free' }, 'all'), true);
});

test('plan mismatch only fires when upstream states a plan that contradicts the label', () => {
  assert.equal(helpers.tierPlanMismatch({ ...base, adminTier: 'paidPro', quota: { plan: 'g1-pro-tier' } }), '');
  assert.equal(helpers.tierPlanMismatch({ ...base, adminTier: 'trialPro', quota: { plan: 'free-tier' } }) !== '', true);
  assert.equal(helpers.tierPlanMismatch({ ...base, adminTier: 'ultra5x', quota: { plan: 'g1-ultra-tier' } }), '');
  assert.equal(helpers.tierPlanMismatch({ ...base, adminTier: 'free', quota: null }), '');
  assert.equal(helpers.tierPlanMismatch({ ...base, adminTier: '', quota: { plan: 'g1-pro-tier' } }), '');
});

test('stored filters are restored only when every value is known', () => {
  assert.deepEqual(helpers.parseStoredFilters(null), { tier: 'all', health: 'all', schedule: 'all' });
  assert.deepEqual(helpers.parseStoredFilters('{"tier":"trialPro","health":"tos","schedule":"keepalive"}'), { tier: 'trialPro', health: 'tos', schedule: 'keepalive' });
  assert.deepEqual(helpers.parseStoredFilters('{"tier":"","health":"nope","schedule":3}'), { tier: '', health: 'all', schedule: 'all' });
  assert.deepEqual(helpers.parseStoredFilters('not json'), { tier: 'all', health: 'all', schedule: 'all' });
});

test('sortAccounts orders by tier then rotation/paused/tos status stably', () => {
  const mk = (id, patch) => ({ ...base, id, ...patch });
  const input = [
    mk('free-on', { adminTier: 'free', enabled: true, state: 'available', healthState: 'available' }),
    mk('u20-tos-off', { adminTier: 'ultra20x', enabled: false, state: 'access_denied', lastError: 'TOS_VIOLATION' }),
    mk('paid-paused', { adminTier: 'paidPro', enabled: false, state: 'disabled', healthState: 'available', lastSuccessAt: '2026-12-01T00:00:00Z' }),
    mk('trial-tos', { adminTier: 'trialPro', enabled: true, state: 'access_denied', lastError: 'TOS_VIOLATION' }),
    mk('u5-keepalive', { adminTier: 'ultra5x', enabled: true, keepaliveOnly: true, state: 'available', healthState: 'available' }),
    mk('paid-active', { adminTier: 'paidPro', enabled: true, state: 'available', healthState: 'available' }),
    mk('trial-active', { adminTier: 'trialPro', enabled: true, state: 'available', healthState: 'available' }),
    mk('u20-active', { adminTier: 'ultra20x', enabled: true, state: 'available', healthState: 'available' }),
    mk('u5-active', { adminTier: 'ultra5x', enabled: true, state: 'available', healthState: 'available' }),
    mk('paid-tos', { adminTier: 'paidPro', enabled: true, state: 'access_denied', lastError: 'TOS_VIOLATION' }),
    mk('unclassified', { adminTier: '', enabled: true, state: 'available', healthState: 'available' }),
    mk('paid-err-off', { adminTier: 'paidPro', enabled: false, state: 'authentication_error', healthState: 'authentication_error' }),
    mk('trial-paused', { adminTier: 'trialPro', enabled: false, state: 'disabled' })
  ];
  assert.deepEqual(helpers.sortAccounts(input).map((a) => a.id), [
    'u20-active',
    'u20-tos-off',
    'u5-active',
    'u5-keepalive',
    'paid-active',
    'paid-paused',
    'paid-tos',
    'paid-err-off',
    'trial-active',
    'trial-paused',
    'trial-tos',
    'free-on',
    'unclassified'
  ]);
});

test('a 429 probe is shown as throttled rather than TOS or healthy', () => {
  const limited = { ...base, enabled: true, state: 'available', healthCheckedAt: '2030-01-01T01:00:00Z', healthCheckStatus: 'rate_limited', lastSuccessAt: '2030-01-01T00:00:00Z' };
  assert.equal(accountHealth(limited).label, '限流（429）');
  assert.equal(matchesAccountFilter(limited, 'tos'), false);
  assert.equal(accountHealth({ ...limited, healthCheckStatus: 'unknown' }).label, '健康');
  assert.equal(accountHealth({ ...limited, lastSuccessAt: '2030-01-01T02:00:00Z' }).label, '健康');
});
