'use strict';
// Entirely synthetic X post. Exercise source (not the bundle) and real temporary
// files. Only the provider, HTTPS response, host decoder and vault API are mocked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const x = require('../obsidian-plugin/wechat-inbox-sync/src/x-article');
const original = Module._load;
const extensions = ['.ps1', '.py', '.sh'].map(k => [k, Module._extensions[k]]);
let Plugin;
try {
  for (const [k] of extensions) Module._extensions[k] = (m, file) => { m.exports = fs.readFileSync(file, 'utf8'); };
  Module._load = function(name, ...args) {
    if (name === 'obsidian') return { Plugin: class {}, PluginSettingTab: class {}, Setting: class {}, Modal: class {}, Notice: class {} };
    return original.call(this, name, ...args);
  };
  Plugin = require('../obsidian-plugin/wechat-inbox-sync/src/main');
} finally {
  Module._load = original;
  for (const [k, prior] of extensions) { if (prior) Module._extensions[k] = prior; else delete Module._extensions[k]; }
}

const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAHAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCJAUgN/9k=', 'base64'); // 8x7 JPEG
const origin = 'https://pbs.twimg.com';
const base = origin + '/card_img/1234567890123456789/Ab_cd-1234';
const card = base + '?format=jpg&name=400x400';
const source = 'https://x.com/example/status/123456';
const video = 'https://video.twimg.com/amplify_video/1234/vid/fixture.mp4';
const photo = url => ({ type: 'photo', url });
const payload = () => ({ code: 200, status: { id: '123456', lang: 'zh', text: '测试原文。', author: { name: '示例' },
  media: { all: [photo(card)], photos: [photo(card)], videos: [{ type: 'video', url: video }] } } });
const normal = value => x.normalizeFxTweet(value, '123456');
const record = { _id: 'x-card-test', type: 'webpage', content: source, createdAt: '2026-12-23T14:30:00Z', metadata: {} };
const invalid = [
  card.replace('https:', 'http:'), card.replace('pbs.', 'bad.'), card.replace('.com/', '.com.fake.invalid/'),
  card.replace('pbs.', 'name@pbs.'), card.replace('.com/', '.com:443/'), card.replace('.com/', '.com:8443/'),
  card.replace('/card_img/', '/profile_images/'), card.replace('/card_img/', '/other/../card_img/'),
  card.replace('/card_img/', '/card_img/../card_img/'), card.replace('/card_img/', '/card_img/%2e%2e/card_img/'),
  card.replace('/card_img/', '/card_img/non_numeric/'), base + '/extra', base + '.svg', base + '%2fextra',
  base + '?format=svg', base + '?format=jpg&name=small&next=https://example.invalid', card + '#fragment',
  card + ')\n![remote](https://example.invalid/', card + '\n', card + '\\', base + '?format=jpg&format=jpg',
];

