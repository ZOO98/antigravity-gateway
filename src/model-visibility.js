'use strict';
const HIDDEN_MODELS = new Set(['tab_flash_lite_preview', 'tab_jump_flash_lite_preview', 'chat_20706', 'chat_23310', 'gemini-2.5-pro']);

function isUnlistedOfficialModel(modelId, metadata = null) {
  const lower = String(modelId || '').trim().toLowerCase().replace(/^models\//, '');
  if (!lower) return false;
  if (lower === 'gemini-3.5-flash-lite') return true;
  if (lower.startsWith('model_placeholder_')) return true;
  if (lower.startsWith('tab_') || lower.startsWith('chat_')) return true;
  if (metadata && (metadata.isInternal === true || metadata.is_internal === true)) return true;
  return false;
}

function publicModels(models, { hideUnlistedOfficialModels = false, modelInfo = null } = {}) {
  return models.filter((id) => {
    if (HIDDEN_MODELS.has(id)) return false;
    if (hideUnlistedOfficialModels && isUnlistedOfficialModel(id, typeof modelInfo === 'function' ? modelInfo(id) : null)) {
      return false;
    }
    return true;
  });
}

module.exports = { HIDDEN_MODELS, isUnlistedOfficialModel, publicModels };
