'use strict';

// 上游内容过滤识别（伪成功返回）。
//
// 实测背景（2026-11-19 17:50，生产机 /opt/agy-bailey）：
//   Gemini 上游对命中内容策略的请求不返回错误码，而是 HTTP 200 + 正文里塞一段固定
//   英文拒绝文案（finishReason 仍是 STOP）。网关此前把它当正常回答原样转发，于是
//   客户端表现为「模型答非所问 / 会话不可用」，而服务端日志里看不到任何 error。
//   同一问题（「甘油菌复苏步骤」）逐模型实测：
//     gemini-4-hydrogen-high  被拦
//     gemini-4-argon-high     被拦
//     gemini-3.8-flash-high   正常
//     gemini-4-hydrogen-sonar 正常
//   所以正确处置是按「可降级错误」上抛，交给 model-routes.json 的 fallbacks 链
//   换到可用变体，而不是把拒绝文案当成答案。
const FILTER_PATTERNS = [
  /This request was blocked by Gemini['\u2019]?s filters/i,
  /blocked by Gemini['\u2019]?s filters/i,
  /request was blocked by (?:Google )?Gemini/i,
  /violat(?:e|es|ing) (?:Google['\u2019]?s )?(?:usage|generative AI) polic/i,
  /content was blocked by (?:the )?safety (?:filter|polic)/i
];

function isFilteredClientText(text) {
  const source = typeof text === 'string' ? text : '';
  if (!source || source.length > 4096) return false;
  return FILTER_PATTERNS.some((pattern) => pattern.test(source));
}

function filteredReplyError(detail) {
  const sample = String(detail || '').replace(/\s+/g, ' ').slice(0, 180);
  const error = new Error(`上游内容过滤器拒绝了该请求（返回了伪成功文案）：${sample}`);
  error.code = 'upstream_content_filtered';
  error.status = 503;
  error.details = sample;
  return error;
}

module.exports = { isFilteredClientText, filteredReplyError, FILTER_PATTERNS };
