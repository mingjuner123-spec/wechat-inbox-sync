'use strict';

// Synthetic transcript snippets only. Exercise the actual release bundle.
const assert = require('node:assert/strict');
const Module = require('node:module');
const load = Module._load;
let Plugin;
try {
  Module._load = function mock(request, parent, main) {
    if (request !== 'obsidian') return load.call(this, request, parent, main);
    return {
      Plugin: class {}, Modal: class {}, Notice: class {}, PluginSettingTab: class {}, Setting: class {},
      requestUrl: async () => { throw Error('No network in this test'); },
    };
  };
  Plugin = require('../obsidian-plugin/wechat-inbox-sync/main');
} finally {
  Module._load = load;
}

const first = '先保存到 Obsidian。';
const middle = '检查一下保存结果。';
const last = '最后不要删除原文。';
const parts = [first, middle, last];
const full = parts.join('');
const cases = [];
function test(name, transcription, source, reply, expected = transcription, calls = 1, expectedSegments = reply) {
  cases.push({ name, transcription, source, reply, expected, calls, expectedSegments });
}
test('missing tail', first + last, [first], [first], first + last, 0);
for (const [label, segments] of [
  ['missing head', [middle, last]], ['missing middle', [first, last]],
  ['reordered', [middle, first, last]], ['duplicated', [first, first, last]],
  ['empty slot', [first, '', middle, last]], ['unexpected suffix', [...parts, last]],
]) test(label, full, segments, segments, full, 0);
test('sidecar lost decimal', '本次费用为12.50元。', ['本次费用为1250元。'], ['本次费用为1250元。'], undefined, 0);
test('unchanged keeps separators', '  ' + first + ' \r\n' + last + '\t', [first, last], [first, last]);
for (const [label, before, after] of [
  ['lost negation', '这笔款项目前不需要支付。', '这笔款项目前需要支付。'],
  ['new negation', '这个文件现在可以直接打开。', '这个文件现在不可以直接打开。'],
  ['english negation', 'Please do not delete the original file.', 'Please do delete the original file.'],
  ['changed price', '本月使用费用为 100 元。', '本月使用费用为 900 元。'],
  ['version', '插件版本为 1.4.60。', '插件版本为 1.4.50。'],
  ['lost decimal', '本次费用为12.50元。', '本次费用为1250元。'],
  ['signed number', '本月变化是-30元。', '本月变化是30元。'],
  ['percent', '本季度增长幅度是30%。', '本季度增长幅度是30。'],
  ['Chinese quantity', '本月费用一共三百元。', '本月费用一共五百元。'],
]) test(label, before, [before], [after]);
test('cross-segment decimal', '本次费用为12.50元。', ['本次费用为12.', '50元。'], ['本次费用为12', '50元。']);
const typo = '今天准备做一份备按材料。';
const good = '今天准备做一份备案材料。';
const fact = '本月使用费用为 100 元。';
test('normal correction', typo, [typo], [good], good);
test('punctuation', '今天我们一起测试一下', ['今天我们一起测试一下'], ['今天我们一起测试一下。'], '今天我们一起测试一下。');
test('reject one segment only', fact + '\n' + typo, [fact, typo], [fact.replace('100', '900'), good], fact + '\n' + good, 1, [fact, good]);
test('keep intervening English spaces', 'Please save this ' + typo, ['Please save this', typo], ['Please save this', good], 'Please save this ' + good);
test('legitimate repeat', first + first, [first, first], [first, first]);

(async () => {
  let failed = 0;
  for (const c of cases) {
    const plugin = new Plugin();
    plugin.settings = { aiCorrectionEnabled: true };
    plugin.getActiveBindings = () => [{}];
    let calls = 0;
    plugin.requestJson = async (_path, _method, body) => {
      calls++;
      return { success: true, data: { segments: body.segments.map(({ id }) => ({ id, text: c.reply[id] })) } };
    };
    const input = {
      recordId: 'synthetic',
      transcription: c.transcription,
      transcriptionSegments: c.source.map((text, i) => ({ text, startMs: i * 1000, endMs: i * 1000 + 900, speaker: 'A' })),
    };
    const saved = JSON.parse(JSON.stringify(input));
    const output = await plugin.applyAiTranscriptCorrection(input);
    try {
      assert.deepEqual(input, saved);
      assert.equal(output.transcription, c.expected);
      assert.equal(calls, c.calls);
      if (c.expected === c.transcription) assert.deepEqual(output, saved);
      else assert.deepEqual(output.transcriptionSegments, saved.transcriptionSegments.map((s, i) => ({
        ...s, text: c.expectedSegments[i],
      })));
    } catch (error) {
      failed++;
      console.error('FAIL', c.name, error.message.split('\n')[0]);
    }
  }
  console.log('fidelity', cases.length - failed, '/', cases.length, 'passed');
  if (failed) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
