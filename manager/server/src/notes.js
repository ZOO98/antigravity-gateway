'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');

const file = path.join(config.dataDir, 'notes.json');
const MAX_LENGTH = 500;

function ensureDataDir() {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
}

function validId(value) {
  const id = String(value || '');
  return id.length > 0 && id.length <= 200 && !['__proto__', 'constructor', 'prototype'].includes(id);
}

function validNotes(state) {
  return state?.version === 1 && state.notes !== null && typeof state.notes === 'object' && !Array.isArray(state.notes)
    && Object.entries(state.notes).every(([id, note]) => validId(id) && typeof note?.text === 'string');
}

function readOptional(name) {
  try { return fs.readFileSync(name, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function load() {
  const raw = readOptional(file);
  if (raw === null && readOptional(file + '.bak') === null) return { raw, state: { version: 1, notes: {} } };
  try {
    const state = JSON.parse(raw);
    if (!validNotes(state)) throw new Error();
    return { raw, state };
  } catch {
    throw Object.assign(new Error('无法读取 notes.json，请保留原件并核对 notes.json.bak 后恢复。'), { status: 503, code: 'invalid_notes_store' });
  }
}

function atomicWrite(name, text) {
  const temporary = `${name}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, name);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the write failure */ }
  }
}

function save(state, raw) {
  ensureDataDir();
  if (readOptional(file) !== raw) throw Object.assign(new Error('备注文件已变更，请刷新重试。'), { status: 409, code: 'notes_changed' });
  const next = JSON.stringify(state) + '\n';
  atomicWrite(file + '.bak', raw ?? next);
  try { atomicWrite(file, next); }
  catch (error) {
    if (raw === null) {
      try { fs.unlinkSync(file + '.bak'); } catch { /* retain the write error */ }
    }
    throw error;
  }
}

function all() {
  return load().state.notes;
}

function set(accountId, text, actor, adminTier) {
  if (!validId(accountId)) throw Object.assign(new Error('账号 ID 无效。'), { status: 400, code: 'invalid_account_id' });
  const { raw, state } = load();
  const previous = Object.hasOwn(state.notes, accountId) ? state.notes[accountId] : {};
  const value = text === undefined ? previous.text || '' : String(text || '').trim();
  const tier = adminTier === undefined ? previous.adminTier || '' : adminTier;
  if (value.length > MAX_LENGTH) throw Object.assign(new Error(`备注不能超过 ${MAX_LENGTH} 个字符。`), { status: 400, code: 'note_too_long' });
  if (!value && !tier) delete state.notes[accountId];
  else state.notes[accountId] = {
    text: value,
    updatedAt: text === undefined ? previous.updatedAt || '' : new Date().toISOString(),
    actor: text === undefined ? previous.actor || '' : actor || '',
    ...(tier ? { adminTier: tier } : {})
  };
  save(state, raw);
  return value || tier ? state.notes[accountId] : null;
}

function remove(accountId) {
  if (!validId(accountId)) return;
  const { raw, state } = load();
  if (!state.notes[accountId]) return;
  delete state.notes[accountId];
  save(state, raw);
}

module.exports = { all, remove, set };
