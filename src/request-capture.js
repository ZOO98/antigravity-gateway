'use strict';

// 定向取样器：只抓「指定来源 IP」的请求正文摘要，用于识别未知客户端。
// 开关全部来自环境变量，默认关闭；条数到上限自动停写；抓取异常绝不影响正常转发。
//   AGY_CAPTURE_IPS   逗号分隔的 IP 前缀，如 "117.189.25."（空 = 关闭）
//   AGY_CAPTURE_MAX   最多抓多少条（默认 40）
//   AGY_CAPTURE_DIR   落盘目录（默认 <cwd>/state/capture）
const fs = require('node:fs');
const path = require('node:path');
const { requestContext } = require('./request-log');

const PREFIXES = String(process.env.AGY_CAPTURE_IPS || '').split(',').map((s) => s.trim()).filter(Boolean);
const MAX = Math.max(1, Number(process.env.AGY_CAPTURE_MAX || 40));
// 全量正文落盘：只对 AGY_CAPTURE_FULL_IPS 命中的来源写原始 JSON，用于离线二分定位上游拒绝点。
const FULL_PREFIXES = String(process.env.AGY_CAPTURE_FULL_IPS || '').split(',').map((s) => s.trim()).filter(Boolean);
const fullDir = () => path.join(DIR, 'full');
let fullWritten = 0;
const FULL_MAX = Math.max(1, Number(process.env.AGY_CAPTURE_FULL_MAX || 20));
const DIR = String(process.env.AGY_CAPTURE_DIR || path.join(process.cwd(), 'state', 'capture'));
const FILE = () => path.join(DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
let written = 0;
// 计数器原为进程级全局：写满 MAX 条即永久停写，只能靠重启复位，
// 且跨天不清零。改为按 UTC 日期清零，探针重启前后都不会因历史条数占满而静默失效。
let writtenDay = new Date().toISOString().slice(0, 10);
let fullWrittenDay = writtenDay;

function clip(value, limit) {
  const text = typeof value === 'string' ? value : value == null ? '' : (() => { try { return JSON.stringify(value); } catch { return String(value); } })();
  return text.length > limit ? `${text.slice(0, limit)}…[+${text.length - limit}]` : text;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part == null || typeof part !== 'object') return String(part ?? '');
      if (part.type === 'text') return String(part.text || '');
      if (part.type === 'image_url') return `[image:${clip(part.image_url?.url || '', 80)}]`;
      if (part.type === 'image') return '[image]';
      if (part.type === 'input_audio' || part.type === 'audio') return '[audio]';
      return `[${part.type}]`;
    }).join('\n');
  }
  return content == null ? '' : clip(content, 4000);
}

function toolNames(payload) {
  const list = Array.isArray(payload?.tools) ? payload.tools : [];
  return list.map((tool, index) => {
    const fn = tool?.function && typeof tool.function === 'object' ? tool.function : tool;
    return String(fn?.name || fn?.type || `tool#${index}`);
  });
}

function captureRequest(payload, label) {
  const ctx = requestContext();
  const ip = String(ctx?.ip || '');
  const today = new Date().toISOString().slice(0, 10);
  if (today !== writtenDay) { writtenDay = today; written = 0; }
  if (today !== fullWrittenDay) { fullWrittenDay = today; fullWritten = 0; }
  if (FULL_PREFIXES.length && fullWritten < FULL_MAX && ip && FULL_PREFIXES.some((prefix) => ip.startsWith(prefix))) {
    try {
      fs.mkdirSync(fullDir(), { recursive: true });
      const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${ip}-${Math.random().toString(36).slice(2, 8)}.json`;
      fs.writeFileSync(path.join(fullDir(), name), JSON.stringify(payload));
      fullWritten += 1;
    } catch { /* 全量取样失败不影响转发 */ }
  }
  if (!PREFIXES.length || written >= MAX) return;
  if (!ip || !PREFIXES.some((prefix) => ip.startsWith(prefix))) return;
  try {
    const messages = Array.isArray(payload?.messages) ? payload.messages : [];
    const systemInline = messages.filter((m) => m?.role === 'system' || m?.role === 'developer').map((m) => contentText(m?.content)).join('\n');
    const dialog = messages.filter((m) => m?.role !== 'system' && m?.role !== 'developer');
    const users = dialog.filter((m) => m?.role === 'user');
    const tools = toolNames(payload);
    const record = {
      at: new Date().toISOString(),
      label,
      ip,
      ua: String(ctx?.ua || ''),
      keyName: String(ctx?.keyName || ''),
      model: String(payload?.model || ''),
      stream: Boolean(payload?.stream),
      messageCount: messages.length,
      toolCount: tools.length,
      tools: tools.slice(0, 80),
      system: clip(payload?.system ?? systemInline, 3000),
      instructions: clip(payload?.instructions, 2000),
      firstUser: clip(users[0] ? contentText(users[0].content) : '', 1500),
      lastUser: clip(users.length ? contentText(users[users.length - 1].content) : '', 2000),
      tail: dialog.slice(-6).map((m) => ({ role: String(m?.role || ''), text: clip(contentText(m?.content), 400) })),
      meta: clip(payload?.metadata ?? payload?.user ?? '', 500),
      payloadKeys: Object.keys(payload || {}).slice(0, 40)
    };
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(FILE(), `${JSON.stringify(record)}\n`);
    written += 1;
  } catch { /* 取样失败不影响转发 */ }
}

module.exports = { captureRequest };
