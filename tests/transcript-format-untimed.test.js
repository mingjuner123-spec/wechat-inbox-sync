'use strict';
const assert = require('node:assert/strict');
const {
  buildUntimedTranscriptMarkdown,
} = require('../obsidian-plugin/wechat-inbox-sync/src/transcript-segment-utils');

const english = buildUntimedTranscriptMarkdown(
  'Hello world. This is a short English transcript.\nIt keeps word spaces.',
);
assert.ok(english.includes('Hello world.'));
assert.ok(english.includes('This is a short English transcript.'));
assert.ok(english.includes('It keeps word spaces.'));
assert.ok(!/###\s*\[\d{2}:\d{2}\]/.test(english), 'untimed transcript must not contain timestamps');

const chinese = buildUntimedTranscriptMarkdown('这是第一句。这是第二句。');
assert.ok(chinese.includes('这是第一句。'));
assert.ok(chinese.includes('这是第二句。'));
assert.ok(!/###\s*\[\d{2}:\d{2}\]/.test(chinese), 'untimed transcript must not contain timestamps');

console.log('untimed transcript and English spacing tests passed');
