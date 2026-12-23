'use strict';

const crypto = require('node:crypto');

const RECHECK_TIMEOUT_MS = Math.max(5_000, Number(process.env.ANTIGRAVITY_RECHECK_TIMEOUT_MS) || 45_000);
const PREFERRED_PROBE_MODELS = [
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-3-flash',
  'gemini-3.8-flash-low',
  'gemini-3.8-flash-medium',
  'gemini-4-hydrogen-low',
  'gemini-helium-low'
];

function recheckSignal(signal, timeoutMs = RECHECK_TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || RECHECK_TIMEOUT_MS));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function pickProbeModel(models = []) {
  const list = (Array.isArray(models) ? models : [])
    .map((item) => String(item || '').trim())
    .filter((id) => id && !id.startsWith('tab_') && !/image|imagen/i.test(id));
  if (!list.length) return '';
  for (const preferred of PREFERRED_PROBE_MODELS) {
    const match = list.find((id) => id.toLowerCase() === preferred);
    if (match) return match;
  }
  return list.find((id) => /flash-lite/i.test(id))
    || list.find((id) => /flash/i.test(id))
    || list.find((id) => /(?:hydrogen|helium)-low/i.test(id))
    || list[0];
}

async function probeAccountInference(provider, models = [], signal) {
  if (typeof provider?.send !== 'function') return { model: '', skipped: true };
  const model = pickProbeModel(models);
  if (!model) return { model: '', skipped: true };
  const normalized = {
    protocol: 'chat',
    model,
    system: '',
    messages: [{ role: 'user', text: 'Reply with OK.', parts: [{ type: 'text', text: 'Reply with OK.' }] }],
    tools: [],
    generationConfig: { maxOutputTokens: 16, temperature: 0 },
    stream: false
  };
  await provider.send(normalized, model, {
    signal,
    sessionId: `recheck-${crypto.randomUUID()}`,
    auxiliaryScope: 'recheck'
  });
  return { model };
}

module.exports = {
  RECHECK_TIMEOUT_MS,
  PREFERRED_PROBE_MODELS,
  pickProbeModel,
  probeAccountInference,
  recheckSignal
};
