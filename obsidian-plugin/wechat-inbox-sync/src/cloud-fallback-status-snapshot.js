'use strict';
const { sameCloudFallbackDelivery } = require('./cloud-fallback-job-utils');

const REUSABLE_STATUSES = new Set(['queued', 'acquiring', 'transcribing', 'submitting']);
const MAX_SNAPSHOT_AGE_MS = 5000;

// Per-poll evidence only: never persist this permission or reuse a local cache
// on a later poll. The server opt-in preserves GET's stale-job retirement work.
function canReuseCloudFallbackStatusSnapshot(current, snapshot, now = Date.now()) {
  const observed = snapshot && snapshot.job;
  const age = now - (snapshot && snapshot.receivedAt);
  return Boolean(current && observed && Number.isFinite(age) && age >= 0 && age < MAX_SNAPSHOT_AGE_MS
    && REUSABLE_STATUSES.has(current.status) && current.status === observed.status
    && current.jobId === observed.jobId && current.deliveryKey && current.deliveryKey === observed.deliveryKey
    && current.attemptId === observed.attemptId && current.updatedAt === observed.updatedAt
    && sameCloudFallbackDelivery(current, observed));
}

module.exports = { canReuseCloudFallbackStatusSnapshot };
