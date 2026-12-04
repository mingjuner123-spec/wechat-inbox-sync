'use strict';
const crypto = require('node:crypto');
const DAY_MS = 24 * 60 * 60 * 1000;
const DELAYS = [60000, 120000, 300000];

// Only detects whether an already fetched inbox changed; never authorizes a
// request or substitutes for delivery evidence. Keep a digest, not content.
function getRecoveryInboxSignature(records) {
  if (!Array.isArray(records)) return null;
  try {
    const hashes = records.map(record => {
      if (!record || typeof record !== 'object') throw new Error('invalid record');
      return crypto.createHash('sha256').update(JSON.stringify(record)).digest('hex');
    }).sort();
    return crypto.createHash('sha256').update(JSON.stringify(hashes)).digest('hex');
  } catch (_) { return null; } // Unknown observations must remain checkable.
}

// Memory only. Restart, manual sync, new work, scope changes and failed reads
// all bypass/reset this gate. It never stores or authorizes a success result.
function createCloudCostPollGate({ clock = Date.now } = {}) {
  const entries = new Map();
  return {
    shouldPoll(key, { force = false, signature = '' } = {}) {
      const entry = entries.get(key), now = clock();
      return force || !entry || entry.signature !== signature || now < entry.checkedAt || now >= entry.nextAt;
    },
    settle(key, { signature = '', quiet = false, observation = '' } = {}) {
      if (!quiet) { entries.delete(key); return; }
      const previous = entries.get(key), now = clock();
      const step = previous && previous.signature === signature && previous.observation === observation
        ? Math.min(previous.step + 1, DELAYS.length - 1) : 0;
      if (entries.size >= 1000 && !entries.has(key)) entries.delete(entries.keys().next().value);
      entries.set(key, { signature, observation, step, checkedAt: now, nextAt: now + DELAYS[step] });
    },
    reset(key) { entries.delete(key); },
  };
}

function isDormantCloudFailure(job, now = Date.now()) {
  if (!job || !['failed', 'needs_action', 'cancelled'].includes(job.status)
    || (job.status === 'failed' && job.retryable === true)) return false;
  const created = Date.parse(job.createdAt || '');
  return Number.isFinite(created) && now - created > DAY_MS;
}

function quietFailureObservation(recordIds, response, { reconciliationOnly = false } = {}) {
  if (response?.success !== true || response?.data?.schemaVersion !== 1 || !Array.isArray(response.data.records)) return null;
  const wanted = new Set(recordIds), rows = response.data.records, seen = new Set();
  if (rows.length !== wanted.size) return null;
  for (const row of rows) {
    const quietStatuses = reconciliationOnly
      ? ['failed', 'deleted', 'absent', 'pending', 'processing', 'security_pending', 'security_submitting']
      : ['failed', 'deleted', 'absent'];
    if (!row || !wanted.has(row.recordId) || seen.has(row.recordId) || !quietStatuses.includes(row.status)) return null;
    seen.add(row.recordId);
  }
  return JSON.stringify(rows.map(row => [row.recordId, row.status]).sort((a,b) => a[0].localeCompare(b[0])));
}
module.exports = { createCloudCostPollGate, isDormantCloudFailure, quietFailureObservation, getRecoveryInboxSignature };
