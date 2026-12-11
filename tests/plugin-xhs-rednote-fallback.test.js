'use strict';
// An overseas or proxied network is routed from xhslink.com to the
// international RedNote site. The local client cannot parse that host, so the
// share link is handed to the cloud nodes once before the local verdict is
// reported. Other unexpected hosts stay a local verdict.
const assert = require('node:assert/strict');
const Module = require('node:module');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');

const SHARE_URL = 'http://xhslink.com/o/rednoteCase';
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
let redirectLocation = 'https://www.rednote.com/explore/abc123';

function fakeRequest(url, options, callback) {
  const request = new EventEmitter();
  request.setTimeout = () => request;
  request.destroy = () => {};
  request.end = () => {
    process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = 302;
      response.headers = { location: redirectLocation };
      response.resume = () => {};
      callback(response);
    });
  };
  return request;
}
http.request = fakeRequest;
https.request = fakeRequest;

const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === 'obsidian') return {
    Plugin: class {}, PluginSettingTab: class {}, Setting: class {}, Modal: class {},
    Notice: class {}, requestUrl: async () => { throw new Error('Unexpected network'); },
  };
  if (name === 'electron') return {};
  return originalLoad.call(this, name, ...args);
};
const Plugin = require('../obsidian-plugin/wechat-inbox-sync/main');
Module._load = originalLoad;
const helpers = Plugin.__test;

function fixture() {
  const plugin = new Plugin();
  plugin.settings = helpers.mergeSettings({ aiProvider: 'off', cloudFallbackEnabled: true });
  plugin.showSyncProgress = () => {};
  plugin.getConfiguredLocalAsrInstallRoot = () => require('node:os').tmpdir();
  return plugin;
}

const record = { id: 'record-rednote', type: 'webpage', content: SHARE_URL, metadata: { url: SHARE_URL } };
const binding = { token: 'fixture-token' };

async function run() {
  // 1. The link is handed to the cloud, and the cloud answer becomes the record.
  {
    const plugin = fixture();
    const gateCalls = [];
    plugin.evaluateCloudFallbackUserGate = async (options) => { gateCalls.push(options); return { allowed: true }; };
    const submissions = [];
    plugin.submitCloudFallbackJob = async (payload) => {
      submissions.push(payload);
      return {
        status: 'succeeded', jobId: 'job-rednote', sourceType: 'xiaohongshu_url',
        content: { markdown: '云端解析出的正文', title: '云端标题', imageUrls: [], tags: [] },
      };
    };
    const result = await plugin.hydrateWebpageMarkdown(record, '', '', '测试', binding);
    assert.equal(submissions.length, 1, 'a RedNote redirect submits exactly one cloud job');
    assert.equal(submissions[0].sourceType, 'xiaohongshu_url');
    assert.equal(submissions[0].sourceUrl, SHARE_URL, 'the original share link is submitted, not the RedNote URL');
    assert.equal(gateCalls[0].requireTranscriptionComponent, false, 'the local transcription component played no part in a routing failure');
    assert.equal(result.metadata.markdown, '云端解析出的正文');
    assert.equal(result.metadata.cloudFallbackJobId, 'job-rednote');
  }

  // 2. A queued job keeps the record pending instead of reporting a local defect.
  {
    const plugin = fixture();
    plugin.evaluateCloudFallbackUserGate = async () => ({ allowed: true });
    plugin.submitCloudFallbackJob = async () => ({ status: 'queued', jobId: 'job-rednote-queued' });
    await assert.rejects(
      () => plugin.hydrateWebpageMarkdown(record, '', '', '测试', binding),
      (error) => error.code === 'CLOUD_FALLBACK_QUEUED' || /queued|云端/.test(String(error.code || '')),
      'a queued cloud job must not surface as a local failure',
    );
  }

  // 3. A blocked gate keeps the local verdict and records why nothing was submitted.
  {
    const plugin = fixture();
    plugin.evaluateCloudFallbackUserGate = async () => ({ allowed: false, code: 'CLOUD_FALLBACK_BINDING_REQUIRED', message: '云端兜底未启用' });
    let submissions = 0;
    plugin.submitCloudFallbackJob = async () => { submissions += 1; return { status: 'queued' }; };
    await assert.rejects(
      () => plugin.hydrateWebpageMarkdown(record, '', '', '测试', binding),
      (error) => {
        assert.equal(error.code, 'XIAOHONGSHU_REDNOTE_REDIRECT');
        assert.equal(submissions, 0);
        assert.equal(error.cloudFallback && error.cloudFallback.code, 'CLOUD_FALLBACK_BINDING_REQUIRED');
        assert.match(error.message, /RedNote/);
        return true;
      },
    );
  }

  // 4. Cloud fallback switched off: no submission, local verdict only.
  {
    const plugin = fixture();
    plugin.settings.cloudFallbackEnabled = false;
    let submissions = 0;
    plugin.submitCloudFallbackJob = async () => { submissions += 1; return { status: 'queued' }; };
    await assert.rejects(
      () => plugin.hydrateWebpageMarkdown(record, '', '', '测试', binding),
      (error) => error.code === 'XIAOHONGSHU_REDNOTE_REDIRECT' && submissions === 0,
    );
  }

  // 5. An unrelated external host is never handed to the cloud.
  {
    redirectLocation = 'https://example.com/landing';
    const plugin = fixture();
    let submissions = 0;
    plugin.submitCloudFallbackJob = async () => { submissions += 1; return { status: 'queued' }; };
    await assert.rejects(
      () => plugin.hydrateWebpageMarkdown(record, '', '', '测试', binding),
      (error) => error.code === 'XIAOHONGSHU_EXTERNAL_REDIRECT_BLOCKED' && submissions === 0,
    );
    redirectLocation = 'https://www.rednote.com/explore/abc123';
  }

  console.log('xiaohongshu rednote cloud fallback tests passed');
}

run()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => { http.request = originalHttpRequest; https.request = originalHttpsRequest; });
