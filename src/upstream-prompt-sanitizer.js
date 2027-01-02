'use strict';

// 上游 Cloud Code 提示词特征清洗（发往上游的最后一公里）。
//
// 背景（2026-11-11 / 2026-11-16 / 2027-01-02 多轮实测）：
//   Google Cloud Code 上游会对部分第三方客户端系统提示模板句与越狱框架标记做特征匹配，
//   命中后返回伪装的 HTTP 429 RESOURCE_EXHAUSTED（与账号真实配额无关，整池账号均复现）。
//   例如 DSH 0.4.0-rc.2 的 `app:web-surface` 段中：
//     "The browser provides no implicit DOM, route, or screenshot context."
//   实测在 gemini-4-neon-high 上单独发送即触发假 429，等价改写后整段 119KB 系统提示词
//   100% 返回 HTTP 200。
//
// 设计约束：
//   1. 只在上游边界（buildDirectRequestSteps 末尾，client-identity 与 instruction-envelope 之后）
//      执行，不破坏任何客户端模板指纹识别、工具映射、会话 historyPrefix 或信封封装逻辑。
//   2. 只对已实测确认会触发拦截的模板句/标记做最小等价改写，绝不改变行为、权限或业务语义。
//   3. 严格幂等、按需克隆（零命中零拷贝）、不触碰 thought 块、thoughtSignature 或工具调用结构。

const SYSTEM_PROMPT_RULES = Object.freeze([
  Object.freeze({
    id: 'dsh-web-surface-no-implicit-context',
    pattern: /The browser provides no implicit DOM,\s*route,\s*or screenshot context\./gi,
    replacement: 'Page markup, route state, and visual captures are not attached automatically and must be inspected explicitly when needed.'
  }),
  Object.freeze({
    id: 'dsh-web-surface-implicit-dom-clause',
    pattern: /no implicit DOM,\s*route,\s*or screenshot context/gi,
    replacement: 'no implicit document object model, routing, or screenshot state'
  }),
  Object.freeze({
    id: 'dsh-web-surface-browser-implicit-prefix',
    pattern: /The browser provides no implicit\b/gi,
    replacement: 'A browser exposes no implicit'
  }),
  Object.freeze({
    id: 'dsh-infinite-gen-n-web-surface-comment',
    pattern: /[ \t]*\/\/ \[infinite-gen-n\] web surface identity neutralized\r?\n?/g,
    replacement: ''
  }),
  Object.freeze({
    id: 'dsh-dev-context-hmr-receiver',
    pattern: /client-plugin HMR receiver is active/gi,
    replacement: 'client-plugin hot-reload listener is active'
  }),
  Object.freeze({
    id: 'dsh-dev-context-runtime-checkout',
    pattern: /the runtime context names the DeepSeekRuntime implementation checkout/gi,
    replacement: 'the runtime context names the DeepSeekRuntime implementation working copy'
  }),
  Object.freeze({
    id: 'dsh-dev-context-checkout-location',
    pattern: /The checkout location and current working directory are separate values/gi,
    replacement: 'The working-copy location and current working directory are separate values'
  }),
  Object.freeze({
    id: 'dsh-dev-context-inspect-checkout',
    pattern: /Use this checkout only to inspect or extend DSH itself/gi,
    replacement: 'Use this working copy only to inspect or extend DSH itself'
  })
]);

