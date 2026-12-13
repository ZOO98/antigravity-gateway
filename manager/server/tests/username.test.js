'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-manager-username-'));
process.env.AGY_MANAGER_DATA_DIR = directory;
process.env.AGY_SESSION_SECRET = 'synthetic-username-secret-'.repeat(3);
process.env.AGY_MANAGER_COOKIE_SECURE = '0';

const { app } = require('../src/index');
const store = require('../src/store');

test('admin username rename validates password/format, rotates session, persists across bootstrap, and updates login', async () => {
  try {
    store.bootstrapAdmin();
    const password = fs.readFileSync(path.join(directory, 'initial-admin-password'), 'utf8').trim();
    const challenge = await app.inject({ url: '/admin/api/auth/csrf' });
    const csrfCookie = challenge.headers['set-cookie'].split(';')[0];
    const csrfToken = challenge.json().data.token;

    const login = await app.inject({
      method: 'POST',
      url: '/admin/api/auth/login',
      headers: { origin: 'http://127.0.0.1:9898', cookie: csrfCookie, 'x-agy-csrf': csrfToken },
      payload: { username: 'bailey', password }
    });
    assert.equal(login.statusCode, 200);
    const oldCookie = login.headers['set-cookie'].split(';')[0];

    const rename = (cookie, payload) => app.inject({
      method: 'POST',
      url: '/admin/api/auth/username',
      headers: { origin: 'http://127.0.0.1:9898', cookie: `${cookie}; ${csrfCookie}`, 'x-agy-csrf': csrfToken },
      payload
    });

    // Rejects invalid formats, same name, and wrong password
    assert.equal((await rename(oldCookie, { newUsername: 'a', currentPassword: password })).statusCode, 400);
    assert.equal((await rename(oldCookie, { newUsername: 'bad name', currentPassword: password })).statusCode, 400);
    assert.equal((await rename(oldCookie, { newUsername: 'bailey', currentPassword: password })).statusCode, 400);
    assert.equal((await rename(oldCookie, { newUsername: 'ops_admin', currentPassword: 'wrong-password' })).statusCode, 400);

    // Valid English rename succeeds and rotates session cookie
    const changed = await rename(oldCookie, { newUsername: 'ops_admin', currentPassword: password });
    assert.equal(changed.statusCode, 200);
    assert.equal(changed.json().data.user.username, 'ops_admin');
    const newCookie = changed.headers['set-cookie'].split(';')[0];

    // Old cookie is immediately invalidated; new cookie works and reflects new username
    assert.equal((await app.inject({ url: '/admin/api/auth/me', headers: { cookie: oldCookie } })).statusCode, 401);
    const me = await app.inject({ url: '/admin/api/auth/me', headers: { cookie: newCookie } });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().data.user.username, 'ops_admin');

    // Settings exposes usernameChangedAt and new username
    const settings = await app.inject({ url: '/admin/api/settings', headers: { cookie: newCookie } });
    assert.equal(settings.statusCode, 200);
    assert.equal(settings.json().data.user.username, 'ops_admin');
    assert.ok(settings.json().data.usernameChangedAt);

    // Supports Chinese/Unicode admin name too
    const changedZh = await rename(newCookie, { newUsername: '测试管理员', currentPassword: password });
    assert.equal(changedZh.statusCode, 200);
    assert.equal(changedZh.json().data.user.username, '测试管理员');
    const zhCookie = changedZh.headers['set-cookie'].split(';')[0];
    const meZh = await app.inject({ url: '/admin/api/auth/me', headers: { cookie: zhCookie } });
    assert.equal(meZh.statusCode, 200);
    assert.equal(meZh.json().data.user.username, '测试管理员');

    // Old username can no longer log in; new username can
    const oldLogin = await app.inject({
      method: 'POST',
      url: '/admin/api/auth/login',
      headers: { origin: 'http://127.0.0.1:9898', cookie: csrfCookie, 'x-agy-csrf': csrfToken },
      payload: { username: 'bailey', password }
    });
    assert.equal(oldLogin.statusCode, 401);

    const newLogin = await app.inject({
      method: 'POST',
      url: '/admin/api/auth/login',
      headers: { origin: 'http://127.0.0.1:9898', cookie: csrfCookie, 'x-agy-csrf': csrfToken },
      payload: { username: '测试管理员', password }
    });
    assert.equal(newLogin.statusCode, 200);

    // Restart bootstrap does not recreate default bailey
    const boot = store.bootstrapAdmin();
    assert.equal(boot.created, false);
    assert.equal(boot.username, '测试管理员');
  } finally {
    await app.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
