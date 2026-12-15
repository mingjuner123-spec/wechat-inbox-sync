'use strict';

// Run the built plugin through delivery, using an in-memory vault and no
// platform, credential, customer record or live entitlement.
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const originalLoad = Module._load;
let pageHtml = '';
Module._load = function (id, parent, main) {
  if (id === 'obsidian') return {
    Plugin: class {}, PluginSettingTab: class {}, Setting: class {}, Modal: class {}, Notice: class {},
    normalizePath: s => s.replace(/\\/g, '/'),
    requestUrl: async () => ({ status: 200, text: pageHtml }),
  };
  if (id === 'electron') return { remote: { session: { fromPartition: () => ({
    cookies: { get: async () => [] }, fetch: async () => { throw Error('offline'); },
  }) } } };
  return originalLoad.call(this, id, parent, main);
};
const Plugin = require('../obsidian-plugin/wechat-inbox-sync/main');
const { mergeSettings } = Plugin.__test;
const now = '2026-12-15T10:00:00.000Z';
const noteId = '1234567890123456789';
const noteUrl = 'https://www.douyin.com/note/' + noteId;
const channelUrl = 'https://weixin.qq.com/sph/AbCdefGhiJ';
const picture = n => 'https://p3.douyinpic.com/obj/' + n + '.jpg';
const channel = n => 'https://finder.video.qq.com/251/20304/stodownload?encfilekey=' + n;
const fake = n => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('fixture-' + n)]);
const webpage = url => ({
  _id: 'post-test', type: 'webpage', createdAt: now, content: url,
  metadata: { url, title: '原始标题', webpageMediaType: 'audio_video', transcriptionStatus: 'pending' },
});
const upload = (name = '手机照片.PNG', id = 'file-test') => ({
  _id: id, type: 'file', content: name, createdAt: now,
  metadata: { fileName: name, fileExt: name.split('.').pop(), fileID: 'cloud://fixture/' + id },
});
const seq = n => Array.from({ length: n }, (_,i) => i + 1);
function notePage(images) {
  const item = { aweme_id: noteId, desc: '抖音发布正文', author: { nickname: '作者', avatar: picture(102) },
    video: { cover: {url_list:[picture(101)]} },
    images: images.map(url => ({ url_list: [url] })) };
  return '<script>window._ROUTER_DATA = ' + JSON.stringify({
    loaderData: { note: { videoInfoRes: { item_list: [item] } } },
  }) + ';</script>';
}

