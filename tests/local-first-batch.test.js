'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const x = require('../obsidian-plugin/wechat-inbox-sync/src/x-article');
const { buildSyncResultNotice } = require('../obsidian-plugin/wechat-inbox-sync/src/progress-notice-utils');
const { failureMessage } = require('../obsidian-plugin/wechat-inbox-sync/src/failure-reason-utils');
const load = Module._load;
let Plugin;
try {
  Module._load = function (name, parent, ...rest) {
    if (name === 'obsidian') return { Plugin: class {}, PluginSettingTab: class {}, Modal: class {}, Notice: class {} };
    if (/\.(ps1|py|sh)$/.test(name)) return fs.readFileSync(Module._resolveFilename(name, parent), 'utf8');
    return load.call(this, name, parent, ...rest);
  };
  Plugin = require('../obsidian-plugin/wechat-inbox-sync/src/main');
} finally { Module._load = load; }
const article = { url: 'https://x.com/u/status/231', text: Array.from({length: 75}, (_, i) => 'What happened in case ' + i + '?').join('\n') };
const ok = items => ({ translations: items.map(item => ({id: item.id, text:'译句' + item.id})) });
test('third batch restarts once, completed sentences never repeated', async () => {
  const log = [];
  const result = await x.processCloudTranslation(article, async ({items}) => {
    log.push(items[0].id);
    if (log.length === 3) throw Object.assign(Error('transient'), {code:'X_TRANSLATION_TIMEOUT'});
    return ok(items);
  });
  assert.deepEqual(log, [0,20,40,40,60]); assert.equal(result.pairs.length, 75);
  assert.deepEqual(result.warnings, []);
});
test('persistent third batch mismatch keeps both sides, original and clear note', async () => {
  const result = await x.processCloudTranslation(article, async ({items}) =>
    items[0].id === 40 ? {translations:ok(items).translations.reverse()} : ok(items));
  assert.equal(result.pairs.length, 55);
  const md = x.renderPost(article, result);
  assert.match(md, /译句39/); assert.match(md, /译句60/); assert.doesNotMatch(md,/译句40/);
  assert.match(md, /翻译暂未完成/); assert.equal((md.match(/What happened/g)||[]).length,75);
});
test('auth or throttling is never retried; no credentials in notices', async () => {
  for (const status of [401,403,429]) {
    let count=0;
    const result=await x.processCloudTranslation(article,async ({items})=>{
      if (++count === 3) throw Object.assign(Error('private-value'),{status}); return ok(items);
    });
    assert.equal(count,3); assert.equal(result.pairs.length,40);
    assert.doesNotMatch(JSON.stringify(result),/private-value/);
  }
});
test('cancellation before response is propagated, outage has circuit breaker', async () => {
  const ac = new AbortController();
  await assert.rejects(x.processCloudTranslation(article, async ({items}) => {
    ac.abort(); return ok(items);
  },ac.signal), {name:'AbortError'});
  let count=0;
  const result=await x.processCloudTranslation(article,async ()=>{count++;throw Object.assign(Error(),{status:503});});
  assert.equal(count,4);assert.equal(result.pairs.length,0);assert.equal(result.warnings.length,1);
});
test('timed fragments, fenced code and dictionary duplicates match render granularity',async ()=>{
  const post={...article,videoTranscript:'We left early.',videoTranscriptSegments:[
    {startMs:0,endMs:1000,text:'We left'}, {startMs:1000,endMs:2000,text:'early.'}]};
  const result=await x.processCloudTranslation(post,async({items})=>ok(items));
  assert.equal(result.pairs.length,2);assert.match(x.renderPost(post,result),/译句1/);
  const bodyBlocks=[{type:'code',text:'secret code'},{type:'text',text:'Hello.'},{type:'text',text:'Hello.'}];
  const a=await x.processCloudTranslation({...article,bodyBlocks},async({items})=>ok(items));
  assert.deepEqual(a.pairs.map(i=>i.original),['Hello.']);
});
test('oversize single sentence does not discard normal paragraphs',async ()=>{
  const r=await x.processCloudTranslation({...article,text:'Early.\n'+'x'.repeat(5001)+'\nLate.'},async({items})=>ok(items));
  assert.equal(r.pairs.length,2);assert.deepEqual(r.warnings,['X_AI_INPUT_TOO_LARGE']);
});
test('written with translation warning, cloud delivered and failed item are separate',()=>{
  const warning=Plugin.__test.getRecordConversionWarning({metadata:{conversionStatus:'success',xTranslationIncomplete:true,xImageWarnings:1}});
  const failure=failureMessage({code:'CLOUD_FALLBACK_FAILED',diagnostic:{cloudFallback:{status:'failed',code:'X_FXEMBED_IMAGE_INVALID'}}});
  const notice=buildSyncResultNotice([{}, {deliveredByFallback:true}],[],[warning],[{message:failure}]);
  for(const label of ['已同步 2','兜底已写入 1','逐句翻译未完成','部分图片未保存','1 条失败','配图地址'])assert.ok(notice.includes(label),notice);
});
test('only the matching waiting job may be reinserted, once, without dropping other waits',async()=>{
  const p=new Plugin();
  const waiting = id=>({reason:'cloud-fallback-processing',recordId:id,jobId:'job'+id});
  const skipped=['a','b','c','d'].map(waiting);
  const sources=new Map(skipped.map(i=>[i.recordId,{id:i.recordId,retryCount:0}]));
  const ready=(id,extra={})=>({id,metadata:{cloudFallbackJobId:'job'+id,cloudFallbackStatus:'failed',...extra}});
  p.pollCloudFallbackJobs=async()=>({records:[ready('a'),ready('a'),ready('b',{cloudFallbackRecordRetryCount:1}),ready('c',{cloudFallbackJobId:'other'}),ready('other')]});
  assert.deepEqual((await p.refreshBatchDeliveries({},skipped,sources)).map(row=>row.id),['a']);
  assert.deepEqual(skipped.map(i=>i.recordId),['b','c','d']);
  p.pollCloudFallbackJobs=async()=>{throw Error('offline');};
  await assert.rejects(p.refreshBatchDeliveries({},skipped,sources),/offline/);
  assert.equal(skipped.length,3);
});
test('invalid X profile link never creates an unrecoverable cloud job',async()=>{
  const p=new Plugin();
  p.settings=Plugin.__test.mergeSettings({cloudFallbackEnabled:true,clientId:'test'});
  p.submitCloudFallbackJob=p.requestXArticleJson=p.evaluateCloudFallbackUserGate=async()=>assert.fail('unexpected network call');
  const result=await p.hydrateXArticle({id:'r',content:'https://x.com/username'},'','','',{token:'test'});
  assert.equal(result.metadata.xArticleErrorCode,'X_POST_URL_REQUIRED');
  assert.equal(result.metadata.conversionStatus,'link_saved');
});
test('19-batch article: on actual hydrate path, lost response does not erase, queue or stall',async()=>{
  const p=new Plugin(), seen=[], original=Array.from({length:363},(_,i)=>'Sentence number '+i+' includes a short example.').join('\n');
  p.settings=Plugin.__test.mergeSettings({cloudFallbackEnabled:true,clientId:'test'});
  p.requestXArticleJson=async()=>({__typename:'Tweet',id_str:'231',text:original});
  p.saveMarkdownRemoteImageAssets=async md=>md;
  p.submitCloudFallbackJob=async()=>assert.fail('must not submit');
  let batches=0;
  p.activeRecordProgressWatch={recordId:'article-test',touch:()=>{batches++;}};
  p.requestJson=async (path,method,{items})=>{
    assert.equal(path,'/x/translate');seen.push(items[0].id);
    if(seen.length===3)throw Error('网络连接失败：timeout');
    return {data:ok(items)};
  };
  const result=await p.hydrateXArticle({id:'article-test',content:article.url},'','','',{token:'test'});
  assert.equal(batches,19);assert.equal(seen.length,20);assert.equal(seen[2],seen[3]);
  assert.equal(result.metadata.xTranslationIncomplete,false);
  assert.equal((result.metadata.markdown.match(/^> Sentence number/gm)||[]).length,363);
});
