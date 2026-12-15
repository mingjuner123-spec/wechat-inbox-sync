'use strict';
const assert=require('assert/strict'),fs=require('fs'),path=require('path'),vm=require('vm'),{EventEmitter}=require('events');
const base=path.join(__dirname,'../obsidian-plugin/wechat-inbox-sync/src');
const source=fs.readFileSync(path.join(base,'main.js'),'utf8');
const begin=source.indexOf('function downloadTextViaNode('),end=source.indexOf('\nasync function downloadTextWithFallback(',begin);
assert(begin>0&&end>begin);
const {diagnoseWechatArticleHtml}=require(path.join(base,'wechat-article-utils'));
function client(pages){let calls=0;return {get calls(){return calls;},request(url,options,callback){const request=new EventEmitter();let closed=false;request.setTimeout=()=>{};request.destroy=error=>{if(!closed){closed=true;request.emit('error',error);request.emit('close');}};request.end=()=>queueMicrotask(()=>{const page=pages[calls++];if(!page)return request.destroy(new Error('unexpected request'));assert.equal(options.method,'GET');const response=new EventEmitter();response.statusCode=page.status||200;response.headers=page.location?{location:page.location}:{};callback(response);for(const chunk of [Buffer.from(page.body||'')]){if(!closed)response.emit('data',chunk);}if(!closed){response.emit('end');closed=true;request.emit('close');}});return request;}};}
function load(pages){const transport=client(pages),context={URL,Buffer,https:transport,http:transport,setTimeout,clearTimeout};vm.createContext(context);vm.runInContext(source.slice(source.indexOf('function createAbortError('),source.indexOf('function waitForPromiseWithAbort('))+source.slice(begin,end)+'\nthis.download=downloadTextViaNode;',context);return {run:context.download,transport};}
const url='https://mp.weixin.qq.com/s/fixture';
const article='<html><div id="js_content">'+('text '.repeat(600000))+'</div></html>';
const runTest=async(name,fn)=>{await fn();console.log('PASS '+name);};
(async()=>{
 await runTest('cancelled article request opens no transport',async()=>{const {run,transport}=load([]);await assert.rejects(run(url,{},0,true,AbortSignal.abort()),{name:'AbortError'});assert.equal(transport.calls,0);});
 await runTest('3 MB valid article remains extractable',async()=>{const {run}=load([{body:article}]);const html=await run(url,{},0,true);assert.equal(html,article);assert.equal(diagnoseWechatArticleHtml(html).pageKind,'article');});
 await runTest('manifest caller keeps 2 MiB even on WeChat',async()=>{const {run}=load([{body:article}]);await assert.rejects(run(url),{code:'RESPONSE_TOO_LARGE'});});
 await runTest('article larger than 8 MiB rejects',async()=>{const {run}=load([{body:'a'.repeat(8*1024*1024+1)}]);await assert.rejects(run(url,{},0,true),{code:'RESPONSE_TOO_LARGE'});});
 await runTest('same-host redirect inherits article budget',async()=>{const {run,transport}=load([{status:302,location:'/s/next'},{body:article}]);assert.equal(await run(url,{},0,true),article);assert.equal(transport.calls,2);});
 await runTest('redirected article over 8 MiB still rejects',async()=>{const {run}=load([{status:302,location:'/s/next'},{body:'a'.repeat(8*1024*1024+1)}]);await assert.rejects(run(url,{},0,true),{code:'RESPONSE_TOO_LARGE'});});
 await runTest('other hosts including redirects keep 2 MiB',async()=>{for(const pages of [[{body:article}],[{status:302,location:'https://example.com/page'},{body:article}]]){const {run}=load(pages);await assert.rejects(run(pages.length===1?'https://example.com/page':url,{},0,true),{code:'RESPONSE_TOO_LARGE'});}});
 await runTest('HTTPS and redirect count remain bounded',async()=>{for(const [target,count] of [['http://mp.weixin.qq.com/s/x',0],[url,6]]){const {run,transport}=load([]);await assert.rejects(run(target,{},count,true),/invalid manifest redirect/);assert.equal(transport.calls,0);}});
 await runTest('HTTP error never resolves as body',async()=>{const {run}=load([{status:403,body:'denied'}]);await assert.rejects(run(url,{},0,true),/HTTP 403/);});
 await runTest('captcha and empty shell never become articles',async()=>{for(const body of ['<html>环境异常，完成验证后即可继续访问</html>','<html><div id="js_article">shell</div></html>']){const {run}=load([{body}]);assert.notEqual(diagnoseWechatArticleHtml(await run(url,{},0,true)).pageKind,'article');}});
 assert.match(source,/async downloadWebpageHtmlViaNode\(url, headers = \{\}, signal = null\) \{\s*return downloadTextViaNode\(url, headers, 0, true, signal\)/);
 console.log('PASS production webpage caller opts in; manifest callers default closed');
})().catch(error=>{console.error(error);process.exitCode=1;});
