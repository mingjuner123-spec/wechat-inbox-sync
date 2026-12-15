'use strict';
const assert = require('node:assert/strict');
const { parseDoubaoAsrTaskState, parseDoubaoAsrResult } =
  require('../obsidian-plugin/wechat-inbox-sync/src/cloud-transcription-response-utils');
const { transcriptSegmentsCoverText, buildTranscriptSegmentsMarkdown } =
  require('../obsidian-plugin/wechat-inbox-sync/src/transcript-segment-utils');
const { validateCorrection } =
  require('../obsidian-plugin/wechat-inbox-sync/src/transcript-correction-utils');

const line = '我同意。';
const a = { text: line, start_time: 0, end_time: 850 };
const b = { text: line, startMs: 2000, endMs: 2850 };
const reply = (result) => parseDoubaoAsrTaskState({ status: 200, json: { result } });
const repeated = reply([{ utterances: [a, b] }, { utterances: [a, b] }]);
assert.equal(repeated.transcription, [line, line].join('\n'));
assert.deepEqual(repeated.transcriptionSegments, [
  { startMs: 0, endMs: 850, text: line }, { startMs: 2000, endMs: 2850, text: line },
]);
const simultaneous = reply({ utterances: [
  { ...a, speaker: 0 }, { ...a, additions: { speaker_id: 1 } }, { ...a, spk: 0 },
] });
assert.equal(simultaneous.transcription, '说话人0：我同意。\n说话人1：我同意。');
assert.deepEqual(simultaneous.transcriptionSegments.map(s => s.speaker), ['说话人0', '说话人1']);
assert.equal(parseDoubaoAsrResult({ result: { utterances: [{ text: line }, { text: line }] } }), line);
assert.equal(parseDoubaoAsrResult({ result: [{ text: line }, { result_text: line }] }), line);
assert.equal(parseDoubaoAsrResult({ result: { utterances: [a, { text: '插话' }, b] } }), line + '\n插话\n' + line);
const coverage = (chunks, raw) => transcriptSegmentsCoverText(chunks.map((text, i) => ({
  startMs: i * 1000, endMs: i * 1000 + 900, text,
})), raw);
assert.equal(coverage(['价格1250元'], '价格12.50元。'), false);
assert.equal(coverage(['价格12.', '50元'], '价格12.50元。'), true);
assert.equal(coverage(['涨幅30'], '涨幅30%'), false);
assert.equal(coverage(['变化30元'], '变化-30元'), false);
assert.equal(coverage(['版本14', '60'], '版本1.4.60'), false);
assert.equal(coverage(['正常句子', '第二句'], '正常句子，第二句。'), true);
// Exact existing release rendering for the same input as the legacy app test.
assert.equal(buildTranscriptSegmentsMarkdown([
  { startMs: 0, endMs: 2000, text: '开场' },
  { startMs: 62000, endMs: 65000, text: '第二段', speaker: '说话人2' },
]), '## 分段转写\n\n### [00:00]\n\n开场。\n\n### [01:02]\n\n第二段。\n');
function guard(before, after, reject) {
  const result = validateCorrection([{ id: 0, text: before }], { segments: [{ id: 0, text: after }] });
  assert.equal(result.rejectedCount, Number(reject));
  assert.equal(result.segments[0].text, reject ? before : after);
}
const long = '提交申请之前请先检查数据，仔细核对清单，确认全部步骤无误之后再上传文件。请撤销。';
guard(long, long.replace('请撤销。', ''), true);
guard(long, long.replace('核对清单', ''), true);
guard('本套餐延长有效期为60天。', '本套餐延长有效期为60年。', true);
guard('本次实际支付500 元。', '本次实际支付500 美元。', true);
guard('明天不需要登记，需要缴费。', '明天需要登记，不需要缴费。', true);
guard('本季度收入同比提高20%。', '本季度收入同比下降20%。', true);
guard('这份备按材料还不够完整。', '这份备案材料还不够完整。', false);
guard('这项业务今天不能办理', '这项业务，今天不能办理。', false);
guard('Please check teh details.', 'Please check the details.', false);
console.log('Timed repeats, speaker identity, numeric coverage, existing layout and correction guards passed');
