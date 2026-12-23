'use strict';
const assert=require('node:assert/strict'), Module=require('node:module'), fs=require('fs'), os=require('os'), path=require('path');
const {downloadXVideo,validMediaUrl}=require('../obsidian-plugin/wechat-inbox-sync/src/x-video-download');
const old=Module._load;
Module._load=function(n,...a){if(n==='obsidian')return {Plugin:class{},PluginSettingTab:class{},Modal:class{},Notice:class{},Setting:class{}};return old.call(this,n,...a);};
const Plugin=require('../obsidian-plugin/wechat-inbox-sync/main'); Module._load=old;
const url='https://x.com/example/status/123456', media='https://video.twimg.com/test.mp4';
const record={_id:'fixture-record',type:'webpage',content:url,metadata:{}};
const payload={__typename:'Tweet',id_str:'123456',lang:'zh',text:'原帖文字',user:{name:'作者'},mediaDetails:[{type:'video',video_info:{variants:[{content_type:'video/mp4',bitrate:100,url:media}]}}]};
function fixture(){const p=new Plugin();p.settings=Plugin.__test.mergeSettings({cloudFallbackEnabled:true,clientId:'fixture'});p.requestXArticleJson=async()=>payload;p.evaluateCloudFallbackUserGate=async()=>({allowed:true});p.saveMarkdownRemoteImageAssets=async x=>x;p.requestJson=async()=>({});return p;}
async function main(){
 assert.equal(validMediaUrl('https://video.twimg.com.evil.test/file.mp4'),false);
 let calls=0;
 const bytes=await downloadXVideo(async (u,o)=>{calls++;assert.equal(o.credentials,'omit');assert.equal(o.redirect,'manual');assert.equal(o.headers.Cookie,undefined);return new Response('video',{status:200});},media);
 assert.equal(bytes.toString(),'video');assert.equal(calls,1);
 await assert.rejects(downloadXVideo(async()=>new Response(null,{status:302,headers:{location:'https://evil.test/file.mp4'}}),media),{code:'X_MEDIA_REDIRECT_REJECTED'});
 await assert.rejects(downloadXVideo(async()=>new Response('123456'),media,{maxBytes:2}),{code:'MEDIA_TOO_LARGE'});
 const abort=new AbortController();abort.abort();await assert.rejects(downloadXVideo(()=>{throw Error('must not fetch');},media,{signal:abort.signal}),{name:'AbortError'});
 const p=fixture();let submitted=0;
 p.buildTranscriptRecordFromMedia=async r=>({...r,metadata:{transcriptionStatus:'failed',transcriptionError:'read ECONNRESET'}});
 p.submitCloudFallbackJob=async b=>{submitted++;assert.equal(b.sourceType,'x_url');assert.equal(b.sourceUrl,url);assert.equal(b.recordId,record._id);return {jobId:'fixture-job',sourceType:'x_url',status:'queued'};};
 await assert.rejects(p.hydrateXArticle(record,'','','',{token:'fixture'}),{code:'CLOUD_FALLBACK_QUEUED'});assert.equal(submitted,1);
 p.submitCloudFallbackJob=async()=>({jobId:'fixture-job',sourceType:'x_url',status:'succeeded',transcription:'完整转写',content:{markdown:'原帖文字\n\n完整转写',imageUrls:[]}});
 const result=await p.hydrateXArticle(record,'','','',{token:'fixture'});assert.equal(result.metadata.transcriptionStatus,'success');assert.equal(result.metadata.cloudFallbackResultKind,'transcription');
 assert.equal(result.metadata.xDeliveryTranslationChecked,true);assert.equal(result.metadata.xTranslationIncomplete,false);assert.match(result.metadata.markdown,/完整转写/);
 p.requestXArticleJson=async()=>{throw Error('must not re-extract delivered X post');};assert.equal(await p.hydrateXArticle(result,'','','',{token:'fixture'}),result);
 const multi=fixture();multi.requestXArticleJson=async()=>({...payload,mediaDetails:[...payload.mediaDetails,{type:'video',video_info:{variants:[{content_type:'video/mp4',bitrate:100,url:media.replace('test','second')}]}}]});
 let transcribed=0;multi.buildTranscriptRecordFromMedia=async r=>({...r,metadata:++transcribed===1?{transcriptionStatus:'success',transcription:'第一段'}:{transcriptionStatus:'failed',transcriptionError:'offline'}});
 multi.submitCloudFallbackJob=p.submitCloudFallbackJob;const fixed=await multi.hydrateXArticle(record,'','','',{token:'fixture'});assert.equal(fixed.metadata.transcription,'完整转写');
 const failedPost=fixture();let handed=0;failedPost.requestXArticleJson=async()=>{throw Error('network');};failedPost.submitCloudFallbackJob=async()=>{handed++;return {jobId:'fixture',sourceType:'x_url',status:'queued'};};await assert.rejects(failedPost.hydrateXArticle(record,'','','',{token:'fixture'}),{code:'CLOUD_FALLBACK_QUEUED'});assert.equal(handed,1);
 for(const mixed of [false,true]) {
  const local=fixture();let n=0,queue=0;
  local.requestXArticleJson=async()=>({...payload,mediaDetails:mixed?[...payload.mediaDetails,{type:'video',video_info:{variants:[{content_type:'video/mp4',url:media.replace('test','mixed')}]}}]:payload.mediaDetails});
  local.buildTranscriptRecordFromMedia=async r=>({...r,metadata:mixed&&++n===2?{transcriptionStatus:'success',transcription:'有声视频文字'}:{transcriptionStatus:'no_speech',conversionStatus:'no_speech',noSpeechEvidence:'non-speech-markers'}});
  local.submitCloudFallbackJob=async()=>{queue++;throw Error('silent video must not queue');};
  const done=await local.hydrateXArticle(record,'','','',{token:'fixture'});
  assert.equal(queue,0);assert.equal(done.metadata.transcriptionStatus,mixed?'success':'no_speech');assert.match(done.metadata.markdown,/未检测到可转写语音/);assert.match(done.metadata.markdown,/原帖文字/);
  assert.equal(Plugin.__test.getSyncLifecycleOutcomeError(done),null);
  if(mixed)assert.equal(done.metadata.transcription,'有声视频文字');else assert.equal(done.metadata.transcription,'');
 }
 const x=require('../obsidian-plugin/wechat-inbox-sync/src/x-article');
 for(const videoCount of [5,8]) {
  const videos=Array.from({length:videoCount},(_,i)=>media.replace('test','merge'+i));
  const details=urls=>urls.map(u=>({type:'video',video_info:{variants:[{content_type:'video/mp4',url:u}]}}));
  const merged=await x.fetchPost(url,async u=>u.includes('syndication')?{...payload,text:'',mediaDetails:details(videos.slice(0,4)),quoted_tweet:{...payload,id_str:'654321',text:'',mediaDetails:details(videos.slice(4))}}:{code:200,status:{id:'123456',text:'补全正文',author:{name:'作者'},media:{videos:videos.slice(0,4).map(url=>({url}))}}});
  assert.equal(merged.videos.length,videoCount);assert.equal(merged.expectedVideoCount,videoCount);
 }
 const node=fixture(),files=[];node.downloadMediaToTempFile=async()=>{const f=path.join(os.tmpdir(),'x-fallback-fixture-'+Math.random());fs.writeFileSync(f,'fixture');files.push(f);return f;};node.runOperatorLocalTranscription=async()=>({transcription:'节点转写'});
 const output=await node.acquireOperatorXVideoContent(url);assert.match(output.content.markdown,/原帖文字/);assert.match(output.content.markdown,/节点转写/);assert.ok(files.every(f=>!fs.existsSync(f)));
 node.runOperatorLocalTranscription=async()=>{throw Error('ASR failed');};await assert.rejects(node.acquireOperatorXVideoContent(url));assert.ok(files.every(f=>!fs.existsSync(f)));
 const ns=fixture();ns.submitCloudFallbackJob=async()=>({jobId:'no-speech',sourceType:'x_url',status:'no_speech',transcription:'',content:{markdown:'原帖正文和图片\n\n视频已处理，未检测到可转写语音。',imageUrls:[]}});
 await assert.rejects(ns.maybeSubmitXVideoCloudFallback(record,{url,binding:{token:'fixture'}}),{code:'CLOUD_FALLBACK_QUEUED'});
 node.requestXArticleJson=async()=>({...payload,mediaDetails:[...payload.mediaDetails,{type:'video',video_info:{variants:[]}}]});await assert.rejects(node.acquireOperatorXVideoContent(url),{code:'X_MEDIA_RESOLUTION_EMPTY'});
 node.requestXArticleJson=async()=>({...payload,quoted_tweet:{...payload,id_str:'654321',mediaDetails:[{type:'video',video_info:{variants:[{content_type:'video/mp4',url:media.replace('test','quote')}]}}]}});let count=0;node.runOperatorLocalTranscription=async()=>{count++;return {transcription:'引用视频文字'};};await node.acquireOperatorXVideoContent(url);assert.equal(count,2);
 node.requestXArticleJson=async()=>payload;node.runOperatorLocalTranscription=async()=>{throw Object.assign(Error('no speech'),{code:'TRANSCRIPTION_NO_SPEECH',noSpeechEvidence:'non-speech-markers'});};const allSilent=await node.acquireOperatorXVideoContent(url);assert.equal(allSilent.noSpeechEvidence,'all-x-videos-verified');assert.equal(allSilent.status,'no_speech');assert.equal(allSilent.transcription,'');assert.equal(allSilent.content.videoCount,1);assert.equal(allSilent.content.noSpeechVideoCount,1);
 // Exercise the real local media route even when old provider preferences survive an upgrade.
 for(const provider of ['off','local','doubao','aliyun','tencent']) {
  const p=fixture();p.settings.aiProvider=provider;let local=0,remote=0;
  p.resumePendingCloudFallbackSubmission=async()=>null;p.clearPendingDoubaoTask=async()=>{};
  p.runLocalTranscription=async()=>{local++;return {transcription:'本地转写结果'};};
  for(const method of ['runDoubaoTranscription','runAliyunTranscription','runTencentTranscription'])p[method]=async()=>{remote++;throw Error('legacy provider should not run for X');};
  p.submitCloudFallbackJob=async()=>{throw Error('local success should not queue');};
  const result=await p.hydrateXArticle(record,'','','',{token:'fixture'});
  assert.equal(local,1,provider);assert.equal(remote,0,provider);assert.equal(result.metadata.transcriptionStatus,'success');
 }
 const {buildFailureTechnicalReport}=require('../obsidian-plugin/wechat-inbox-sync/src/failure-technical-report');
 for(const submissionCode of ['INVALID_SOURCE','SOURCE_ATTEMPT_CONFLICT']) {
  const p=fixture();p.resumePendingCloudFallbackSubmission=async()=>null;
  p.runLocalTranscription=async(_url,options)=>{
   options.onMediaDownloadDiagnostic({transport:'node-http-file',ok:false,code:'ECONNRESET',durationMs:12});
   throw Object.assign(Error('X media download interrupted'),{code:'ECONNRESET',channelsStage:'download'});
  };
  p.submitCloudFallbackJob=async()=>{throw Object.assign(Error('cloud rejected'),{code:submissionCode,status:400});};
  let failure;try{await p.hydrateXArticle(record,'','','',{token:'fixture'});}catch(e){failure=e;}
  assert.equal(failure.code,'ECONNRESET');
  assert.equal(failure.diagnostic.cloudFallback.code,submissionCode==='SOURCE_ATTEMPT_CONFLICT'?submissionCode:'CLOUD_FALLBACK_SUBMIT_FAILED');
  const report=JSON.parse(buildFailureTechnicalReport({error:failure,recordId:record._id,attemptId:'fixture-attempt',stage:'sync'}).text);
  const trace=report.failure.mediaResolutionDiagnostic;
  assert.equal(trace.source,'x-video');assert.equal(trace.failure.code,'ECONNRESET');assert.equal(trace.failure.stage,'media-download');
  assert.equal(trace.stages[0].error.code,'ECONNRESET');assert.equal(trace.stages[0].ok,false);
  assert.equal(trace.stages.at(-1).stage,'fallback-submission');assert.equal(trace.stages.at(-1).error.code,submissionCode);assert.equal(trace.stages.at(-1).error.status,400);
  assert.ok(!JSON.stringify(report).includes(media));assert.ok(!JSON.stringify(report).includes('fixture-secret'));
 }
 {
  const p=fixture(),original=Object.assign(Error('local failure'),{code:'ECONNRESET',mediaResolutionDiagnostic:{source:'x-video',mediaCandidateCount:1,failure:{code:'ECONNRESET',stage:'media-download'},stages:[]}});
  p.evaluateCloudFallbackUserGate=async()=>({allowed:false,code:'LOCAL_TRANSCRIPTION_MEMBERSHIP_REQUIRED',message:'membership required'});
  await assert.rejects(p.maybeSubmitXVideoCloudFallback(record,{url,binding:{token:'fixture'},localError:original}),e=>e.code==='LOCAL_TRANSCRIPTION_MEMBERSHIP_REQUIRED'&&e.mediaResolutionDiagnostic.failure.code==='ECONNRESET');
 }
 for(const code of ['CLOUD_FALLBACK_SUBMISSION_UNCERTAIN','ABORT_ERR']) {
  const p=fixture(),original=Object.assign(Error('local failure'),{code:'X_MEDIA_TIMEOUT',mediaResolutionDiagnostic:{source:'x-video',mediaCandidateCount:1,failure:{code:'X_MEDIA_TIMEOUT',stage:'media-download'}}});
  p.submitCloudFallbackJob=async()=>{throw Object.assign(Error('submit interrupted'),{code,...(code==='ABORT_ERR'?{name:'AbortError'}:{})});};
  await assert.rejects(p.maybeSubmitXVideoCloudFallback(record,{url,binding:{token:'fixture'},localError:original}),e=>code==='ABORT_ERR'?e.name==='AbortError':e.code===code);
 }
 console.log('X bounded transport, whole-post handoff, pending propagation, complete result reuse and temp cleanup PASS');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