function fixture(t, opts = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'x-card-offline-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const resolve = file => {
    const absolute = path.resolve(temp, file);
    assert.ok(absolute.startsWith(temp + path.sep));
    return absolute;
  };
  const read = f => fs.readFileSync(resolve(f));
  const requests = [], writes = [], clips = [];
  let closes = 0, decodes = 0, clouds = 0;
  const previous = globalThis.createImageBitmap;
  t.after(() => {
    if (previous === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = previous;
  });
  globalThis.createImageBitmap = async blob => {
    decodes++;
    assert.equal(blob.type, 'image/jpeg');
    const data = Buffer.from(await blob.arrayBuffer());
    if (!data.equals(jpeg) || opts.decodeFailure) throw Error('Invalid JPEG');
    return { width: 8, height: 7, close() { closes++; } };
  };
  t.mock.method(https, 'request', (target, config, onResponse) => {
    requests.push({ target: target.href, headers: config.headers });
    const req = new EventEmitter();
    req.destroy = () => { req.destroyed = true; };
    req.end = () => queueMicrotask(() => {
      if (req.destroyed) return;
      const data = opts.data || jpeg;
      const response = Readable.from([data]);
      response.statusCode = opts.redirect ? 302 : 200;
      response.headers = { 'content-length': String(opts.size || data.length), 'content-type': 'image/jpeg' };
      if (opts.redirect) response.headers.location = opts.redirect;
      onResponse(response);
    });
    return req;
  });
  const p = new Plugin();
  p.settings = Plugin.__test.mergeSettings({ inboxDir: 'Inbox', noteSaveMode: opts.root ? 'root' : 'date',
    socialArticleImageStorageMode: opts.remote ? 'remote' : 'local', saveOriginalMediaEnabled: false,
    socialArticleImageStorageModeConfigured: true, cloudFallbackEnabled: true });
  const write = (f, data) => fs.writeFileSync(resolve(f), data, { flag: 'wx' });
  p.app = { vault: { createFolder: async f => fs.mkdirSync(resolve(f)), create: async (f, md) => write(f, md), adapter: {
    exists: async f => fs.existsSync(resolve(f)), read: async f => read(f).toString(), readBinary: async f => read(f),
    writeBinary: async (f, bytes) => {
      if (opts.writeFailure) throw Error('simulated full disk');
      write(f, opts.partialWrite ? Buffer.from(bytes).subarray(0, 10) : Buffer.from(bytes)); writes.push(f);
    },
    write: async (f, value) => write(f, value), rename: async (a, b) => fs.renameSync(resolve(a), resolve(b)),
    remove: async f => fs.unlinkSync(resolve(f)),
  } } };
  p.requestXArticleJson = async endpoint => endpoint.includes('syndication') ? {} : (opts.payload || payload());
  p.requestJson = async () => { throw Error('unexpected API'); };
  p.submitCloudFallbackJob = async () => { clouds++; throw Error('unexpected handoff'); };
  p.buildTranscriptRecordFromMedia = async (_, options) => {
    clips.push(options.mediaUrl);
    return { metadata: { transcription: '测试转写。', transcriptionStatus: 'success',
      transcriptionSegments: [{ startMs: 0, endMs: 1000, text: '测试转写。' }] } };
  };
  p.showSyncProgress = () => {};
  const run = async () => {
    const result = await p.writeRecord(record, '2026-12-23T14:31:00Z', null, false, { skipAi: true });
    assert.equal(result.committed, true);
    const note = read(result.filePath).toString();
    assert.match(note, /测试转写/);
    assert.deepEqual(clips, [video]);
    assert.equal(clouds, 0);
    assert.doesNotMatch(note, /card_img|example\.invalid/);
    return { note, file: result.filePath };
  };
  return { p, requests, writes, run, read, resolve, stats: () => [decodes, closes] };
}

test('only the designated photo can supply card artwork, not arbitrary nested URLs', () => {
  for (const url of [base, base + '?format=jpg', base + '?format=jpg&name=orig', card]) assert.equal(x.cardImageUrl(url), url);
  assert.equal(x.photoUrl(card), '');
  assert.equal(normal(payload()).cardImage, card);
  assert.equal(normal(payload()).imageWarnings, 0);
  assert.deepEqual(normal(payload()).images, []);
  for (const url of invalid) assert.equal(x.cardImageUrl(url), '');
  const a = payload();
  a.status.media.photos = [{ type: 'video', url: card }, { type: 'photo', url: 'https://invalid.invalid', nested: card }];
  assert.equal(normal(a).cardImage, undefined);
  a.status.media.photos = [photo(card)];
  a.status.media.videos = []; a.status.text = '';
  assert.throws(() => normal(a), { code: 'X_FXEMBED_CONTENT_EMPTY' });
});

for (const root of [false, true]) test('real local note, matching JPEG and reference after title alignment, root=' + root, async t => {
  const f = fixture(t, { root });
  const { note, file } = await f.run();
  assert.deepEqual(f.requests, [{ target: card, headers: {} }]);
  assert.equal(f.writes.length, 1);
  const refs = [...note.matchAll(/!\[\[([^\]]+\.jpg)\]\]/g)];
  assert.equal(refs.length, 1);
  assert.equal(path.posix.dirname(refs[0][1]), path.posix.dirname(file) + '/文章图片');
  assert.deepEqual(f.read(refs[0][1]), jpeg);
  assert.deepEqual(f.stats(), [1, 1]);
  assert.equal(file.startsWith('Inbox/2026-12-23/'), !root);
});

