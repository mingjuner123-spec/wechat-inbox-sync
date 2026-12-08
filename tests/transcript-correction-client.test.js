'use strict';
const assert = require('node:assert/strict');
const {
  correctTranscriptSegments,
  resolveCorrectionProvider,
} = require('../obsidian-plugin/wechat-inbox-sync/src/transcript-correction-client');

(async () => {
  const segments = [{ id: 0, text: '原始转写', startMs: 0, endMs: 1000 }];

  const disabled = await correctTranscriptSegments({
    segments,
    settings: { aiCorrectionEnabled: false },
  });
  assert.equal(disabled.applied, false);
  assert.equal(disabled.reason, 'disabled');
  assert.deepEqual(disabled.segments, segments);

  // Default-on must stay a no-op when no provider is configured. This is the
  // quota-exhausted / token-missing path: the transcript is returned unchanged
  // instead of failing the note.
  const noProvider = await correctTranscriptSegments({
    segments,
    settings: { aiCorrectionEnabled: true },
  });
  assert.equal(noProvider.applied, false);
  assert.equal(noProvider.reason, 'no-provider');
  assert.deepEqual(noProvider.segments, segments);

  assert.equal(resolveCorrectionProvider({}), null);

  const cloudCalls = [];
  const cloudRequest = async (payload) => {
    cloudCalls.push(payload);
    return {
      success: true,
      data: {
        segments: payload.segments.map((segment) => ({ ...segment, text: `${segment.text}。` })),
      },
    };
  };
  assert.equal(resolveCorrectionProvider({}, { cloudRequest }).name, 'cloudbase-hunyuan');
  const cloud = await correctTranscriptSegments({
    segments: [{ id: 0, text: '这是原始转写内容', startMs: 0, endMs: 1000 }],
    settings: { aiCorrectionEnabled: true },
    cloudRequest,
    jobId: 'job-cloud',
  });
  assert.equal(cloud.applied, true);
  assert.equal(cloud.provider, 'cloudbase-hunyuan');
  assert.equal(cloud.segments[0].text, '这是原始转写内容。');
  assert.equal(cloudCalls.length, 1);
  assert.equal(cloudCalls[0].jobId, 'job-cloud');

  const quotaCloud = await correctTranscriptSegments({
    segments: [{ id: 0, text: '这是原始转写内容', startMs: 0, endMs: 1000 }],
    settings: { aiCorrectionEnabled: true },
    cloudRequest: async () => {
      const error = new Error('quota');
      error.code = 'AI_CORRECTION_QUOTA_EXHAUSTED';
      throw error;
    },
  });
  assert.equal(quotaCloud.applied, false);
  assert.equal(quotaCloud.reason, 'all-failed');
  assert.equal(quotaCloud.segments[0].text, '这是原始转写内容');

  console.log('transcript correction client fallback tests passed');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
