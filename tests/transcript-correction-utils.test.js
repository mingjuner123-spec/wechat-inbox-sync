'use strict';

const assert = require('assert');
const {
  applyCorrectionToSegments,
  buildCorrectionBatches,
  buildCorrectionMessages,
  charEditDistance,
  normalizeCorrectionSegments,
  parseCorrectionResponse,
  validateCorrection,
} = require('../obsidian-plugin/wechat-inbox-sync/src/transcript-correction-utils');
const {
  DEFAULT_GLOSSARY,
  correctTranscriptSegments,
  resolveCorrectionProvider,
  resolveGlossary,
} = require('../obsidian-plugin/wechat-inbox-sync/src/transcript-correction-client');

const segments = [
  { startMs: 0, endMs: 1000, text: '今天我们聊一下转氨酶的问题。' },
  { startMs: 1000, endMs: 2000, text: '很多人对它没有概念。' },
];

function testCharEditDistance() {
  assert.strictEqual(charEditDistance('转氨酶', '转文字'), 2);
  assert.strictEqual(charEditDistance('', 'abc'), 3);
  assert.strictEqual(charEditDistance('同样', '同样'), 0);
}

function testBatchesRespectLimits() {
  const input = Array.from({ length: 90 }, (_, index) => ({ text: `第${index}段内容比较长一点点` }));
  const batches = buildCorrectionBatches(input, { maxChars: 30, maxSegments: 5 });
  assert.ok(batches.length > 1);
  for (const batch of batches) {
    assert.ok(batch.length <= 5);
    assert.ok(batch.reduce((total, item) => total + Array.from(item.text).length, 0) <= 30 + 12);
  }
  assert.strictEqual(batches.reduce((total, batch) => total + batch.length, 0), 90);
}

function testParseFencedJson() {
  const payload = parseCorrectionResponse('```json\n{"segments":[{"id":0,"text":"今天"}],"paragraphBreaks":[2]}\n```');
  assert.deepStrictEqual(payload.segments, [{ id: 0, text: '今天' }]);
  assert.deepStrictEqual(payload.paragraphBreaks, [2]);
}

function testValidateFallsBackPerSegment() {
  const batch = normalizeCorrectionSegments(segments);
  const payload = {
    segments: [
      { id: 0, text: '今天我们聊一下转文字的问题。' },
      { id: 1, text: '完全换掉的一句话，和原来没有任何关系。' },
    ],
  };
  const result = validateCorrection(batch, payload);
  assert.strictEqual(result.segments[0].text, '今天我们聊一下转文字的问题。');
  assert.strictEqual(result.segments[1].text, segments[1].text);
  assert.strictEqual(result.rejectedCount, 1);
}

function testValidateRejectsCountChange() {
  const batch = normalizeCorrectionSegments(segments);
  assert.throws(
    () => validateCorrection(batch, { segments: [{ id: 0, text: '只有一段' }] }),
    /segment count/,
  );
}

function testApplyCorrection() {
  const corrected = applyCorrectionToSegments(segments, [
    { id: 0, text: '今天我们聊一下转文字的问题。' },
    { id: 1, text: segments[1].text },
  ]);
  assert.strictEqual(corrected[0].text, '今天我们聊一下转文字的问题。');
  assert.strictEqual(corrected[0].startMs, 0);
  assert.strictEqual(corrected[1].text, segments[1].text);
}

function testProviderPriority() {
  assert.strictEqual(resolveCorrectionProvider({}), null);
  assert.strictEqual(resolveCorrectionProvider({ deepseekApiKey: 'a', aliyunApiKey: 'b' }).name, 'deepseek');
  assert.strictEqual(resolveCorrectionProvider({ aliyunApiKey: 'b' }).name, 'aliyun');
}

function testGlossaryDefaults() {
  assert.deepStrictEqual(resolveGlossary([]), DEFAULT_GLOSSARY);
  assert.deepStrictEqual(resolveGlossary(['Obsidian']), ['Obsidian']);
  assert.ok(DEFAULT_GLOSSARY.includes('Obsidian'));
}

async function testCorrectionHappyPath() {
  const calls = [];
  const result = await correctTranscriptSegments({
    segments,
    settings: { aiCorrectionEnabled: true, deepseekApiKey: 'test' },
    requestUrl: async (request) => {
      calls.push(request);
      return {
        status: 200,
        json: {
          choices: [{
            message: {
              content: JSON.stringify({
                segments: [
                  { id: 0, text: '今天我们聊一下转文字的问题。' },
                  { id: 1, text: segments[1].text },
                ],
                paragraphBreaks: [],
              }),
            },
          }],
        },
      };
    },
  });
  assert.strictEqual(result.applied, true);
  assert.strictEqual(result.segments[0].text, '今天我们聊一下转文字的问题。');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://api.deepseek.com/v1/chat/completions');
}

async function testCorrectionFallsBackOnBadResponse() {
  const result = await correctTranscriptSegments({
    segments,
    settings: { aiCorrectionEnabled: true, deepseekApiKey: 'test' },
    requestUrl: async () => ({ status: 500, text: 'boom' }),
  });
  assert.strictEqual(result.applied, false);
  assert.deepStrictEqual(result.segments, segments);
}

async function testCorrectionSkipsWhenDisabledOrWithoutKey() {
  const disabled = await correctTranscriptSegments({
    segments,
    settings: { aiCorrectionEnabled: false, deepseekApiKey: 'test' },
    requestUrl: async () => { throw new Error('must not be called'); },
  });
  assert.strictEqual(disabled.applied, false);
  const noKey = await correctTranscriptSegments({
    segments,
    settings: { aiCorrectionEnabled: true },
    requestUrl: async () => { throw new Error('must not be called'); },
  });
  assert.strictEqual(noKey.applied, false);
}

function testMessagesKeepIds() {
  const batch = normalizeCorrectionSegments(segments);
  const messages = buildCorrectionMessages(batch, { before: batch[0], after: undefined });
  assert.strictEqual(messages.length, 2);
  assert.ok(messages[0].content.includes('只做校对'));
  assert.ok(messages[1].content.includes('[0]'));
  assert.ok(messages[1].content.includes('[1]'));
  assert.ok(!messages[1].content.includes('专有名词'));
}

function testMessagesIncludeGlossary() {
  const batch = normalizeCorrectionSegments(segments);
  const messages = buildCorrectionMessages(batch, { glossary: ['Obsidian', 'Netcatty'] });
  assert.ok(messages[1].content.includes('Obsidian、Netcatty'));
}

async function main() {
  testCharEditDistance();
  testBatchesRespectLimits();
  testParseFencedJson();
  testValidateFallsBackPerSegment();
  testValidateRejectsCountChange();
  testApplyCorrection();
  testProviderPriority();
  testGlossaryDefaults();
  await testCorrectionHappyPath();
  await testCorrectionFallsBackOnBadResponse();
  await testCorrectionSkipsWhenDisabledOrWithoutKey();
  testMessagesKeepIds();
  testMessagesIncludeGlossary();
  console.log('transcript-correction-utils tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
