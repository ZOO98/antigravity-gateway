'use strict';

const { isModelCapacityFailure, publicUpstreamMessage } = require('./agy-upstream-error');

function cooldownSeconds(error) {
  return (error.status === 429 || isModelCapacityFailure(error.status, error.details)) && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
    ? Math.ceil(error.retryAfterMs / 1000) : 0;
}

function rateLimitEvidence(observation) {
  const reason = observation.details.find(detail => detail.type === 'ErrorInfo' && detail.reason)?.reason;
  return {
    ...(observation.httpStatus != null ? { upstream_http_status: observation.httpStatus } : {}),
    ...(observation.rpcCode != null ? { upstream_code: observation.rpcCode } : {}),
    ...(observation.rpcStatus ? { upstream_status: observation.rpcStatus } : {}),
    ...(reason ? { upstream_reason: reason } : {}),
    ...(observation.retryAfter != null ? { upstream_retry_after: observation.retryAfter } : {})
  };
}

// Share the exact safe projection with the request log. Replay proofs stay
// on the client response and never enter the persisted diagnostic.
function rateLimitFields(error) {
  if (error.status !== 429) return {};
  return {
    error_source: error.upstream429 ? 'upstream' : 'gateway',
    ...(error.upstream429 ? rateLimitEvidence(error.upstream429) : {}),
    ...(error.firstUpstream429 ? { first_upstream_429: rateLimitEvidence(error.firstUpstream429) } : {}),
    ...(error.localCooldownMs > 0 ? { local_cooldown_seconds: Math.ceil(error.localCooldownMs / 1000) } : {})
  };
}

// Preserve Google's structured status at both JSON and SSE boundaries. A bare
// "check quota" message does not establish exhausted credit or a billing wall.
// Internal error codes remain unchanged for account routing and diagnostics.
function clientError(error) {
  const code = error.code || 'gateway_error';
  const message = publicUpstreamMessage(error) || 'Gateway error';
  const seconds = cooldownSeconds(error);
  const resetsAt = error.status === 429 && Number.isFinite(error.poolCooldownDeadlineMs) && error.poolCooldownDeadlineMs > 0
    ? Math.ceil(error.poolCooldownDeadlineMs / 1000)
    : 0;
  const timing = seconds
    ? { status: error.status, resets_in_seconds: seconds, ...(resetsAt ? { resets_at: resetsAt } : {}) }
    : {};
  if (code === 'direct_upstream_error' && isModelCapacityFailure(error.status, error.details)) {
    return { type: 'overloaded_error', code: 'model_capacity_exhausted', message,
      gateway_code: code, upstream_status: 'UNAVAILABLE', upstream_reason: 'MODEL_CAPACITY_EXHAUSTED', ...timing };
  }
  const rateLimit = rateLimitFields(error);
  const retry = error.rateLimitRetryId ? { retry_id: error.rateLimitRetryId } : {};
  if (error.status === 429 && code === 'direct_upstream_error' && error.upstream429) {
    const exhausted = error.upstream429.rpcStatus === 'RESOURCE_EXHAUSTED' || error.upstream429.rpcCode === 8;
    return { type: 'rate_limit_error', code: exhausted ? 'resource_exhausted' : code, message,
      gateway_code: code, status: 429, ...timing, ...rateLimit, ...retry };
  }
  return { type: seconds && error.status === 429 ? 'rate_limit_error' : code, code, message, ...timing, ...rateLimit, ...retry };
}

module.exports = { clientError, cooldownSeconds, rateLimitFields };