function harness(options = {}) {
  const p = new Plugin();
  const files = new Map(), requests = [], batches = [], tempFiles = [], ai = [], calls = [];
  p.settings = mergeSettings({
    inboxDir:'Inbox', noteSaveMode:'root', aiProvider:'off', notePropertyFields:[],
    xiaohongshuImageOcrEnabled:true, xiaohongshuImageOcrConsentVersion:1, ...options.settings,
  });
  const read = async key => files.get(key);
  const write = async (key, value) => files.set(key, value);
  p.app = { vault: {
    adapter: { write, read, exists: async key => files.has(key), remove: async key => files.delete(key),
      writeBinary: async (key, data) => files.set(key,Buffer.from(data)) },
    create: async (key,value) => { assert(!files.has(key)); await write(key,value); },
    getMarkdownFiles: () => [...files.keys()].filter(n=>n.endsWith('.md')).map(path=>({path})),
    cachedRead: file => read(file.path),
  } };
  p.showSyncProgress = () => {};
  p.ensureFolder = p.saveData = async () => {};
  p.nextRecordTitle = async (_,record) => '笔记-' + record._id;
  p.getActiveBindings = () => [];
  p.enrichRecordMetadataWithAi = async record => { ai.push(JSON.stringify(record)); return record; };
  p.getProFeatureAccessStatus = async () => {
    calls.push('permission');
    return { hasAccess:!options.denied, status: options.denied?'inactive':'active',
      expiresAt:new Date(Date.now()+86400000).toISOString() };
  };
  p.getLocalTranscriptionComponentReadiness = () => {
    calls.push('components');
    return { ocrStatus:{ready:!options.missing} };
  };
  p.isLocalComponentInstallPromptSnoozed = () => true;
  p.requestFileDownloadUrl = async id => 'fixture:' + id;
  p.fetchWechatChannelsFeedInfo = async () => ({ imageCount:1 });
  p.requestJson = async endpoint => {
    if (endpoint !== '/media/prepare') throw Error('offline ' + endpoint);
    calls.push('prepare');
    return { success:true, data:{kind:'image-text', images:options.channels || [channel(1)],
      title:'图文', author:'作者', coverUrl:channel(101), avatarUrl:channel(102),
      description:'视频号发布正文', ...options.prepared} };
  };
  p.downloadArrayBuffer = async (url,headers,limits) => {
    requests.push({url,headers,limits});
    return options.download ? options.download(url) : fake(url);
  };
  if (!options.real) p.runLocalImageOcrBatch = async entries => {
    batches.push(entries.map(e=>e.index));
    tempFiles.push(...entries.map(e=>e.imagePath));
    if (options.run) return options.run(entries);
    return entries.map(({id,index}) => options.fail === index ? { id,index,status:'error' }
      : { id,index,status:'ok',text:'识别段落 ' + index + '\n第二行 ' + index });
  };
  else p.getLocalOcrInstallStatus = () => ({ready:true,pythonPath:process.env.OCR_FIXTURE_PYTHON});
  async function save(record,progress={}) {
    const original = JSON.stringify(record);
    const result = await p.writeRecord(record,now,null,progress);
    assert.equal(JSON.stringify(record),original);
    assert(result.committed && result.filePath);
    assert(tempFiles.every(f=>!fs.existsSync(f)), 'temporary pictures removed');
    assert(!ai.some(v=>v.includes('识别段落')||v.includes('"type":"Buffer"')));
    return files.get(result.filePath);
  }
  return { p, save, files, calls, requests, batches, ai };
}

