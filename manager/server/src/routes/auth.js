'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { burnPasswordCheckAsync, hashPasswordAsync, verifyPasswordAsync } = require('../auth');

function registerAuthRoutes(app, ctx) {
  const { auditWrite, clientIp, config, fail, gateway, limiter, publicUser, requireAdmin, requireUser, setSession, store } = ctx;

  app.post('/admin/api/auth/login', async (req, reply) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    if (!username || username.length > 64 || !password || password.length > 200) {
      return fail(reply, 400, 'invalid_credentials', '请输入用户名和密码。');
    }
    const key = `${clientIp(req)}|${username.toLowerCase()}`;
    const retryAfter = limiter.retryAfter(key);
    if (retryAfter > 0) {
      reply.header('Retry-After', String(retryAfter));
      return fail(reply, 429, 'login_locked', `尝试次数过多，请在 ${Math.ceil(retryAfter / 60)} 分钟后重试。`);
    }
    const started = Date.now();
    const user = store.getUser(username);
    if (!user) await burnPasswordCheckAsync(password);
    const ok = user ? await verifyPasswordAsync(password, user.passwordHash) : false;
    if (!ok) {
      limiter.fail(key);
      store.audit({
        actor: `unknown:${username}`,
        ip: clientIp(req),
        action: 'auth.login',
        target: username,
        result: 'failed',
        durationMs: Date.now() - started
      });
      return fail(reply, 401, 'invalid_credentials', '用户名或密码不正确。');
    }
    limiter.clear(key);
    store.updateUser(user.username, { lastLoginAt: new Date().toISOString() });
    setSession(reply, user);
    store.audit({ actor: user.username, ip: clientIp(req), action: 'auth.login', target: user.username, result: 'ok', durationMs: Date.now() - started });
    return { ok: true, data: { user: publicUser(user) } };
  });

  app.post('/admin/api/auth/logout', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return fail(reply, 401, 'unauthorized', '请先登录。');
    store.updateUser(user.username, { sessionEpoch: (Number(user.sessionEpoch) || 1) + 1 });
    reply.clearCookie(config.cookieName, { path: config.basePath });
    store.audit({ actor: user.username, ip: clientIp(req), action: 'auth.logout', target: user.username, result: 'ok' });
    return { ok: true, data: { loggedOut: true } };
  });

  app.get('/admin/api/auth/me', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return fail(reply, 401, 'unauthorized', '请先登录。');
    return { ok: true, data: { user: publicUser(user) } };
  });

  app.post('/admin/api/auth/password', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const started = Date.now();
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    const lockKey = `password:${clientIp(req)}|${user.username}`;
    if (limiter.retryAfter(lockKey)) return fail(reply, 429, 'password_locked', '尝试次数过多，请稍后重试。');
    if (!await verifyPasswordAsync(currentPassword, user.passwordHash)) {
      limiter.fail(lockKey);
      auditWrite(req, user, 'auth.password', user.username, started, 'failed');
      return fail(reply, 400, 'wrong_password', '当前密码不正确。');
    }
    if (newPassword.length < 12 || newPassword.length > 200 || newPassword === currentPassword || !/[a-zA-Z]/.test(newPassword) || !/[^a-zA-Z]/.test(newPassword) || /^(password|qwerty|admin|123456)/i.test(newPassword)) {
      return fail(reply, 400, 'weak_password', '新密码需 12–200 位，包含字母及数字或符号，且不能与当前密码相同。');
    }
    const passwordHash = await hashPasswordAsync(newPassword);
    const updated = store.updateUser(user.username, {
      passwordHash,
      sessionEpoch: (Number(user.sessionEpoch) || 1) + 1,
      passwordChangedAt: new Date().toISOString()
    });
    limiter.clear(lockKey);
    setSession(reply, updated);
    try { fs.rmSync(path.join(config.dataDir, 'initial-admin-password'), { force: true }); } catch { /* password already changed */ }
    auditWrite(req, user, 'auth.password', user.username, started);
    return { ok: true, data: { changed: true } };
  });

  app.post('/admin/api/auth/username', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const started = Date.now();
    const newUsername = String(req.body?.newUsername || '').trim();
    const currentPassword = String(req.body?.currentPassword || '');
    const lockKey = `username:${clientIp(req)}|${user.username}`;
    if (limiter.retryAfter(lockKey)) return fail(reply, 429, 'username_locked', '尝试次数过多，请稍后重试。');
    if (!/^[\p{L}\p{N}._@-]{2,32}$/u.test(newUsername)) {
      return fail(reply, 400, 'invalid_username', '新名称需 2–32 位，仅支持字母、数字、中文及 . _ @ -（不含空格）。');
    }
    if (newUsername === user.username) {
      return fail(reply, 400, 'same_username', '新名称与当前管理员名称相同。');
    }
    if (!await verifyPasswordAsync(currentPassword, user.passwordHash)) {
      limiter.fail(lockKey);
      auditWrite(req, user, 'auth.username', newUsername, started, 'failed');
      return fail(reply, 400, 'wrong_password', '当前密码不正确。');
    }
    const previousUsername = user.username;
    const renamed = store.renameUser(previousUsername, newUsername, {
      sessionEpoch: (Number(user.sessionEpoch) || 1) + 1,
      usernameChangedAt: new Date().toISOString()
    });
    if (!renamed.ok) {
      if (renamed.code === 'username_taken') return fail(reply, 409, 'username_taken', '该管理员名称已被使用。');
      return fail(reply, 404, 'user_not_found', '当前管理员不存在。');
    }
    limiter.clear(lockKey);
    setSession(reply, renamed.user);
    auditWrite(req, renamed.user, 'auth.username', `${previousUsername} -> ${renamed.user.username}`, started);
    return { ok: true, data: { changed: true, user: publicUser(renamed.user) } };
  });

  app.get('/admin/api/settings', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return fail(reply, 401, 'unauthorized', '请先登录。');
    return {
      ok: true,
      data: {
        user: publicUser(user),
        managerVersion: config.version,
        gateway: await gateway.health(),
        requestLogRetentionDays: 30,
        auditRetentionDays: 180,
        passwordChangedAt: user.passwordChangedAt || null,
        usernameChangedAt: user.usernameChangedAt || null,
        initialPasswordPending: fs.existsSync(path.join(config.dataDir, 'initial-admin-password'))
      }
    };
  });

  app.get('/admin/api/health', async () => {
    const gatewayHealth = await gateway.health();
    return {
      ok: true,
      data: {
        service: 'agy-manager',
        version: config.version,
        gateway: gatewayHealth,
        staticReady: fs.existsSync(path.join(config.staticDir, 'index.html'))
      }
    };
  });
}

module.exports = { registerAuthRoutes };
