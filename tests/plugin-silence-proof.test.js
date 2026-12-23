'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const child = require('node:child_process'), Module = require('node:module');
const home = fs.mkdtempSync(path.join(os.tmpdir(),'silent-offline-'));
const oldHome=os.homedir; os.homedir=()=>home;
const sub=path.resolve(__dirname,'../obsidian-plugin/wechat-inbox-sync');
const proof=require(path.join(sub,'src/silence-proof'));
const old=Module._load;
Module._load=function(name,...args) {
  if(name==='obsidian') return {Plugin:class{}, PluginSettingTab:class{},Setting:class{},Modal:class{},Notice:class{},
    requestUrl:async()=>{throw Error('offline')}};
  return old.call(this,name,...args);
};
const Plugin=require(path.join(sub,'main'));
Module._load=old;
const h=Plugin.__test;
const create=(name,audio,fragment=false)=>{
  const file=path.join(home,name+'.mp4');
  const args=['-loglevel','error','-nostdin','-f','lavfi','-i','color=c=blue:s=96x64:d=2:r=10'];
  if(audio)args.push('-f','lavfi','-i',audio,'-c:a','aac');
  child.execFileSync('ffmpeg',[...args,'-t','2','-c:v','libx264','-pix_fmt','yuv420p',
    '-movflags',fragment?'frag_keyframe+empty_moov':'+faststart',file],{windowsHide:true,timeout:15000});
  return file;
};
test.after(()=>{os.homedir=oldHome;fs.rmSync(home,{recursive:true,force:true});});
const quiet=create('quiet','anullsrc=channel_layout=stereo:sample_rate=48000');
const noTrack=create('notrack'), dash=create('dash','',true);
const music=create('music','aevalsrc=0.12*sin(2*PI*440*t)+0.13*sin(2*PI*554.37*t)+0.1*sin(2*PI*659.25*t):s=48000');
const truncated=path.join(home,'cut.mp4'),corrupt=path.join(home,'bad.mp4');
fs.writeFileSync(truncated,fs.readFileSync(quiet).subarray(0,-200));
const bad=fs.readFileSync(quiet);bad.fill(0,bad.indexOf('mdat')+4);fs.writeFileSync(corrupt,bad);
const scan=(f,options)=>proof.probe(f,'ffmpeg',options);
test('decoded complete silence, no audio from the standalone original only',async()=>{
  assert.equal(await scan(quiet),'verified-silent-audio');
  assert.equal(await scan(noTrack,{standalone:true}),'verified-no-audio-track');
  assert.equal(await scan(noTrack),'');
  assert.equal(await scan(dash,{standalone:true}),'');
});
test('nonzero audio requires affirmative music markers, never just an empty exit',async()=>{
  assert.equal(await scan(music),'');
  assert.equal(await scan(music,{markers:true}),'non-speech-markers');
});
test('short read, corrupted media, unreadable decoder, abort and mismatched original stay unknown',async()=>{
  for(const f of [truncated,corrupt])assert.equal(await scan(f,{standalone:true,markers:true}),'');
  assert.equal(await proof.probe(quiet,path.join(home,'absent')),'');
  assert.equal(await scan(quiet,{signal:AbortSignal.abort()}),'');
  const cancel=new AbortController(), work=scan(quiet,{signal:cancel.signal});cancel.abort();
  assert.equal(await work,'');
  assert.equal(await scan(quiet,{matchesOriginal:async()=>false}),'');
});
const binding={token:'FIXTURE',label:'fixture',enabled:true,status:'bound'};
const fileRecord={_id:'synthetic',type:'file',content:'sample.mp4',retryCount:0,metadata:{fileID:'cloud://offline/fixture.mp4',fileName:'sample.mp4',fileExt:'mp4',transcriptionMode:'local'}};
function fixture(f) {
  const p=new Plugin(), files=new Map(), requests=[];
  p.settings=h.mergeSettings({aiProvider:'local',cloudFallbackEnabled:true,inboxDir:'Inbox',noteSaveMode:'root',clientId:'fixture'});
  p.showSyncProgress=p.setTranscriptionStopAvailable=()=>{};
  p.recoverStaleLocalTranscriptionCommand=p.ensureLocalComponentReadyForUse=p.ensureFolder=p.ensureProFeatureAccess=async()=>{};
  p.getLocalAsrInstallStatus=()=>({ready:true,ffmpegPath:'ffmpeg'});
  p.getConfiguredLocalAsrInstallRoot=()=>home;p.getConfiguredLocalAsrPlatform=()=>'win32';
  p.getEffectiveLocalTranscriptionCommand=()=>'fixture {input} {output}';
  p.requestFileDownloadUrl=async()=>'https://fixture.invalid/sample.mp4';
  p.downloadArrayBuffer=async()=>Uint8Array.from(fs.readFileSync(f)).buffer;
  p.downloadMediaToTempFile=async()=>{const temp=path.join(home,'fixture-tmp.mp4');fs.copyFileSync(f,temp);return temp;};
  p.evaluateCloudFallbackUserGate=async()=>({allowed:true});
  p.submitCloudFallbackJob=async()=>{requests.push('submit');return {status:'queued',jobId:'fixture'};};
  p.nextRecordTitle=async()=>'sample';
  p.enrichRecordMetadataWithAi=async r=>r;p.appendAdvancedAi=async s=>s;
  p.app={vault:{create:async(k,v)=>{assert.ok(!files.has(k));files.set(k,v);},getMarkdownFiles:()=>[...files.keys()].filter(k=>k.endsWith('.md')).map(path=>({path})),cachedRead:async f=>files.get(f.path),adapter:{
    exists:async k=>files.has(k),read:async k=>files.get(k),write:async(k,v)=>files.set(k,v),remove:async k=>files.delete(k),
    writeBinary:async(k,v)=>{files.set(k,Buffer.from(v));},rename:async(k,n)=>{files.set(n,files.get(k));files.delete(k);}
  }}};
  return {p,files,requests};
}
async function local(raw,error,run) {
  const exec=child.exec;let calls=0;
  child.exec=(_command,_options,cb)=>{calls++;setImmediate(()=>cb(error,raw,error?.message||''));return {kill(){}}};
  try {await run();assert.equal(calls,1);} finally {child.exec=exec;}
}
for (const [name,f,raw,failure,expected] of [
  ['silent',quiet,'',null,'verified-silent-audio'],
  ['music',music,'[音乐]',null,'non-speech-markers'],
  ['original without audio',noTrack,'',Object.assign(Error('ffmpeg failed with exit code 1'),{code:1}),'verified-no-audio-track'],
]) test(name+' file goes through real attachment, local command wrapper and note once; no queue',async()=>{
  const {p,files,requests}=fixture(f);
  let prepared;
  p.writeFileAttachment=async(...args)=>prepared=await Plugin.prototype.writeFileAttachment.apply(p,args);
  await local(raw,failure,async()=>{
    const item=await p.writeRecord(fileRecord,new Date().toISOString(),binding,{});
    assert.equal(item.committed,true);
    assert.equal(prepared.metadata.noSpeechEvidence,expected);
    assert.equal(prepared.metadata.transcription,'');
    assert.equal(h.getSyncLifecycleOutcomeError(prepared),null);
    assert.deepEqual(files.get(prepared.metadata.filePath),fs.readFileSync(f));
    assert.ok(files.get(item.filePath).includes(prepared.metadata.filePath));
    assert.match(files.get(item.filePath),/未检测到可转写语音/);
    assert.doesNotMatch(files.get(item.filePath),/转写失败|转写处理中|口播\/音频文案|\[音乐\]/);
    assert.equal(files.size,2);
  });
  assert.deepEqual(requests,[]);
});
for(const [name,f,raw,err] of [
  ['unknown',music,'',null],['engine failure',quiet,'[音乐]',Object.assign(Error('native crash'),{code:1})],
  ['truncated',truncated,'[音乐]',null],['video-only rendition',noTrack,'',null]
]) test(name+' is not silence',async()=>{
  const {p}=fixture(f);
  await local(raw,err,()=>assert.rejects(p.runLocalTranscription('https://fixture.invalid/a.mp4',{source:'video',sourcePlatform:'B站'}),e=>e.code!=='TRANSCRIPTION_NO_SPEECH'));
});
test('meaningful text from same media always takes precedence',async()=>{
  const {p}=fixture(music);
  await local('这里有一段普通的合成语音测试内容。',null,async()=>{
    const result=await p.runLocalTranscription('https://fixture.invalid/a.mp4');
    assert.match(result.transcription||result,/普通的合成/);
  });
});
