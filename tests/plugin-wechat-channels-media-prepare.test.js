const assert = require('assert');
const Module = require('module');

let requestUrlMock = async () => ({});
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

async function run() {
  const plugin = new PluginClass();
  plugin.settings = helpers.mergeSettings({
    aiProvider: 'local',
    localTranscriptionCommand: 'echo test',
    saveOriginalMediaEnabled: true,
  });
  const binding = { token: 'PRO-WECHAT-CHANNELS' };
  const apiCalls = [];
  plugin.fetchWechatChannelsFeedInfo = async () => {
    throw new Error('direct feed token unavailable');
  };
  plugin.requestJson = async (requestPath, method, body, requestBinding, options) => {
    apiCalls.push({ requestPath, method, body, requestBinding, options });
    return {
      success: true,
      data: {
        mediaUrl: 'https://finder.video.qq.com/media/short-lived-token',
        source: 'wechat-channels-feed',
        author: 'Original Author',
        description: 'Original post body. #Obsidian #Knowledge',
        tags: ['#Obsidian', '#Knowledge'],
        coverUrl: 'https://finder.video.qq.com/source-cover.jpg',
        title: '服务端解析的视频号标题',
        interactInfo: {
          readCount: '1.2万',
          likeCount: 56,
          favCount: 9,
          commentCount: 7,
          forwardCount: 8,
        },
        expiresAt: '2026-09-02T12:00:00.000Z',
      },
    };
  };
  const transcriptionCalls = [];
  plugin.runConfiguredTranscription = async (mediaUrl, options = {}) => {
    transcriptionCalls.push({ mediaUrl, options });
    return {
      transcription: '这是通过云端解析媒体地址后在本地完成的视频号转写。',
      source: 'local',
    };
  };

  const sourceRecord = {
    _id: 'wechat-channels-record-1',
    type: 'link',
    content: 'https://weixin.qq.com/sph/A7ULN6a876',
    metadata: {
      url: 'https://weixin.qq.com/sph/A7ULN6a876',
      title: 'Generic shared title',
      webpageMediaType: 'audio_video',
      transcriptionMode: 'local',
      transcriptionStatus: 'pending',
    },
  };
  assert.strictEqual(helpers.shouldHydrateLinkAsWebpage(sourceRecord.metadata.url), true);
  const hydrated = await plugin.hydrateWebpageMarkdown(
    sourceRecord,
    '临时收集',
    '2026-09-02',
    '视频号测试',
    binding,
  );

  assert.strictEqual(apiCalls.length, 1);
  assert.strictEqual(apiCalls[0].requestPath, '/media/prepare');
  assert.strictEqual(apiCalls[0].method, 'POST');
  assert.strictEqual(apiCalls[0].body.url, sourceRecord.metadata.url);
  assert.strictEqual(apiCalls[0].body.recordId, sourceRecord._id);
  assert.strictEqual(apiCalls[0].body.source, 'wechat-channels-local-transcription');
  assert.strictEqual(apiCalls[0].requestBinding, binding);
  assert.strictEqual(apiCalls[0].options.noCache, true);
  assert.strictEqual(transcriptionCalls.length, 1);
  assert.strictEqual(transcriptionCalls[0].mediaUrl, 'https://finder.video.qq.com/media/short-lived-token');
  assert.strictEqual(transcriptionCalls[0].options.binding, binding);
  assert.strictEqual(hydrated.metadata.transcriptionStatus, 'success');
  assert.strictEqual(hydrated.metadata.transcriptionSource, 'local');
  assert.strictEqual(hydrated.metadata.transcription, '这是通过云端解析媒体地址后在本地完成的视频号转写。');
  assert.strictEqual(hydrated.metadata.mediaUrl, 'https://finder.video.qq.com/media/short-lived-token');
  assert.notStrictEqual(hydrated.metadata.title, sourceRecord.metadata.title);
  assert.strictEqual(hydrated.metadata.sourceTitle, hydrated.metadata.title);
  assert.strictEqual(hydrated.metadata.author, 'Original Author');
  assert.strictEqual(hydrated.metadata.description, 'Original post body. #Obsidian #Knowledge');
  assert.deepStrictEqual(hydrated.metadata.keywords, ['#Obsidian', '#Knowledge']);
  assert.strictEqual(hydrated.metadata.coverUrl, 'https://finder.video.qq.com/source-cover.jpg');
  assert.strictEqual(hydrated.metadata.aiMetadataSource, 'wechat-channels-feed');
  assert.strictEqual(hydrated.metadata.sourceMetadataComplete, true);
  assert.deepStrictEqual({ ...hydrated.metadata.socialMetrics, capturedAt: undefined }, {
    views: 12000,
    likes: 56,
    collects: 9,
    comments: 7,
    shares: 8,
    capturedAt: undefined,
  });
  assert.ok(hydrated.metadata.markdown.includes('## 视频封面'));
  assert.ok(hydrated.metadata.markdown.includes('![视频封面](https://finder.video.qq.com/source-cover.jpg)'));
  assert.ok(hydrated.metadata.markdown.includes('## 发布正文'));
  assert.ok(hydrated.metadata.markdown.includes('Original post body. #Obsidian #Knowledge'));
  assert.ok(hydrated.metadata.markdown.includes('## 标签'));
  assert.ok(hydrated.metadata.markdown.includes('#Obsidian #Knowledge'));
  let aiMetadataInput = null;
  let aiMetadataCalls = 0;
  plugin.hasProFeatureAccess = async () => true;
  plugin.generateMetadataWithDeepSeek = async (record) => {
    aiMetadataCalls += 1;
    aiMetadataInput = record;
    return {
      title: '用 AI 整理视频号口播内容',
      description: '介绍如何将视频号内容转写并整理进本地知识库。',
      keywords: ['视频号转写', '本地知识库', 'AI整理'],
    };
  };
  const aiEnriched = await plugin.enrichRecordMetadataWithAi(hydrated, binding);
  assert.notStrictEqual(aiEnriched, hydrated);
  assert.ok(helpers.extractAiMetadataInputText(aiMetadataInput).includes('这是通过云端解析媒体地址后在本地完成的视频号转写。'));
  assert.ok(helpers.extractAiMetadataInputText(aiMetadataInput).includes('Original post body. #Obsidian #Knowledge'));
  assert.strictEqual(aiEnriched.metadata.semanticTitle, '用 AI 整理视频号口播内容');
  assert.strictEqual(aiEnriched.metadata.description, '介绍如何将视频号内容转写并整理进本地知识库。');
  assert.deepStrictEqual(aiEnriched.metadata.keywords, ['视频号转写', '本地知识库', 'AI整理']);
  assert.strictEqual(aiEnriched.metadata.aiMetadataSource, 'cloud');
  assert.strictEqual(aiEnriched.metadata.sourceTitle, '服务端解析的视频号标题');
  assert.strictEqual(aiMetadataCalls, 1);

  const directDeepSeekPlugin = new PluginClass();
  directDeepSeekPlugin.settings = helpers.mergeSettings({
    deepseekApiKey: 'test-only-key',
    deepseekBaseUrl: 'https://api.example.test/chat/completions',
  });
  const directDeepSeekRequests = [];
  directDeepSeekPlugin.requestExternalJson = async () => { throw new Error('legacy local API credentials must not be used'); };
  directDeepSeekPlugin.requestJson = async (url, method, requestBody, requestBinding) => {
    directDeepSeekRequests.push({ url, method, requestBody });
    assert.strictEqual(requestBinding, binding);
    return { data: {
      title: 'Reusable Video Knowledge Assets',
      description: 'Summarizes local transcription into a reusable knowledge asset.',
      keywords: ['local transcription', 'knowledge base', 'AI organization'],
    } };
  };
  const directDeepSeekMetadata = await directDeepSeekPlugin.generateMetadataWithDeepSeek(hydrated, binding);
  assert.strictEqual(directDeepSeekRequests.length, 1);
  assert.strictEqual(directDeepSeekMetadata.title, 'Reusable Video Knowledge Assets');
  assert.strictEqual(directDeepSeekRequests[0].url, '/metadata/generate');
  assert.strictEqual(directDeepSeekRequests[0].method, 'POST');
  assert.ok(directDeepSeekRequests[0].requestBody.content.includes(hydrated.metadata.transcription));
  assert.ok(!JSON.stringify(directDeepSeekRequests[0].requestBody).includes('test-only-key'));

  let failedTitleRequestCount = 0;
  directDeepSeekPlugin.requestJson = async () => {
    failedTitleRequestCount += 1;
    throw new Error('cloud metadata unavailable');
  };
  await assert.rejects(directDeepSeekPlugin.generateMetadataWithDeepSeek(hydrated, binding), /cloud metadata unavailable/);
  assert.strictEqual(failedTitleRequestCount, 1, 'cloud failure must not fall back to a legacy local API key');
  plugin.generateMetadataWithDeepSeek = async () => ({
    title: '这是通过云端解析媒体地址后在本地完成的视频号转写',
    description: '介绍视频号本地转写与知识库整理的完整流程。',
    keywords: ['视频号转写', '本地知识库', 'AI整理'],
  });
  const copiedOpeningRejected = await plugin.enrichRecordMetadataWithAi(hydrated, binding);
  assert.strictEqual(copiedOpeningRejected.metadata.semanticTitle, '视频号转写与本地知识库');
  assert.notStrictEqual(
    copiedOpeningRejected.metadata.semanticTitle,
    '这是通过云端解析媒体地址后在本地完成的视频号转写',
  );

  const completeNonChannelsRecord = {
    type: 'webpage',
    content: 'https://example.com/complete',
    metadata: {
      url: 'https://example.com/complete',
      sourceMetadataComplete: true,
      transcriptionStatus: 'success',
      transcription: '其他平台完整转写。',
      platform: '其他平台',
    },
  };
  const skippedNonChannelsAi = await plugin.enrichRecordMetadataWithAi(completeNonChannelsRecord, binding);
  assert.strictEqual(skippedNonChannelsAi, completeNonChannelsRecord);
  assert.strictEqual(aiMetadataCalls, 1);

  plugin.generateMetadataWithDeepSeek = async () => {
    throw new Error('AI provider unavailable');
  };
  const aiFailureFallback = await plugin.enrichRecordMetadataWithAi(hydrated, binding);
  assert.strictEqual(aiFailureFallback.metadata.title, '服务端解析的视频号标题');
  assert.strictEqual(aiFailureFallback.metadata.description, 'Original post body. #Obsidian #Knowledge');
  assert.deepStrictEqual(aiFailureFallback.metadata.keywords, ['#Obsidian', '#Knowledge']);
  assert.ok(aiFailureFallback.metadata.aiMetadataError);

  const writtenBinaries = [];
  plugin.ensureProFeatureAccess = async () => ({ hasAccess: true });
  plugin.app = {
    vault: {
      adapter: {
        writeBinary: async (filePath, buffer) => {
          writtenBinaries.push([filePath, Buffer.from(buffer)]);
        },
      },
      createFolder: async () => {},
    },
  };
  plugin.ensureFolder = async () => {};
  const videoBuffer = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom'),
    Buffer.from('vide'),
    Buffer.alloc(1024, 1),
  ]);
  plugin.downloadArrayBuffer = async (mediaUrl) => {
    assert.strictEqual(mediaUrl, 'https://finder.video.qq.com/media/short-lived-token');
    return videoBuffer;
  };
  const withAttachment = await plugin.saveSourceMediaAttachment(
    hydrated,
    '临时收集',
    '2026-09-02',
    '视频号测试',
  );

  assert.strictEqual(writtenBinaries.length, 1);
  assert.strictEqual(
    writtenBinaries[0][0],
    '临时收集/音视频附件/2026-09-02/视频号测试-wechat-chann.mp4',
  );
  assert.deepStrictEqual(writtenBinaries[0][1], videoBuffer);
  assert.strictEqual(
    withAttachment.metadata.sourceMediaAttachmentPath,
    '临时收集/音视频附件/2026-09-02/视频号测试-wechat-chann.mp4',
  );

  // When both our feed probe and the media service fail, the user must see the
  // service state instead of a generic content-extraction failure.
  const unavailablePlugin = new PluginClass();
  unavailablePlugin.settings = helpers.mergeSettings({ aiProvider: 'local' });
  unavailablePlugin.fetchWechatChannelsFeedInfo = async () => {
    throw new Error('feed probe unavailable');
  };
  unavailablePlugin.requestJson = async () => {
    throw Object.assign(new Error('视频号媒体解析服务暂不可用'), { code: 'HTTP_502' });
  };
  await assert.rejects(
    unavailablePlugin.hydrateWebpageMarkdown(
      { ...sourceRecord, _id: 'wechat-channels-record-502' },
      '临时收集',
      '2026-09-02',
      '视频号测试',
      binding,
    ),
    error => error && error.code === 'CHANNELS_SERVICE_UNAVAILABLE',
  );
}

run()
  .then(() => require('./pre-media-handoff-cases')())
  .then(() => require('./xhs-short-link-handoff-cases')())
  .then(() => console.log('plugin-wechat-channels-media-prepare.test.js passed'))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
