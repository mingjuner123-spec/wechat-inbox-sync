'use strict';

const crypto = require('crypto');
const path = require('path');

const DEVICE_STATE_SCHEMA = 1;

function normalizeVaultScopePath(vaultPath, platform = process.platform) {
  const raw = String(vaultPath || '').trim();
  if (!raw) return '';
  const resolved = path.resolve(raw);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// Binding identity is per machine, not per synced vault. Keeping the snapshot
// outside the vault stops Obsidian Sync (or a synced backup) on one device from
// overwriting another device's clientId and bindings.
function getDeviceBindingStatePath({ homeDir, vaultPath, platform = process.platform } = {}) {
  const home = String(homeDir || '').trim();
  if (!home) return '';
  const scopeSource = normalizeVaultScopePath(vaultPath, platform);
  const scope = scopeSource
    ? crypto.createHash('sha256').update(scopeSource).digest('hex').slice(0, 12)
    : 'default';
  return path.join(home, '.wechat-inbox-sync', `device-bindings-${scope}.json`);
}

function normalizeDeviceBindingState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clientId = String(raw.clientId || '').trim();
  const bindings = Array.isArray(raw.bindings)
    ? raw.bindings.filter((item) => item && typeof item === 'object' && String(item.token || '').trim())
    : [];
  if (!clientId && !bindings.length) return null;
  return {
    schema: DEVICE_STATE_SCHEMA,
    revision: Number(raw.revision) || 0,
    updatedAt: String(raw.updatedAt || '').trim(),
    clientId,
    token: String(raw.token || '').trim(),
    bindings,
    apiBase: String(raw.apiBase || '').trim(),
  };
}

function mergeBindingLists(primary, secondary) {
  const result = [];
  const seen = new Set();
  for (const list of [primary, secondary]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const token = String(item.token || '').trim();
      if (!token || seen.has(token)) continue;
      seen.add(token);
      result.push(item);
    }
  }
  return result;
}

function sanitizeBindingInvalidPath(requestPath) {
  const raw = String(requestPath || '').split('?')[0].split('#')[0].trim();
  if (!raw) return '';
  return ('/' + raw.replace(/^\/+/, '')).slice(0, 120);
}

function normalizeBindingInvalidEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const message = String(event.message || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const status = Number(event.status);
  const at = String(event.at || '').trim().slice(0, 40);
  const requestPath = sanitizeBindingInvalidPath(event.path);
  if (!message && !status && !requestPath) return null;
  return {
    at,
    path: requestPath,
    status: Number.isFinite(status) && status > 0 ? status : 0,
    message,
  };
}

function formatBindingInvalidDiagnostic(event) {
  const normalized = normalizeBindingInvalidEvent(event);
  if (!normalized) return '无';
  return [
    normalized.at || '时间未知',
    normalized.path || '/',
    normalized.status ? String(normalized.status) : '无状态码',
    normalized.message || '无原始信息',
  ].join(' ');
}

module.exports = {
  DEVICE_STATE_SCHEMA,
  getDeviceBindingStatePath,
  normalizeDeviceBindingState,
  mergeBindingLists,
  sanitizeBindingInvalidPath,
  normalizeBindingInvalidEvent,
  formatBindingInvalidDiagnostic,
};