test('remote mode does not download or add a new remote embed', async t => {
  const f = fixture(t, { remote: true });
  await f.run();
  assert.equal(f.requests.length, 0);
  assert.equal(f.writes.length, 0);
});

test('untrusted photo omitted without I/O while genuine video survives', async t => {
  const p = payload();
  p.status.media.photos = invalid.map(photo);
  const f = fixture(t, { payload: p });
  await f.run();
  assert.equal(f.requests.length, 0);
  assert.equal(f.writes.length, 0);
});

for (const [name, opts] of [
  ['foreign redirect', { redirect: 'https://example.invalid/fake.jpg' }],
  ['same origin redirect', { redirect: card.replace('Ab_cd', 'Other') }],
  ['markup', { data: Buffer.from('<svg></svg>') }],
  ['oversize', { size: 2097153 }],
  ['truncated', { data: jpeg.subarray(0, -2) }],
  ['decoder rejects', { decodeFailure: true }],
  ['disk rejects', { writeFailure: true }],
]) test(name + ' keeps the existing transcript without a dangling reference', async t => {
  const f = fixture(t, opts);
  const { note } = await f.run();
  assert.equal(f.requests.length, 1);
  assert.equal(f.writes.length, 0);
  assert.doesNotMatch(note, /!\[\[|!\[[^\]]*\]\(/);
  assert.match(note, /卡片图片未能保存/);
});

test('pre-cancelled card request cannot start', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.p.saveXCardImage(normal(payload()), 'Inbox', 'day', 'name', controller.signal), { name: 'AbortError' });
  assert.equal(f.requests.length, 0);
});

test('a short write cannot attach corrupt card data', async t => {
  const f = fixture(t, { partialWrite: true });
  const { note } = await f.run();
  assert.equal(f.writes.length, 1);
  assert.doesNotMatch(note, /!\[\[/);
  assert.match(note, /卡片图片未能保存/);
});

test('duplicate bytes reuse one file, mismatched existing bytes are not overwritten', async t => {
  const f = fixture(t);
  const save = () => f.p.saveXCardImage(normal(payload()), 'Inbox', 'day', 'name');
  const first = await save();
  assert.equal(await save(), first);
  fs.writeFileSync(f.resolve(first), 'unrelated');
  await assert.rejects(save(), /回读不符/);
  assert.equal(f.read(first).toString(), 'unrelated');
  assert.equal(f.writes.length, 1);
});

test('oversized declared JPEG dimensions are rejected before decoding', async t => {
  const data = Buffer.from(jpeg);
  const offset = data.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(offset > 0);
  data.writeUInt16BE(4097, offset + 5);
  const f = fixture(t, { data });
  const { note } = await f.run();
  assert.deepEqual(f.stats(), [0, 0]);
  assert.equal(f.writes.length, 0);
  assert.match(note, /卡片图片未能保存/);
});

test('no decoder must preserve other content and never write an unchecked image', async t => {
  const f = fixture(t);
  delete globalThis.createImageBitmap;
  const { note } = await f.run();
  assert.equal(f.writes.length, 0);
  assert.match(note, /卡片图片未能保存/);
});

test('a second card, thread and quoted artwork cannot expand the request scope', async t => {
  const p = payload();
  p.status.media.photos.push(photo(base.replace('Ab_cd', 'Other')));
  p.status.quote = { id: '123', text: '引用内容', media: { photos: [photo(base)] } };
  p.thread = [{ id: '124', text: '串文', author: { id: '777' }, media: { photos: [photo(base)] } }];
  p.status.author.id = '777';
  const f = fixture(t, { payload: p });
  await f.run();
  assert.deepEqual(f.requests.map(r => r.target), [card]);
  assert.equal(f.writes.length, 1);
});
