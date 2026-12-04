'use strict';
const assert = require('node:assert/strict');
const Module = require('node:module');
const { selectFailureDetail, failureMessage, observedFailureStage, reportedFailureDetail } = require('../obsidian-plugin/wechat-inbox-sync/src/failure-reason-utils');
const { normalizeDiagnosticEvent } = require('../obsidian-plugin/wechat-inbox-sync/src/sync-diagnostic-reporter');
const originalLoad = Module._load;
Module._load = function(name, ...args) {
  if (name === 'obsidian') return { Plugin: class {}, Modal: class {}, Notice: class {}, PluginSettingTab: class {}, Setting: class {} };
  return originalLoad.call(this, name, ...args);
};
const Plugin = require('../obsidian-plugin/wechat-inbox-sync/main.js');
Module._load = originalLoad;
const plugin = new Plugin(); plugin.settings = {};
plugin.queueSyncDiagnosticEvent = event => normalizeDiagnosticEvent({ ...event, eventId: 'evt-test',
  pluginVersion: '1.3.217', platform: 'windows', occurredAt: '2026-11-02T00:00:00Z' });
function queue(error) { return plugin.queueSyncDiagnosticFailure({ error, recordId: 'record-test',
  attemptId: 'attempt-test-01', diagnosticId: 'diagnostic-test', binding: { token: 'synthetic-only' }, stage: 'processing' }); }
const nested = code => ({ code: 'EXTRACTION_FAILED', diagnostic: { source: 'douyin-resolution',
  failureCode: code, failure: { code, stage: 'prepare' }, outcome: 'failed' } });
const pro = queue(nested('PRO_REQUIRED'));
const redirect = { code: 'XIAOHONGSHU_EXTERNAL_REDIRECT_BLOCKED' };
assert.equal(queue(redirect).errorCode, redirect.code);
assert.match(failureMessage(redirect), /非小红书网站/);
assert.doesNotMatch(failureMessage(redirect), /未取得这条/);
assert.equal(pro.errorCode, 'PRO_REQUIRED'); assert.equal(pro.errorType, 'EXTRACTION_FAILED'); assert.equal(pro.stage, 'fetch');
assert.match(failureMessage(nested('PRO_REQUIRED')), /不要重复购买/);
assert.doesNotMatch(failureMessage(nested('PRO_REQUIRED')), /已过期|未开通/);
const timeout = queue(nested('NODE_HTTP_TIMEOUT'));
assert.equal(timeout.errorCode, 'NODE_HTTP_TIMEOUT'); assert.equal(timeout.stage, 'fetch');
assert.equal(queue({ code: 'EXTRACTION_FAILED', diagnostic: { failureCode: 'TOKEN=private' } }).errorCode, 'EXTRACTION_FAILED');
assert.equal(selectFailureDetail({ ...nested('PRO_REQUIRED'), code: 'CLOUD_FALLBACK_FAILED' }), 'CLOUD_FALLBACK_FAILED');
assert.equal(observedFailureStage({ ...nested('PRO_REQUIRED'), code: 'CLOUD_FALLBACK_FAILED' }, 'sync'), 'sync');
assert.match(failureMessage({ code: 'CLOUD_FALLBACK_FAILED' }), /无需因此重装/);
const retired = { code: 'CLOUD_FALLBACK_FAILED', diagnostic: { cloudFallback: { status: 'failed', code: 'CLOUD_FALLBACK_DISPATCH_RETIRED' } } };
assert.equal(selectFailureDetail(retired), 'CLOUD_FALLBACK_DISPATCH_RETIRED');
assert.match(failureMessage(retired), /旧版本/);
const expired = { code: 'CLOUD_FALLBACK_FAILED', diagnostic: { cloudFallback: { status: 'failed', code: 'CLOUD_FALLBACK_EXPIRED' } } };
assert.equal(selectFailureDetail(expired), 'CLOUD_FALLBACK_EXPIRED');
assert.match(failureMessage(expired), /24 小时/);

assert.equal(selectFailureDetail({ code: 'PLUGIN_VERSION_MISMATCH', diagnostic: { failureCode: 'PRO_REQUIRED' } }), 'PLUGIN_VERSION_MISMATCH');
assert.equal(queue({ code: 'PLUGIN_VERSION_MISMATCH' }).errorCode, 'PLUGIN_VERSION_MISMATCH');
assert.equal(selectFailureDetail({ code: 'ENOENT', syscall: 'open' }), 'ENOENT', 'file error remains specific without implying ASR missing');
assert.equal(selectFailureDetail({ message: 'PRO_REQUIRED token=secret', diagnostic: { previous: { code: 'PRO_REQUIRED' } } }), '');
assert.equal(queue({ code: 'PRO_REQUIRED' }).errorType, 'SYNC_FAILED', 'specific code is not a new lifecycle category');
const report = { kind: 'sync_failure', text: JSON.stringify({ schemaVersion: 1, kind: 'sync_failure', failure: {
  code: 'EXTRACTION_FAILED', mediaResolutionDiagnostic: nested('PRO_REQUIRED').diagnostic } }) };
