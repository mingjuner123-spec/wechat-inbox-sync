'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {downloadXVideoToFile,nodeFetch}=require('../obsidian-plugin/wechat-inbox-sync/src/x-video-download');
const x=require('../obsidian-plugin/wechat-inbox-sync/src/x-article');
const url='https://video.twimg.com/ext_tw_video/123/pu/vid/320x180/a.mp4';
const MiB=1024*1024;
function disk(free=1024*MiB){let opened=false,removed=false,written=0,largest=0,closed=false;return {
 get state(){return{opened,removed,written,largest,closed,free};},set free(v){free=v;},
 promises:{statfs:async()=>({bavail:free,bsize:1}),open:async()=>{if(opened)throw Object.assign(Error(),{code:'EEXIST'});opened=true;return{writeFile:async data=>{free-=data.length;written+=data.length;largest=Math.max(largest,data.length);},close:async()=>{closed=true;}};},unlink:async()=>{removed=true;free+=written;}},
};}
function stream(parts,headers={},options={}){let i=0;return{status:200,headers:new Headers(headers),body:{getReader:()=>({read:async()=>{if(options.beforeRead)options.beforeRead(i);return i<parts.length?{done:false,value:parts[i++]}:{done:true};},cancel:async()=>{}})}};}
async function main(){
 const {Readable}=require('node:stream'),{EventEmitter}=require('node:events');
 const oldHeaders=global.Headers,oldToWeb=Readable.toWeb;
 try {
  global.Headers=undefined;Readable.toWeb=undefined;
  const response=await nodeFetch(url,{transport:{get(_url,_opts,callback){const request=new EventEmitter();process.nextTick(()=>{const incoming=Readable.from([Buffer.from('ok')]);incoming.statusCode=200;incoming.headers={'content-length':'2'};callback(incoming);});return request;}}});
  assert.equal(response.headers.get('Content-Length'),'2');const reader=response.body.getReader();assert.equal((await reader.read()).value.toString(),'ok');await reader.cancel();
 }finally{global.Headers=oldHeaders;Readable.toWeb=oldToWeb;}
 await assert.rejects(downloadXVideoToFile(()=>{throw Error('must not download');},url,'/tmp/a',{fileSystem:{promises:{}}}),{code:'X_MEDIA_DISK_CHECK_UNAVAILABLE'});
 let d=disk(),chunk=Buffer.alloc(MiB,3);const parts=Array(110).fill(chunk);
 const out=await downloadXVideoToFile(async()=>stream(parts,{'content-length':String(110*MiB)}),url,'/tmp/test.mp4',{fileSystem:d});
 assert.equal(out.bytes,110*MiB);assert.equal(d.state.largest,MiB);assert.equal(d.state.removed,false);assert.equal(d.state.closed,true);
 d=disk(513*MiB);await assert.rejects(downloadXVideoToFile(async()=>stream(Array(4).fill(chunk)),url,'/tmp/a',{fileSystem:d}),{code:'X_MEDIA_DISK_SPACE_LOW'});assert.equal(d.state.written,MiB);assert.equal(d.state.removed,true);
 d=disk();await assert.rejects(downloadXVideoToFile(async()=>stream([chunk,chunk],{}, {beforeRead:i=>{if(i===1)d.free=512*MiB;}}),url,'/tmp/a',{fileSystem:d}),{code:'X_MEDIA_DISK_SPACE_LOW'});assert.equal(d.state.written,MiB);
 d=disk();await assert.rejects(downloadXVideoToFile(async()=>stream([Buffer.alloc(2)],{'content-length':'3'}),url,'/tmp/a',{fileSystem:d}),{code:'X_MEDIA_INCOMPLETE'});assert.equal(d.state.removed,true);
 d=disk();await d.promises.open();await assert.rejects(downloadXVideoToFile(async()=>stream([chunk]),url,'/tmp/existing',{fileSystem:d}),{code:'EEXIST'});assert.equal(d.state.removed,false);
 d=disk();let visited=0;await assert.rejects(downloadXVideoToFile(async()=>{visited++;return new Response(null,{status:302,headers:{location:'https://evil.test/a.mp4'}});},url,'/tmp/a',{fileSystem:d}),{code:'X_MEDIA_REDIRECT_REJECTED'});assert.equal(visited,1);assert.equal(d.state.opened,false);
 for(const status of [403,404,500])await assert.rejects(downloadXVideoToFile(async()=>new Response(null,{status}),url,'/tmp/a',{fileSystem:disk()}),{code:'X_MEDIA_HTTP_'+status});
 const controller=new AbortController();d=disk();await assert.rejects(downloadXVideoToFile(async()=>stream([chunk,chunk],{}, {beforeRead:i=>{if(i===1)controller.abort();}}),url,'/tmp/a',{fileSystem:d,signal:controller.signal}),{name:'AbortError'});assert.equal(d.state.removed,true);
 d=disk();await assert.rejects(downloadXVideoToFile(async(_u,o)=>new Promise((_,reject)=>o.signal.addEventListener('abort',()=>reject(Object.assign(Error(),{name:'AbortError'})))),url,'/tmp/a',{fileSystem:d,idleTimeoutMs:5}),{code:'X_MEDIA_TIMEOUT'});
 await assert.rejects(downloadXVideoToFile(()=>{throw Error('must not fetch');},'https://video.twimg.com.evil.test/a.mp4','/tmp/a',{fileSystem:disk()}),{code:'X_MEDIA_URL_INVALID'});
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'x-stream-unit-'));
 try {const f=path.join(directory,'video.mp4');await downloadXVideoToFile(async()=>stream([Buffer.from('a'),Buffer.from('b')]),url,f);assert.equal(fs.readFileSync(f,'utf8'),'ab');fs.unlinkSync(f);}finally{fs.rmdirSync(directory);}
 const variants=[{url:url.replace('320x180','1280x720'),bitrate:4000000},{url,bitrate:632000},{url:url.replace('320x180','640x360'),bitrate:950000}];
 const tweet={__typename:'Tweet',id_str:'123456',text:'fixture',user:{name:'fixture'},mediaDetails:[{type:'video',video_info:{variants}}]};
 const post=x.normalizeTweet(tweet,'123456');assert.equal(post.videos.length,1);assert.equal(post.videos[0],url);assert.equal(post.expectedVideoCount,1);
 const fx=x.normalizeFxTweet({code:200,status:{id:'123456',text:'fixture',author:{name:'fixture'},media:{videos:[{url:variants[0].url,video_info:{variants}}]}}},'123456');assert.equal(fx.videos.length,1);assert.equal(fx.videos[0],url);assert.equal(fx.expectedVideoCount,1);
 const second=url.replace('/123/','/456/');const multi=x.normalizeTweet({...tweet,mediaDetails:[...tweet.mediaDetails,{type:'video',video_info:{variants:[{url:second,bitrate:632000}]}}]},'123456');assert.equal(multi.expectedVideoCount,2);assert.equal(multi.videos.length,2);
 const quoted=x.normalizeTweet({...tweet,quoted_tweet:{...tweet,id_str:'234567',mediaDetails:[{type:'video',video_info:{variants:[variants[0]]}}]}},'123456');
 assert.equal(quoted.expectedVideoCount,1);assert.equal(quoted.videos.length,1);
 const fxLarge={code:200,status:{id:'123456',text:'Complete long post body.',author:{name:'fixture'},media:{videos:[{url:variants[0].url}]}}};
 const fallback=await x.fetchPost('https://x.com/example/status/123456',async target=>target.includes('syndication')?{...tweet,truncated:true}:fxLarge);
 assert.equal(fallback.text,'Complete long post body.');assert.deepEqual(fallback.videos,[url]);assert.equal(fallback.expectedVideoCount,1);
 const mismatch=await x.fetchPost('https://x.com/example/status/123456',async target=>target.includes('syndication')?{...tweet,id_str:'999999',truncated:true}:fxLarge);
 assert.deepEqual(mismatch.videos,[variants[0].url],'different post media cannot replace selected source');
 const otherVideo=await x.fetchPost('https://x.com/example/status/123456',async target=>target.includes('syndication')?{...tweet,truncated:true}:({...fxLarge,status:{...fxLarge.status,media:{videos:[{url:second}]}}}));
 assert.deepEqual(otherVideo.videos,[second],'different video identity cannot replace selected source');
 console.log('X >100MiB streaming, disk reserve, cancellation, incomplete response, redirect, exclusive file and rendition identity PASS');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
