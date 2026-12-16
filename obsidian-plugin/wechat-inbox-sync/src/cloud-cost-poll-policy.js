'use strict';
const DAY_MS = 24 * 60 * 60 * 1000;
const DELAYS = [60000, 120000, 300000];

function nextShanghaiMidnight(now) {
  const offset = 8 * 60 * 60 * 1000;
  return (Math.floor((now + offset) / DAY_MS) + 1) * DAY_MS - offset;
}

function isQuiescentCloudFailure(job) {
  return Boolean(job && ['failed', 'needs_action', 'cancelled'].includes(job.status)
    && !(job.status === 'failed' && job.retryable === true));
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
    settle(key, { signature = '', quiet = false, observation = '', cadence = 'backoff' } = {}) {
      if (!quiet) { entries.delete(key); return; }
      const previous = entries.get(key), now = clock();
      const step = previous && previous.signature === signature && previous.observation === observation
        ? Math.min(previous.step + 1, DELAYS.length - 1) : 0;
      if (entries.size >= 1000 && !entries.has(key)) entries.delete(entries.keys().next().value);
      const nextAt = cadence === 'daily' ? nextShanghaiMidnight(now) : now + DELAYS[step];
      entries.set(key, { signature, observation, step, checkedAt: now, nextAt });
    },
    reset(key) { entries.delete(key); },
  };
}

function isDormantCloudFailure(job, now = Date.now()) {
  if (!isQuiescentCloudFailure(job)) return false;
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
module.exports = { createCloudCostPollGate, isDormantCloudFailure, quietFailureObservation, isQuiescentCloudFailure, nextShanghaiMidnight };

// Only schedule the *next* automatic observation. Prior REST replies never
// authorize a claim, a POST, a confirmation, or the reuse of a result body.
function createFallbackQueryCadence() {
  const rows = new Map();
  let deadline = Infinity;
  return {
    begin() { deadline = Infinity; },
    urgent() { deadline = Math.min(deadline, Date.now() + 60000); },
    deadline() { return deadline; },
    plan(key, { automatic, digest, visible, submitDue, dueAt, waiting, eligible }) {
      const previous = rows.get(key);
      rows.delete(key); // any exception, incomplete read or manual run disarms it
      if (!automatic || !eligible) return null;
      const started = Date.now();
      // Keep the first three minutes at full rate within existing sync opportunities.
      const steps = [60000,60000,60000,120000,180000];
      // A hidden job must never schedule an extra inbox pull. Its next check
      // rides a normal tick. Preserve deadlines only for actionable uploads.
      const remind = until => {
        deadline = Math.min(deadline, visible ? until : Infinity, submitDue > started ? submitDue : Infinity);
      };
      let wake;
      return {
        defer(resumeAt, bypass) {
          wake = resumeAt;
          if (!bypass && previous && previous.digest === digest && previous.wake === wake
            && started >= previous.at && started < previous.next && started < dueAt) {
            rows.set(key, previous);
            remind(previous.next);
            return true;
          }
          return false;
        },
        finish(valid) {
          if (!valid || !waiting) return;
          const step = previous && previous.digest === digest && previous.wake === wake && started >= previous.at
            ? Math.min(previous.step + 1, steps.length - 1) : 0;
          if (rows.size >= 256) rows.delete(rows.keys().next().value);
          rows.set(key, { at: started, digest, wake, step, next: Math.min(started + steps[step], dueAt, nextShanghaiMidnight(started)) });
          remind(rows.get(key).next);
        },
      };
    },
  };
}
module.exports.createFallbackQueryCadence = createFallbackQueryCadence;