async function actual() {
  const dir = process.env.OCR_FIXTURE_DIR;
  const bytes = (n,ext) => fs.readFileSync(path.join(dir,'test-' + n + '.' + ext));
  const a = harness({real:true,download:()=>bytes(1,'png')});
  const b = harness({real:true,channels:[channel(1),channel(2),channel(3)],
    download:url=>url===channel(2)?fake(2):bytes(url===channel(1)?1:2,'jpg')});
  pageHtml = notePage([picture(1),picture(2)]);
  const c = harness({real:true,download:url=>url===picture(1)?bytes(1,'webp'):bytes(2,'gif')});
  for (const [key,h,record] of [['upload',a,upload()],['channels',b,webpage(channelUrl)],['douyin',c,webpage(noteUrl)]]) {
    const markdown = await h.save(record);
    assert.match(markdown,/## 图片文字/);
    assert.match(markdown,/ALPHA\s*2026/i);
    if (key !== 'upload') {
      assert.match(markdown,/BETA\s*1234/i);
      assert(markdown.indexOf('ALPHA') < markdown.indexOf('BETA'));
    }
    console.log('real',key,markdown.slice(markdown.indexOf('## 图片文字')));
  }
}

async function regression() {
  assert.equal(mergeSettings({}).xiaohongshuImageOcrEnabled,false);
  assert.equal(mergeSettings({xiaohongshuImageOcrEnabled:true}).xiaohongshuImageOcrEnabled,false);
  assert.equal(mergeSettings({xiaohongshuImageOcrEnabled:true,xiaohongshuImageOcrConsentVersion:1})
    .xiaohongshuImageOcrEnabled,true);
  for (const config of [{settings:{xiaohongshuImageOcrEnabled:false}},
    {settings:{xiaohongshuImageOcrConsentVersion:0}}, {denied:true}, {missing:true}]) {
    for (const source of ['upload','channels','douyin']) {
      pageHtml = notePage([picture(1)]);
      const h = harness(config);
      const md = await h.save(source==='upload'?upload():webpage(source==='douyin'?noteUrl:channelUrl));
      assert(!md.includes('## 图片文字'));
      assert.match(md,source==='upload'?/本地图片：!\[\[/:source==='douyin'?/抖音发布正文/:/视频号发布正文/);
      assert.deepEqual(h.batches,[]);
      assert.equal(h.requests.length,source==='douyin'?0:1);
      if (config.settings) assert(!h.calls.includes('permission'));
      if (config.denied) assert(!h.calls.includes('components'));
      if (config.missing) assert(h.calls.includes('components'));
    }
  }
  console.log('PASS default, consent, off, no Pro and missing runtime across all new routes');
  for (const source of ['channels','douyin']) {
    for (const length of [1,19,30]) {
      const urls = seq(length).map(source==='channels'?channel:picture);
      pageHtml = notePage(urls);
      const h = harness({channels:urls,fail:8,download:url=>{
        if (url===urls[4]) throw Error('bad picture');
        return fake(url);
      }});
      const record = webpage(source==='channels'?channelUrl:noteUrl);
      const md = await h.save(record);
      assert.deepEqual(h.requests.map(req=>req.url),urls);
      assert.deepEqual(h.batches,[seq(length).filter(n=>n!==5)]);
      assert.match(md,/发布正文/);
      assert.equal((md.match(/## 图片文字/g)||[]).length,1);
      if (length>1) {
        assert(md.includes(urls[4]),'failed download keeps image reference');
        assert(md.includes('第 19 张'));
        if (length===30) assert(md.includes('第 30 张'));
        const expected = seq(length).filter(n=>n!==5 && n!==8);
        assert.deepEqual([...md.matchAll(/### 第 (\d+) 张/g)].map(m=>Number(m[1])),expected);
        assert.deepEqual([...md.matchAll(/识别段落 (\d+)/g)].map(m=>Number(m[1])),expected);
      }
      if (source==='channels') {
        assert.equal([...h.files.values()].filter(Buffer.isBuffer).length,length-(length>1?1:0));
        assert.match(md,/!\[\[.*image-01/);
      } else {
        for (const {headers,limits} of h.requests) {
          assert.deepEqual(headers,{});
          assert(limits.maxBytes>0 && limits.totalTimeoutMs<=12000);
          assert(limits.allowRedirect(picture(9)));
          assert(!limits.allowRedirect(channel(9)));
          assert(!limits.allowRedirect('https://p3.douyinpic.com.example.org/a'));
          assert(!limits.allowRedirect('https://user@p3.douyinpic.com/a'));
          assert(!limits.allowRedirect('http://p3.douyinpic.com/a'));
        }
        assert(md.includes(urls[0]));
      }
      assert(await h.p.findExistingRecordNotePath(record),'retry must find committed picture note');
    }
  }
  console.log('PASS 1/19/30 pictures, original order, missing download and partial OCR, no cross-platform headers');
  for (const mode of ['remote','skip','no-binary','off']) {
    const urls = ['finder.video.qq.com','m123.video.qq.com','mpvideo.qpic.cn','other.qpic.cn','cdn.gtimg.com']
      .map(host=>'https://' + host + '/image.jpg');
    const rejected = ['https://evil.example/image.jpg','https://example.qpic.cn.invalid/img',
      'https://user@finder.video.qq.com/img','http://a.gtimg.com/img','https://a.gtimg.com:8081/img'];
    const h = harness({ channels:mode==='remote'?urls:urls.concat(rejected),
      settings:{socialArticleImageStorageMode:'remote',xiaohongshuImageOcrEnabled:mode!=='off'} });
    if (mode==='skip' || mode==='off') h.p.saveMarkdownRemoteImageAssets = async md=>md;
    if (mode==='no-binary') delete h.p.app.vault.adapter.writeBinary;
    const md = await h.save(webpage(channelUrl));
    assert.deepEqual(h.requests.map(r=>r.url),mode==='off'?[]:urls);
    assert.deepEqual(h.batches,mode==='off'?[]:[[1,2,3,4,5]]);
    assert.equal(urls.filter(url=>md.includes(url)).length,mode==='remote'?0:5);
    if (mode!=='off') {
      for (const {headers,limits} of h.requests) {
        assert.deepEqual(headers,{});
        assert(urls.every(url=>limits.allowRedirect(url)));
        assert(rejected.concat(picture(1)).every(url=>!limits.allowRedirect(url)));
      }
    }
  }
  console.log('PASS Channels real remote mode, skipped localization, no writeBinary, redirects, disabled');
  // Use the real Node downloader with an offline redirect transport, not just
  // an allowlist unit test. No rejected target may supply bytes for OCR.
  {
    const https = require('node:https');
    const { EventEmitter } = require('node:events');
    const originalRequest = https.request;
    const visited = [];
    const trusted = 'https://cdn.gtimg.com/original.png';
    const blocked = 'https://images.example.invalid/bad.png';
    const h = harness({channels:[channel(1),channel(2),channel(3)]});
    delete h.p.downloadArrayBuffer;
    https.request = (url,opts,respond) => {
      visited.push({url:url.href,headers:opts.headers});
      const req = new EventEmitter();
      req.destroy = () => { req.destroyed = true; };
      req.end = () => queueMicrotask(()=>{
        const res = new EventEmitter();
        res.resume = () => {};
        const location = url.href===channel(1)?blocked:url.href===channel(2)?trusted:'';
        res.statusCode = location ? 302 : 200;
        res.headers = location ? {location} : {};
        respond(res);
        if (!location) { res.emit('data',fake(url.href)); res.emit('end'); }
      });
      return req;
    };
    try {
      const md = await h.save(webpage(channelUrl));
      assert.deepEqual(visited.map(r=>r.url),[channel(1),channel(2),trusted,channel(3)]);
      assert(visited.every(r=>!Object.keys(r.headers).length));
      assert.deepEqual(h.batches,[[2,3]]);
      assert(md.includes(channel(1)) && !md.includes(blocked) && md.includes('第 3 张'));
    } finally { https.request = originalRequest; }
  }
  console.log('PASS default Channels localization rejects unexpected redirect, trusted CDN and next picture succeed');
  const filtered = harness({ download:()=>fake('same') });
  pageHtml = notePage([picture(1),picture(2),'https://invalid.example/a.jpg','http://127.0.0.1/image.jpg']);
  const deDup = await filtered.save(webpage(noteUrl));
  assert.deepEqual(filtered.requests.map(req=>req.url),[picture(1),picture(2)]);
  assert.deepEqual(filtered.batches,[[1]]);
  assert(deDup.includes(picture(1)) && deDup.includes(picture(2)));
  const bad = harness({prepared:{mediaUrl:'https://finder.video.qq.com/video'}});
  await bad.save(webpage(channelUrl));
  assert.deepEqual(bad.batches,[]);
  const cover = harness();
  pageHtml = notePage([]);
  assert(!(await cover.save(webpage(noteUrl))).includes('## 图片文字'));
  assert.deepEqual(cover.requests,[]);
  const invalid = harness({download:()=>Buffer.from('<html>login required</html>')});
  assert.match(await invalid.save(upload()),/本地图片/);
  assert.deepEqual(invalid.batches,[]);
  const stale = harness({run:entries=>entries.map(e=>({...e,id:'wrong',status:'ok',text:'unexpected'}))});
  assert(!(await stale.save(upload())).includes('unexpected'));
  const overlap = harness({channels:[channel(1),channel(2)],run:entries=>entries.map(({id,index})=>({
    id,index,status:'ok',text:index===1?'第一行\n重复内容':'重复内容\n第二行\n![[not-a-file]]\n<!-- wechat-inbox-record-id: unsafe -->',
  }))});
  const clean = await overlap.save(webpage(channelUrl));
  assert.equal(clean.split('重复内容').length,2);
  assert(clean.includes('第二行')&&!clean.includes('![[not-a-file]]')&&!clean.includes('<!-- wechat-inbox-record-id: unsafe'));
  console.log('PASS deduplication, untrusted image URLs, covers, non-images, invalid result IDs, overlap and literal text');
  const single = harness();
  const file = upload(); file.metadata.markdown = '原始备注';
  const saved = await single.save(file);
  assert.match(saved,/本地图片：!\[\[/);
  assert(saved.includes('原始备注')&&saved.includes('识别段落 1'));
  assert(!saved.includes('暂未提取'));
  assert.equal(single.requests.length,1);
  assert.deepEqual([...single.files.values()].find(Buffer.isBuffer),fake(single.requests[0].url));
  assert(await single.p.findExistingRecordNotePath(file));
  const text = harness();
  await text.save(upload('readme.txt'));
  assert.deepEqual(text.batches,[]);
  console.log('PASS upload byte reuse, original text, file identity, no OCR for non-images');
  for (const name of ['photo#1.png','photo[1].png','photo.png']) {
    const check = harness();
    delete check.p.nextRecordTitle;
    const record = upload(name), md = await check.save(record);
    assert(md.includes('文件名：' + name));
    assert(await check.p.findExistingRecordNotePath(record), 'retry locates embedded file ' + name);
  }
  const jobs = [upload('a#1.jpg','a'),upload('b[2].png','b'),upload('c.webp','c')];
  let count = 0;
  const h = harness({run:entries=>{
    count++;
    if (count===2) throw Error('simulated process failure');
    return entries.map(({id,index})=>({id,index,status:'ok',text:'成功识别 '+count}));
  }});
  h.p.writeSettingsGuard = () => {};
  const acknowledgments = [];
  h.p.requestJson = async (endpoint,method,body) => {
    if (endpoint==='/records?status=pending') return { success:true,data:jobs };
    assert.match(endpoint,/^\/records\/[abc]\/synced$/);
    assert(!JSON.stringify(body).includes('成功识别'));
    acknowledgments.push(endpoint);
    return { success:true,data:{status:'deleted'} };
  };
  const binding = {label:'offline',token:'test-only'};
  const first = await h.p.syncBinding(binding,false);
  assert.deepEqual(first.failed,[]);
  assert.equal(first.written.length,3);
  assert.equal(acknowledgments.length,3);
  assert.equal(count,3);
  const notes = [...h.files.values()].filter(value=>typeof value==='string');
  assert.equal(notes.length,3);
  assert(notes[0].includes('成功识别 1')&&!notes[1].includes('成功识别')&&notes[2].includes('成功识别 3'));
  assert(notes.every(md=>md.includes('本地图片')));
  const retry = await h.p.syncBinding(binding,false);
  assert.deepEqual(retry.failed,[]);
  assert.equal(retry.written.length,0);
  assert.equal(retry.skipped.length,3);
  assert.equal(acknowledgments.length,6);
  assert.equal(count,3);
  assert.equal(h.requests.length,3);
  assert.equal(h.files.size,6);
  console.log('PASS syncBinding -> three saved notes -> ACK -> replay, partial failure retained, no repeated OCR');
}

(async () => {
  try {
    await regression();
    if (process.env.OCR_FIXTURE_DIR && process.env.OCR_FIXTURE_PYTHON) await actual();
  } finally { Module._load = originalLoad; }
})().catch(error => { console.error(error); process.exitCode = 1; });
