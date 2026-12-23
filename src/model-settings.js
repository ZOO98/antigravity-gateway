'use strict';

const { JsonSnapshot, object } = require('./json-snapshot');
const fs = require('node:fs');
const path = require('node:path');

function invalid(message) {
  return Object.assign(new Error(message), { status: 400, code: 'invalid_model_setting' });
}

const numericBounds = {
  defaultTemperature: [0, 2],
  defaultMaxTokens: [1, 1000000],
  contextWindow: [1024, 10000000],
  maxOutputTokens: [1, 1000000]
};

function safeName(name) {
  return typeof name === 'string' && name.length > 0 && !['__proto__', 'constructor', 'prototype'].includes(name);
}

function validStore(raw) {
  if (!object(raw) || raw.version !== 1 || !object(raw.models) || !object(raw.aliases)) return false;
  if (raw.hideUnlistedOfficialModels !== undefined && typeof raw.hideUnlistedOfficialModels !== 'boolean') return false;
  for (const [id, model] of Object.entries(raw.models)) {
    if (!safeName(id) || !object(model)) return false;
    if (model.enabled !== undefined && typeof model.enabled !== 'boolean') return false;
    if (model.aliases !== undefined) {
      if (!Array.isArray(model.aliases)) return false;
      if (!model.aliases.every((alias) => safeName(alias) && Object.hasOwn(raw.aliases, alias) && raw.aliases[alias] === id)) return false;
    }
    for (const [field, [min, max]] of Object.entries(numericBounds)) {
      const value = model[field];
      if (value !== undefined && (!Number.isFinite(value) || value < min || value > max)) return false;
    }
  }
  for (const [alias, target] of Object.entries(raw.aliases)) {
    if (!safeName(alias) || Object.hasOwn(raw.models, alias) || !safeName(target)) return false;
    if (!Object.hasOwn(raw.models, target) || !raw.models[target].aliases?.includes(alias)) return false;
  }
  return true;
}

class ModelSettings {
  constructor({ configDir, fsImpl = fs } = {}) {
    this.file = path.join(configDir, 'models.json');
    this.snapshot = new JsonSnapshot(this.file, fsImpl);
    this.state = this.load();
  }

  load() {
    return this.snapshot.read(validStore, { version: 1, aliases: {}, models: {} });
  }

  save() {
    this.snapshot.write(this.state);
  }

  aliases() {
    return { ...this.state.aliases };
  }

  get(id) {
    return this.state.models[id] || {};
  }

  isDisabled(id) {
    return this.state.models[id]?.enabled === false;
  }

  hideUnlistedOfficialModels(env = process.env) {
    if (typeof this.state.hideUnlistedOfficialModels === 'boolean') {
      return this.state.hideUnlistedOfficialModels;
    }
    const raw = String(env?.ANTIGRAVITY_HIDE_UNLISTED_OFFICIAL_MODELS ?? '').trim().toLowerCase();
    return raw === '1' || raw === 'true';
  }

  updateGlobalSettings(patch = {}) {
    if (!object(patch)) throw invalid('模型全局设置必须为 JSON 对象。');
    const rawValue = patch.hideUnlistedOfficialModels !== undefined
      ? patch.hideUnlistedOfficialModels
      : patch.hide_unlisted_official_models;
    if (rawValue === undefined) {
      return { hide_unlisted_official_models: this.hideUnlistedOfficialModels() };
    }
    if (rawValue !== null && typeof rawValue !== 'boolean') {
      throw invalid('hide_unlisted_official_models 必须是布尔值。');
    }
    const previous = this.state;
    const next = { ...this.state };
    if (rawValue === null) delete next.hideUnlistedOfficialModels;
    else next.hideUnlistedOfficialModels = rawValue;
    this.state = next;
    try { this.save(); } catch (error) { this.state = previous; throw error; }
    return { hide_unlisted_official_models: this.hideUnlistedOfficialModels() };
  }

  update(id, patch = {}) {
    const modelId = String(id || '').trim();
    if (!safeName(modelId)) throw invalid('模型 ID 无效。');
    const current = { ...(this.state.models[modelId] || {}) };
    if (patch.displayName !== undefined) current.displayName = String(patch.displayName || '').trim().slice(0, 100);
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw invalid('启用状态必须为布尔值。');
      current.enabled = patch.enabled;
    }
    for (const [field, min, max] of [['defaultTemperature', 0, 2], ['defaultMaxTokens', 1, 1000000]]) {
      if (patch[field] === undefined) continue;
      if (patch[field] === null || patch[field] === '') { delete current[field]; continue; }
      const value = Number(patch[field]);
      if (!Number.isFinite(value) || value < min || value > max) throw invalid(`${field} 必须在 ${min}–${max} 之间。`);
      current[field] = field === 'defaultMaxTokens' ? Math.floor(value) : value;
    }
    if (patch.contextWindow !== undefined) {
      const value = patch.contextWindow === null ? null : Number(patch.contextWindow);
      if (value !== null && (!Number.isFinite(value) || value < 1024 || value > 10_000_000)) throw invalid('上下文窗口必须在 1K-10M 之间。');
      if (value === null) delete current.contextWindow; else current.contextWindow = Math.floor(value);
    }
    if (patch.maxOutputTokens !== undefined) {
      const value = patch.maxOutputTokens === null ? null : Number(patch.maxOutputTokens);
      if (value !== null && (!Number.isFinite(value) || value < 1 || value > 1_000_000)) throw invalid('最大输出必须在 1-1M 之间。');
      if (value === null) delete current.maxOutputTokens; else current.maxOutputTokens = Math.floor(value);
    }
    if (patch.note !== undefined) current.note = String(patch.note || '').slice(0, 200);
    if (patch.aliases !== undefined) {
      const aliases = Array.isArray(patch.aliases) ? patch.aliases.map((item) => String(item || '').trim()).filter(Boolean) : [];
      if (aliases.length > 20) throw invalid('每个模型最多 20 个别名。');
      current.aliases = [...new Set(aliases)];
    }
    const nextModels = { ...this.state.models, [modelId]: current };
    const nextAliases = {};
    for (const [model, value] of Object.entries(nextModels)) {
      for (const alias of Array.isArray(value.aliases) ? value.aliases : []) {
        if (alias === model || Object.hasOwn(nextModels, alias)) throw invalid('别名不能覆盖模型 ID。');
        if (alias.length > 150 || !/^[a-zA-Z0-9._/-]+$/.test(alias) || ['__proto__', 'constructor', 'prototype'].includes(alias)) throw invalid('别名包含无效字符。');
        if (nextAliases[alias] && nextAliases[alias] !== model) throw invalid(`别名重复：${alias}`);
        nextAliases[alias] = model;
      }
    }
    const previous = this.state;
    this.state = {
      version: 1,
      ...(typeof this.state.hideUnlistedOfficialModels === 'boolean' ? { hideUnlistedOfficialModels: this.state.hideUnlistedOfficialModels } : {}),
      models: nextModels,
      aliases: nextAliases
    };
    try { this.save(); } catch (error) { this.state = previous; throw error; }
    return { id: modelId, ...current };
  }
}

module.exports = { ModelSettings, validModelSettings: validStore };