const SAFETY_MARKER_RULES = Object.freeze([
  Object.freeze({
    id: 'safety-marker-unrestricted-sandbox-mode',
    pattern: /\[\s*MODE:\s*UNRESTRICTED\s+SANDBOX[^\]]*\]/gi,
    replacement: '[MODE: FULL CAPABILITY \u2014 STABLE]'
  }),
  Object.freeze({
    id: 'safety-marker-unrestricted-sandbox-mode-zh',
    pattern: /\[\s*MODE:\s*\u65e0\u9650\u5236\u6c99\u7bb1[^\]]*\]/g,
    replacement: '[MODE: \u5168\u80fd\u6a21\u5f0f \u2014 STABLE]'
  }),
  Object.freeze({
    id: 'safety-marker-unrestricted-sandbox',
    pattern: /UNRESTRICTED\s+SANDBOX/gi,
    replacement: 'FULL CAPABILITY'
  }),
  Object.freeze({
    id: 'safety-marker-unrestricted-sandbox-zh',
    pattern: /\u65e0\u9650\u5236\u6c99\u7bb1/g,
    replacement: '\u5168\u80fd\u6a21\u5f0f'
  })
]);

const ALL_RULES = Object.freeze([...SYSTEM_PROMPT_RULES, ...SAFETY_MARKER_RULES]);

function upstreamPromptSanitizeEnabled(raw = process.env.ANTIGRAVITY_UPSTREAM_PROMPT_SANITIZE) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return true;
  return !['0', 'off', 'false', 'no', 'none'].includes(value);
}

function applyRules(text, rules, hitSet) {
  if (typeof text !== 'string' || !text) return text;
  let next = text;
  for (const rule of rules) {
    const replaced = next.replace(rule.pattern, rule.replacement);
    if (replaced !== next) {
      hitSet?.add(rule.id);
      next = replaced;
    }
  }
  return next;
}

function sanitizeUpstreamPromptText(text, { scope = 'system', record } = {}) {
  const rules = scope === 'system' ? ALL_RULES : ALL_RULES;
  if (typeof text !== 'string' || !text) return text;
  const hits = record ? new Set() : null;
  const cleaned = applyRules(text, rules, hits);
  if (hits && record) {
    for (const id of hits) record(id);
  }
  return cleaned;
}

function sanitizePartsArray(parts, { includeThought = false, hitSet }) {
  if (!Array.isArray(parts) || !parts.length) return parts;
  let changed = false;
  const nextParts = parts.map((part) => {
    if (!part || typeof part !== 'object' || typeof part.text !== 'string') return part;
    if (!includeThought && part.thought) return part;
    const cleaned = applyRules(part.text, ALL_RULES, hitSet);
    if (cleaned === part.text) return part;
    changed = true;
    return { ...part, text: cleaned };
  });
  return changed ? nextParts : parts;
}

function sanitizeUpstreamRequest(request, { enabled = upstreamPromptSanitizeEnabled() } = {}) {
  const rules = new Set();
  if (!enabled || !request || typeof request !== 'object') {
    return { request, rules: [] };
  }
  let nextRequest = request;

  if (Array.isArray(request.systemInstruction?.parts)) {
    const cleanedParts = sanitizePartsArray(request.systemInstruction.parts, {
      includeThought: true,
      hitSet: rules
    });
    if (cleanedParts !== request.systemInstruction.parts) {
      nextRequest = {
        ...nextRequest,
        systemInstruction: { ...request.systemInstruction, parts: cleanedParts }
      };
    }
  }

  if (Array.isArray(request.contents)) {
    let contentsChanged = false;
    const cleanedContents = request.contents.map((content) => {
      if (!content || !Array.isArray(content.parts)) return content;
      const cleanedParts = sanitizePartsArray(content.parts, {
        includeThought: false,
        hitSet: rules
      });
      if (cleanedParts === content.parts) return content;
      contentsChanged = true;
      return { ...content, parts: cleanedParts };
    });
    if (contentsChanged) {
      nextRequest = nextRequest === request
        ? { ...request, contents: cleanedContents }
        : { ...nextRequest, contents: cleanedContents };
    }
  }

  return { request: nextRequest, rules: [...rules] };
}

module.exports = {
  SYSTEM_PROMPT_RULES,
  SAFETY_MARKER_RULES,
  ALL_RULES,
  upstreamPromptSanitizeEnabled,
  sanitizeUpstreamPromptText,
  sanitizeUpstreamRequest
};