assert.equal(reportedFailureDetail({ technicalReport: report }), 'PRO_REQUIRED');
assert.equal(reportedFailureDetail({ technicalReport: { ...report, truncated: true } }), '');
assert.equal(reportedFailureDetail({ technicalReport: { ...report, text: '{broken' } }), '');
assert.equal(reportedFailureDetail({ outcome: 'succeeded', technicalReport: report }), '');
assert.equal(reportedFailureDetail({ technicalReport: { ...report, text: ' '.repeat(128*1024+1) } }), '');
assert.equal(reportedFailureDetail({ technicalReport: { ...report, text: JSON.stringify({ schemaVersion: 1, kind: 'sync_failure', previous: { failure: { code: 'PRO_REQUIRED' } } }) } }), '');

const channels = { code: 'CLOUD_FALLBACK_FAILED', diagnostic: { cloudFallback: { status: 'failed', code: 'CHANNELS_RESOLVE_NO_MEDIA', stage:'acquiring' } } };
assert.equal(selectFailureDetail(channels), 'CHANNELS_RESOLVE_NO_MEDIA');
assert.match(failureMessage(channels), /尚未开始转写/);
assert.equal(require('../obsidian-plugin/wechat-inbox-sync/src/fallback-decision').sanitizeFallbackDecision(channels.diagnostic.cloudFallback).code,'CHANNELS_RESOLVE_NO_MEDIA');
assert.equal(queue(channels).errorCode,'CHANNELS_RESOLVE_NO_MEDIA');
console.log('failure reason: nested code, built bundle hook, reporter, privacy, cloud/local separation and legacy report passed');

// Observed transport and legacy static messages stay specific without inferring a root cause.
assert.equal(selectFailureDetail({code:'ECONNRESET'}),'ECONNRESET');
assert.equal(selectFailureDetail({code:'TRANSCRIPTION_FAILED',message:'媒体下载大小超限'}),'MEDIA_TOO_LARGE');
assert.equal(selectFailureDetail({name:'AggregateError',errors:[{code:'ETIMEDOUT'}]}),'AGGREGATE_ERROR');
assert.equal(selectFailureDetail({message:'内容中提到媒体下载大小超限'}),'');
const technicalBuilder=require('../obsidian-plugin/wechat-inbox-sync/src/failure-technical-report');
const parent=new AggregateError([Object.assign(new Error('private child body'),{code:'ECONNRESET',url:'https://secret.invalid'})], 'multiple');
parent.cause=parent;
const nestedReport=technicalBuilder.buildFailureTechnicalReport({error:parent,stage:'transcribe',recordId:'test-record',attemptId:'test-attempt'});
const child=JSON.parse(nestedReport.text).failure.causes;
assert.deepEqual(child,[{code:'ECONNRESET'}]);
assert.ok(!nestedReport.text.includes('private child body'));
assert.ok(!nestedReport.text.includes('secret.invalid'));

// PDF extraction -> lifecycle -> event -> technical report preserves only fixed causes.
const pdfLife=require('../obsidian-plugin/wechat-inbox-sync/src/sync-lifecycle-utils');
for(const pdfCode of ["PDF_PASSWORD_REQUIRED","PDF_INVALID","PDFJS_OPEN_FAILED","PDFJS_LOAD_FAILED","PDFJS_NOT_READY","PDF_SCAN_OCR_REQUIRED"]) {
  const pdfError=pdfLife.getSyncLifecycleOutcomeError({type:'file',fileName:'fixture.pdf',metadata:{fileName:'fixture.pdf',fileExt:'pdf',conversionStatus:'attachment_saved',pdfExtractionErrorCode:pdfCode,pdfExtractionDiagnostic:{pageCount:2,fastPathError:'PRIVATE-PDF-TEXT',arbitrary:'PRIVATE-PDF-TEXT'}}});
  assert.ok(pdfError,'PDF lifecycle error');
  assert.equal(pdfError.code,'EXTRACTION_FAILED');
  assert.equal(selectFailureDetail(pdfError),pdfCode);
  assert.equal(queue(pdfError).errorCode,pdfCode);
  const pdfReport=technicalBuilder.buildFailureTechnicalReport({error:pdfError,stage:'parse',recordId:'pdf-record',attemptId:'pdf-attempt'});
  assert.deepEqual(JSON.parse(pdfReport.text).failure.diagnostic,{kind:'pdf-extraction',errorCode:pdfCode});
  assert.equal(reportedFailureDetail({outcome:'failed',errorCode:'EXTRACTION_FAILED',technicalReport:pdfReport}),pdfCode);
  assert.ok(!pdfReport.text.includes('PRIVATE-PDF-TEXT'));
}
const unsafePdf=technicalBuilder.buildFailureTechnicalReport({error:{code:'EXTRACTION_FAILED',diagnostic:{kind:'pdf-extraction',errorCode:'PRIVATE-PDF-TEXT',fastPathError:'PRIVATE-PDF-TEXT'}},recordId:'pdf-record',attemptId:'pdf-attempt'});
assert.equal(JSON.parse(unsafePdf.text).failure.diagnostic,undefined);
assert.ok(!unsafePdf.text.includes('PRIVATE-PDF-TEXT'));
console.log('PDF cause pipeline and privacy PASS');
