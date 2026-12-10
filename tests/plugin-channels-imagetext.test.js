'use strict';

// A WeChat Channels image-text post has pictures and a description but no
// audio. It must be saved as a picture note and must never be routed through
// local transcription.

const assert = require('node:assert');
const Module = require('module');

const originalLoad = Module._load;
Module._load = function mockObsidian(request, parent, isMain) {
  if (request === 'obsidian') {
    return {
      Modal: class Modal {},
      Notice: class Notice {},
      Plugin: class Plugin {},
      PluginSettingTab: class PluginSettingTab {},
      Setting: class Setting {},
      requestUrl: async () => { throw new Error('public feed probe unavailable'); },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const PluginClass = require('../obsidian-plugin/wechat-inbox-sync/main');
Module._load = originalLoad;
const helpers = PluginClass.__test;
const life = require('../obsidian-plugin/wechat-inbox-sync/src/sync-lifecycle-utils');

const url = 'https://weixin.qq.com/sph/Amk9feiOZo';
const images = [
  'https://finder.video.qq.com/251/20304/stodownload?encfilekey=one',
  'https://finder.video.qq.com/251/20304/stodownload?encfilekey=two',
];

function createRecord() {
  return {
    _id: 'wechat-channels-imagetext-1',
    type: 'webpage',
    content: url,
    metadata: { url, title: 'Generic shared title', transcriptionStatus: 'pending' },
  };
}

function createPlugin() {
  const plugin = new PluginClass();
  plugin.settings = helpers.mergeSettings({ aiProvider: 'local' });
  plugin.fetchWechatChannelsFeedInfo = async () => { throw new Error('public feed probe unavailable'); };
  const prepareCalls = [];
  plugin.requestJson = async (requestPath, method, body) => {
    prepareCalls.push({ requestPath, method, body });
    return {
      success: true,
      data: {
        kind: 'image-text',
        images,
        imageCount: images.length,
        mediaUrl: '',
        source: 'wechat-channels-provider-v1',
        title: '耳鸣 是可以治疗的',
        author: '作者甲',
        description: '耳鸣 是可以治疗的 #健康',
        tags: ['#健康'],
        coverUrl: '',
      },
    };
  };
  let transcriptionCalls = 0;
  plugin.runConfiguredTranscription = async () => {
    transcriptionCalls += 1;
    throw new Error('image-text posts must not be transcribed');
  };
  return { plugin, prepareCalls, transcriptionCalls: () => transcriptionCalls };
}

async function run() {
  const { plugin, prepareCalls, transcriptionCalls } = createPlugin();
  const hydrated = await plugin.hydrateWebpageMarkdown(createRecord(), '', '', '视频号图文', { token: 'PRO-WECHAT-CHANNELS' });

  assert.strictEqual(prepareCalls.length, 1, 'image-text must prepare exactly once');
  assert.strictEqual(prepareCalls[0].requestPath, '/media/prepare');
  assert.strictEqual(transcriptionCalls(), 0, 'image-text must never reach transcription');
  assert.strictEqual(hydrated.metadata.conversionStatus, 'success');
  assert.strictEqual(hydrated.metadata.contentCategory, '图文');
  assert.strictEqual(hydrated.metadata.title, '耳鸣 是可以治疗的');
  assert.match(hydrated.metadata.markdown, /## 视频号图文/);
  for (const image of images) {
    assert.ok(hydrated.metadata.markdown.includes(image), 'every picture must be embedded');
  }
  assert.match(hydrated.metadata.markdown, /耳鸣 是可以治疗的/);
  assert.match(hydrated.metadata.markdown, /原始链接：https:\/\/weixin\.qq\.com\/sph\/Amk9feiOZo/);
  assert.strictEqual(life.getSyncLifecycleOutcomeError(hydrated), null, 'a saved image-text post is not a failure');

  // A video record keeps the existing media path.
  const video = new PluginClass();
  video.settings = helpers.mergeSettings({ aiProvider: 'local' });
  video.fetchWechatChannelsFeedInfo = async () => { throw new Error('probe unavailable'); };
  video.requestJson = async () => ({ success: true, data: { mediaUrl: 'https://finder.video.qq.com/251/20302/stodownload?x=1', source: 'wechat-channels-provider-v1' } });
  let transcribedWith = '';
  video.runConfiguredTranscription = async (mediaUrl) => {
    transcribedWith = mediaUrl;
    return { transcription: '这是一段用于验证视频号视频转写链路的合成文字，长度足够。', source: 'local' };
  };
  const videoRecord = createRecord();
  videoRecord.content = 'https://weixin.qq.com/sph/ApRhASonkP';
  videoRecord.metadata.url = videoRecord.content;
  const videoResult = await video.hydrateWebpageMarkdown(videoRecord, '', '', '视频号视频', { token: 'PRO-WECHAT-CHANNELS' });
  assert.strictEqual(transcribedWith, 'https://finder.video.qq.com/251/20302/stodownload?x=1');
  assert.strictEqual(videoResult.metadata.transcriptionStatus, 'success');

  console.log('plugin channels image-text tests passed');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
