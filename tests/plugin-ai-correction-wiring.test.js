'use strict';

const assert = require('assert');
const Module = require('module');

const originalLoad = Module._load;
Module._load = function mockObsidian(request, parent, isMain) {
  if (request === 'obsidian') {
    return {
      Modal: class Modal {},
      Notice: class Notice { constructor() {} },
      Plugin: class Plugin {},
      PluginSettingTab: class PluginSettingTab {},
      Setting: class Setting {},
      requestUrl: async () => ({}),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const PluginClass = require('../obsidian-plugin/wechat-inbox-sync/main');
Module._load = originalLoad;

function createPlugin() {
  const plugin = new PluginClass();
  plugin.settings = { ...(plugin.settings || {}), aiCorrectionEnabled: true };
  plugin.getActiveBindings = () => [{ token: 'test-token' }];
  plugin.calls = [];
  plugin.requestJson = async (pathname, method, body) => {
    plugin.calls.push({ pathname, method, body });
    return {
      success: true,
      data: {
        segments: body.segments.map((segment) => ({ id: segment.id, text: `${segment.text}。` })),
      },
    };
  };
  return plugin;
}

(async () => {
  {
    // Without a record id the quota job id is unknown: stay local, call nothing.
    const plugin = createPlugin();
    const result = await plugin.applyAiTranscriptCorrection({
      transcription: '今天天气很好我们出去玩',
      transcriptionSegments: [{ startMs: 0, endMs: 1000, text: '今天天气很好我们出去玩' }],
    });
    assert.strictEqual(plugin.calls.length, 0);
    assert.strictEqual(result.transcription, '今天天气很好我们出去玩');
  }

  {
    const plugin = createPlugin();
    const result = await plugin.applyAiTranscriptCorrection({
      recordId: 'record-1',
      transcription: '今天天气很好我们出去玩',
      transcriptionSegments: [{ startMs: 0, endMs: 1000, text: '今天天气很好我们出去玩' }],
    });
    assert.strictEqual(plugin.calls.length, 1);
    assert.strictEqual(plugin.calls[0].pathname, '/transcript/correct');
    assert.strictEqual(plugin.calls[0].body.jobId, 'asr-record-1');
    assert.strictEqual(result.transcription, '今天天气很好我们出去玩。');
  }

  {
    const plugin = createPlugin();
    plugin.settings.aiCorrectionEnabled = false;
    await plugin.applyAiTranscriptCorrection({
      recordId: 'record-2',
      transcription: '今天天气很好我们出去玩',
      transcriptionSegments: [{ startMs: 0, endMs: 1000, text: '今天天气很好我们出去玩' }],
    });
    assert.strictEqual(plugin.calls.length, 0);
  }

  {
    // Cloud failure keeps the raw transcript and never throws.
    const plugin = createPlugin();
    plugin.requestJson = async () => {
      throw Object.assign(new Error('quota'), { status: 429, code: 'AI_CORRECTION_QUOTA_EXHAUSTED' });
    };
    const result = await plugin.applyAiTranscriptCorrection({
      recordId: 'record-3',
      transcription: '今天天气很好我们出去玩',
      transcriptionSegments: [{ startMs: 0, endMs: 1000, text: '今天天气很好我们出去玩' }],
    });
    assert.strictEqual(result.transcription, '今天天气很好我们出去玩');
  }

  console.log('AI correction wiring tests passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
