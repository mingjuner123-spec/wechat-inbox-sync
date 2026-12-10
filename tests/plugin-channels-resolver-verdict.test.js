'use strict';

// The resolver answers a platform verdict (image-text, removed, private) with
// an HTTP error body that carries a CHANNELS_* code. The plugin must surface
// that code unchanged; otherwise the user only ever sees a generic
// "内容解析失败" and the history record collapses to SYNC_FAILED.

const assert = require('node:assert');
const Module = require('module');

const requestUrlMock = async () => {
  throw new Error('direct feed token unavailable');
};
const originalLoad = Module._load;
Module._load = function mockObsidian(request, parent, isMain) {
  if (request === 'obsidian') {
    return {
      Modal: class Modal {},
      Notice: class Notice {},
      Plugin: class Plugin {},
      PluginSettingTab: class PluginSettingTab {},
      Setting: class Setting {},
      requestUrl: (...args) => requestUrlMock(...args),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const PluginClass = require('../obsidian-plugin/wechat-inbox-sync/main');
Module._load = originalLoad;
const helpers = PluginClass.__test;

function createPlugin(prepareError) {
  const plugin = new PluginClass();
  plugin.settings = helpers.mergeSettings({ aiProvider: 'local', localTranscriptionCommand: 'echo test' });
  plugin.fetchWechatChannelsFeedInfo = async () => {
    throw new Error('public feed probe unavailable');
  };
  const calls = [];
  plugin.requestJson = async (requestPath, method, body) => {
    calls.push({ requestPath, method, body });
    throw prepareError;
  };
  plugin.runConfiguredTranscription = async () => {
    throw new Error('transcription must not run when the resolver already refused the content');
  };
  return { plugin, calls };
}

function createRecord() {
  const url = 'https://weixin.qq.com/sph/Amk9feiOZo';
  return {
    _id: 'wechat-channels-image-text-1',
    type: 'link',
    content: url,
    metadata: {
      url,
      title: 'Generic shared title',
      webpageMediaType: 'audio_video',
      transcriptionMode: 'local',
      transcriptionStatus: 'pending',
    },
  };
}

async function expectTerminalCode(prepareError, expectedCode, messagePattern) {
  const { plugin, calls } = createPlugin(prepareError);
  let thrown = null;
  try {
    await plugin.hydrateWebpageMarkdown(createRecord(), '临时收集', '2026-12-10', '视频号图文', { token: 'PRO-WECHAT-CHANNELS' });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected a terminal error for ${expectedCode}`);
  assert.strictEqual(thrown.code, expectedCode);
  assert.match(String(thrown.message || ''), messagePattern);
  assert.strictEqual(calls.length, 1, 'a terminal verdict must not be retried');
  assert.strictEqual(calls[0].requestPath, '/media/prepare');
}

async function run() {
  const imageText = Object.assign(
    new Error('暂不支持视频号图文内容；请改用视频或其他方式收集。'),
    { code: 'CHANNELS_IMAGE_TEXT_UNSUPPORTED', status: 422, statusCode: 422 },
  );
  await expectTerminalCode(imageText, 'CHANNELS_IMAGE_TEXT_UNSUPPORTED', /暂不支持视频号图文/);

  const unavailable = Object.assign(
    new Error('平台返回：此内容暂时无法播放（可能已删除、失效或当前不可见）。'),
    { code: 'CHANNELS_CONTENT_UNAVAILABLE', status: 422, statusCode: 422 },
  );
  await expectTerminalCode(unavailable, 'CHANNELS_CONTENT_UNAVAILABLE', /暂时无法播放/);

  const privacy = Object.assign(
    new Error('该视频号内容仅作者可见，无法获取。'),
    { code: 'CHANNELS_PRIVACY_RESTRICTED', status: 422, statusCode: 422 },
  );
  await expectTerminalCode(privacy, 'CHANNELS_PRIVACY_RESTRICTED', /隐私/);

  // A generic resolver failure must keep the previous behaviour: the record is
  // saved as a link with a diagnostic instead of being reported as a platform
  // verdict the user cannot act on.
  const { plugin } = createPlugin(Object.assign(new Error('解析服务内部错误'), { status: 500, statusCode: 500 }));
  let genericThrown = null;
  let genericResult = null;
  try {
    genericResult = await plugin.hydrateWebpageMarkdown(createRecord(), '临时收集', '2026-12-10', '视频号图文', { token: 'PRO-WECHAT-CHANNELS' });
  } catch (error) {
    genericThrown = error;
  }
  assert.strictEqual(genericThrown && genericThrown.code, 'CHANNELS_SERVICE_UNAVAILABLE');
  assert.strictEqual(genericResult, null);

  console.log('plugin channels resolver verdict tests passed');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
