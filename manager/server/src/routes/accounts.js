'use strict';

const ADMIN_TIERS = new Set(['', 'ultra20x', 'ultra5x', 'paidPro', 'trialPro', 'free']);

function providerQuery(provider) {
  const value = String(provider || '').trim();
  return value ? `?provider=${encodeURIComponent(value)}` : '';
}

function registerAccountRoutes(app, ctx) {
  const { auditWrite, fail, gateway, gatewayFail, notes, requireAdmin, requireUser } = ctx;

  app.get('/admin/api/overview', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return fail(reply, 401, 'unauthorized', '请先登录。');
    try {
      return { ok: true, data: await gateway.getOverview() };
    } catch (error) {
      return fail(reply, error.status || 503, error.code || 'gateway_unavailable', error.message || '基座不可用。');
    }
  });

  app.get('/admin/api/accounts', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return fail(reply, 401, 'unauthorized', '请先登录。');
    try {
      const data = await gateway.getAccounts();
      const noteMap = notes.all();
      return {
        ok: true,
        data: {
          ...data,
          items: (data.items || []).map((account) => ({
            ...account,
            adminTier: ADMIN_TIERS.has(account.adminTier) ? account.adminTier : (ADMIN_TIERS.has(noteMap[account.id]?.adminTier) ? noteMap[account.id].adminTier : ''),
            note: noteMap[account.id]?.text || '',
            noteUpdatedAt: noteMap[account.id]?.updatedAt || ''
          }))
        }
      };
    } catch (error) {
      return gatewayFail(reply, error);
    }
  });

  app.patch('/admin/api/accounts/:id', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const id = String(req.params.id || '');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const hasEnabled = typeof body.enabled === 'boolean';
    const hasWeight = body.weight !== undefined;
    const hasProxy = body.proxyId !== undefined;
    const hasNote = body.note !== undefined;
    const hasTier = body.adminTier !== undefined;
    const hasKeepalive = typeof body.keepaliveOnly === 'boolean';
    if (hasTier && !ADMIN_TIERS.has(body.adminTier)) return fail(reply, 400, 'invalid_admin_tier', '请选择有效的账号类型。');
    if (!hasEnabled && !hasWeight && !hasNote && !hasProxy && !hasTier && !hasKeepalive) return fail(reply, 400, 'empty_update', '没有需要更新的字段。');
    if (hasNote && (typeof body.note !== 'string' || body.note.trim().length > 500)) {
      return fail(reply, 400, 'invalid_note', '备注必须是 0-500 个字符的文本。');
    }
    const started = Date.now();
    try {
      let result = null;
      if (hasEnabled || hasWeight || hasProxy || hasTier || hasKeepalive) {
        // Older gateways return 404 for /settings before changing any fields.
        const path = `/_admin/v1/accounts/${encodeURIComponent(id)}${hasProxy ? '/settings' : ''}`;
        result = await gateway.adminRequest('PATCH', path, {
          enabled: hasEnabled ? body.enabled : undefined,
          weight: hasWeight ? body.weight : undefined,
          proxyId: body.proxyId,
          adminTier: hasTier ? body.adminTier : undefined,
          keepaliveOnly: hasKeepalive ? body.keepaliveOnly : undefined,
          provider: body.provider
        });
      }
      if (hasNote) {
        try { notes.set(id, body.note, user.username); }
        catch (error) {
          if (!result) throw error;
          auditWrite(req, user, 'account.update', id, started, 'partial', 'note_save_failed');
          return fail(reply, 503, 'account_note_save_failed', '账号调度设置已保存，备注保存失败。请重试保存备注。');
        }
      }
      auditWrite(req, user, 'account.update', id, started, 'ok', JSON.stringify({
        enabled: hasEnabled ? body.enabled : undefined,
        weight: hasWeight ? body.weight : undefined,
        proxyId: body.proxyId,
        note: hasNote ? (String(body.note || '').trim() ? 'set' : 'cleared') : undefined
      }));
      return { ok: true, data: { account: result?.account || null } };
    } catch (error) {
      auditWrite(req, user, 'account.update', id, started, 'failed');
      if (hasProxy && error.code === 'admin_route_not_found') {
        return fail(reply, 503, 'account_settings_unavailable', '当前网关不支持同时保存调度设置和出口，请更新网关。');
      }
      return gatewayFail(reply, error);
    }
  });

  app.post('/admin/api/accounts/tos-recheck', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const started = Date.now();
    try {
      const result = await gateway.adminRequest('POST', '/_admin/v1/accounts/tos-recheck', {}, { timeout: 120000 });
      auditWrite(req, user, 'account.tos_recheck', 'batch', started, 'ok');
      return { ok: true, data: result };
    } catch (error) {
      auditWrite(req, user, 'account.tos_recheck', 'batch', started, 'failed');
      return gatewayFail(reply, error);
    }
  });

  app.post('/admin/api/accounts/plan-recheck', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const accountIds = Array.isArray(body.accountIds) ? body.accountIds.map((id) => String(id || '')).filter(Boolean) : undefined;
    const started = Date.now();
    try {
      const result = await gateway.adminRequest('POST', '/_admin/v1/accounts/plan-recheck', accountIds?.length ? { accountIds } : {}, { timeout: 120000 });
      auditWrite(req, user, 'account.plan_recheck', accountIds?.length === 1 ? accountIds[0] : 'batch', started, 'ok', JSON.stringify({
        checked: result?.checked?.length || 0,
        failed: result?.failed?.length || 0
      }));
      return { ok: true, data: result };
    } catch (error) {
      auditWrite(req, user, 'account.plan_recheck', accountIds?.length === 1 ? accountIds[0] : 'batch', started, 'failed');
      return gatewayFail(reply, error);
    }
  });

  app.post('/admin/api/accounts/:id/recheck', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const id = String(req.params.id || '');
    const provider = String(req.body?.provider || req.query?.provider || '');
    const started = Date.now();
    try {
      // 本地自研（重锚）：真实推理重检需要走一次完整上游推理，
      // 上游默认 20s 仍可能误报超时，这里保持 70s。
      const result = await gateway.adminRequest('POST', `/_admin/v1/accounts/${encodeURIComponent(id)}/recheck${providerQuery(provider)}`, undefined, { timeout: 70000 });
      auditWrite(req, user, 'account.recheck', id, started, 'ok', JSON.stringify({ provider }));
      return { ok: true, data: result };
    } catch (error) {
      auditWrite(req, user, 'account.recheck', id, started, 'failed', JSON.stringify({ provider }));
      return gatewayFail(reply, error);
    }
  });

  app.delete('/admin/api/accounts/:id', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const id = String(req.params.id || '');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const provider = String(body.provider || req.query?.provider || '');
    const started = Date.now();
    try {
      const data = await gateway.adminGet('/_admin/v1/accounts');
      const account = (data.items || []).find((item) => item.id === id && (!provider || item.providerType === provider));
      if (!account) return fail(reply, 404, 'account_not_found', '账号不存在或已被删除。');
      const confirm = String(body.confirm || '').trim();
      if (confirm !== account.email && confirm !== account.emailMasked && confirm !== account.id) {
        return fail(reply, 400, 'confirm_mismatch', '请输入账号的完整邮箱或账号 ID 确认删除。');
      }
      auditWrite(req, user, 'account.delete', id, started, 'pending', JSON.stringify({ provider }));
      const result = await gateway.adminRequest('DELETE', `/_admin/v1/accounts/${encodeURIComponent(id)}${providerQuery(provider)}`);
      notes.remove(id);
      auditWrite(req, user, 'account.delete', id, started, 'ok', JSON.stringify({ provider }));
      return { ok: true, data: result };
    } catch (error) {
      auditWrite(req, user, 'account.delete', id, started, 'failed', JSON.stringify({ provider }));
      return gatewayFail(reply, error);
    }
  });

  app.put('/admin/api/accounts/:id/proxy', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const id = String(req.params.id || '');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const started = Date.now();
    try {
      const result = await gateway.adminRequest('PUT', `/_admin/v1/accounts/${encodeURIComponent(id)}/proxy`, {
        proxyId: body.proxyId === null ? null : String(body.proxyId || ''),
        provider: body.provider
      });
      auditWrite(req, user, 'account.proxy', id, started, 'ok', JSON.stringify({ proxyId: body.proxyId || 'none' }));
      return { ok: true, data: result };
    } catch (error) {
      auditWrite(req, user, 'account.proxy', id, started, 'failed', JSON.stringify({ proxyId: body.proxyId || 'none' }));
      return gatewayFail(reply, error);
    }
  });

  app.post('/admin/api/accounts/oauth/start', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const provider = String(body.provider || 'cloudcode');
    const started = Date.now();
    try {
      const result = await gateway.adminRequest('POST', '/_admin/v1/accounts/oauth/start', {
        provider,
        proxyId: String(body.proxyId || '')
      }, { timeout: 10_000 });
      auditWrite(req, user, 'account.oauth.start', provider, started, 'ok', JSON.stringify({ proxyId: body.proxyId || '' }));
      return { ok: true, data: result };
    } catch (error) {
      auditWrite(req, user, 'account.oauth.start', provider, started, 'failed');
      return gatewayFail(reply, error);
    }
  });

  app.post('/admin/api/accounts/oauth/callback', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const provider = String(body.provider || 'cloudcode');
    const started = Date.now();
    try {
      const result = await gateway.adminRequest('POST', '/_admin/v1/accounts/oauth/callback', {
        provider,
        id: String(body.id || ''),
        callback: String(body.callback || '')
      }, { timeout: 10_000 });
      auditWrite(req, user, 'account.oauth.callback', provider, started, 'ok');
      return { ok: true, data: result };
    } catch (error) {
      auditWrite(req, user, 'account.oauth.callback', provider, started, 'failed');
      return gatewayFail(reply, error);
    }
  });

  app.get('/admin/api/accounts/oauth/:id', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const provider = String(req.query?.provider || 'cloudcode');
    try {
      return { ok: true, data: await gateway.adminGet(`/_admin/v1/accounts/oauth/${encodeURIComponent(req.params.id)}${providerQuery(provider)}`) };
    } catch (error) {
      return gatewayFail(reply, error);
    }
  });

  app.post('/admin/api/accounts/oauth/:id/cancel', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const provider = String(req.body?.provider || req.query?.provider || 'cloudcode');
    const started = Date.now();
    try {
      const result = await gateway.adminRequest('POST', `/_admin/v1/accounts/oauth/${encodeURIComponent(req.params.id)}/cancel${providerQuery(provider)}`);
      auditWrite(req, user, 'account.oauth.cancel', provider, started, 'ok');
      return { ok: true, data: result };
    } catch (error) {
      auditWrite(req, user, 'account.oauth.cancel', provider, started, 'failed');
      return gatewayFail(reply, error);
    }
  });
}

module.exports = { registerAccountRoutes };
