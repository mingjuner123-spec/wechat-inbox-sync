'use strict';
// Offline. Exercise the candidate source directly, never the installed plugin or a stale bundle.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const Module = require('node:module');
const x = require('../obsidian-plugin/wechat-inbox-sync/src/x-article');
const download = require('../obsidian-plugin/wechat-inbox-sync/src/x-video-download');
const notices = [];
const original = Module._load;
const extensions = ['.ps1', '.py', '.sh'].map(k => [k, Module._extensions[k]]);
let Plugin;
try {
  for (const [k] of extensions) Module._extensions[k] = (m, file) => { m.exports = fs.readFileSync(file, 'utf8'); };
  Module._load = function(name, ...args) {
    if (name === 'obsidian') return { Plugin: class {}, PluginSettingTab: class {}, Setting: class {}, Modal: class {},
      Notice: class { constructor(text) { notices.push(text); } } };
    return original.call(this, name, ...args);
  };
  Plugin = require('../obsidian-plugin/wechat-inbox-sync/src/main');
} finally {
  Module._load = original;
  for (const [k, prior] of extensions) { if (prior) Module._extensions[k] = prior; else delete Module._extensions[k]; }
}

const id = '123456', url = 'https://x.com/test/status/' + id;
const video = 'https://video.twimg.com/ext_tw_video/567/vid/file.mp4';
const other = video.replace('567', '890');
const good = 'https://pbs.twimg.com/media/a.jpg';
const bad = 'https://pbs.twimg.com.evil.invalid/media/private.jpg';
const record = { _id: 'synthetic', type: 'webpage', content: url, metadata: {} };
const tweet = { __typename: 'Tweet', id_str: id, text: '原帖', lang: 'zh' };
const primary = (...urls) => ({ ...tweet, mediaDetails: urls.map(url => ({ type: 'video', video_info: { variants: [{ content_type: 'video/mp4', url }] } })) });
const backup = (photos, videos = [], text = '图文') => ({ code: 200, status: { id, text, media: { photos, videos: videos.map(url => ({ url })) } } });
const ok = { metadata: { transcriptionStatus: 'success', transcription: '合成转写' } };
const failure = (code, extra) => Object.assign(Error('synthetic-private-detail'), { code, ...extra });
const interrupted = () => failure('ECONNRESET', { channelsStage: 'download' });
function setup(read) {
  const p = new Plugin(), calls = [], submissions = [];
  p.settings = Plugin.__test.mergeSettings({ cloudFallbackEnabled: true, clientId: 'fixture' });
  p.evaluateCloudFallbackUserGate = async () => ({ allowed: true });
  p.requestXArticleJson = async endpoint => {
    const side = endpoint.includes('syndication') ? 'primary' : 'backup';
    calls.push(side);
    return read(side, calls.length);
  };
  p.requestJson = async () => ({});
  p.saveMarkdownRemoteImageAssets = async md => md;
  p.submitCloudFallbackJob = async args => {
    submissions.push(args.localError);
    return { jobId: 'fixture', status: 'queued', sourceType: 'x_url' };
  };
  p.buildTranscriptRecordFromMedia = async () => ok;
  const run = signal => p.hydrateXArticle(record, '', '', '', { token: 'fixture' }, { signal });
  return { p, calls, submissions, run };
}
const queued = { code: 'CLOUD_FALLBACK_QUEUED' };

test('mixed unsafe photos retain text, valid images and video, signal count, no handoff', async () => {
  const photos = [null, {}, { url: bad }, { url: 'http://pbs.twimg.com/media/bad' }, { url: good }];
  const state = setup(side => side === 'primary' ? {} : backup(photos, [video]));
  const m = (await state.run()).metadata;
  assert.equal(m.xImageWarnings, 4);
  assert.match(notices.at(-1), /4 项/);
  assert.equal(m.transcription, '合成转写');
  assert.ok(m.markdown.includes(good) && m.markdown.includes('图文'));
  assert.doesNotMatch(m.markdown, /evil|media\/bad/);
  assert.deepEqual(state.submissions, []);
  assert.deepEqual(state.calls, ['primary', 'backup']);
});

test('valid primary image alone, valid video alone and a broken quoted image', async () => {
  const main = x.normalizeTweet({ ...tweet, text: '', photos: [{ url: bad }, { url: good }] }, id);
  assert.deepEqual(main.images, [good]);
  assert.equal(main.imageWarnings, 1);
  const videoOnly = x.normalizeFxTweet(backup([{}], [video], ''), id);
  assert.deepEqual(videoOnly.videos, [video]);
  assert.equal(videoOnly.imageWarnings, 1);
  const q = x.normalizeTweet({ ...tweet, quoted_tweet: { ...tweet, id_str: '222', text: '', photos: [{}] } }, id);
  assert.equal(q.imageWarnings, 1);
  assert.equal(q.text, tweet.text);
  const node = setup(side => side === 'primary' ? {} : backup([{}, { url: good }]));
  const content = await node.p.acquireOperatorXVideoContent(url);
  assert.equal(content.resultKind, 'content');
  assert.deepEqual(content.content.imageUrls, [good]);
});

test('only rejected photos do not become content or no_speech, preserve primary and backup codes', async () => {
  const st = setup(side => side === 'primary' ? { ...tweet, text: '', photos: [{}] } : backup([{ url: bad }], [], 'https://t.co/example'));
  await assert.rejects(st.run(), e => e.code === queued.code && e.mediaResolutionDiagnostic.failure.code === 'X_FXEMBED_IMAGE_INVALID');
  assert.deepEqual(st.submissions, ['X_FXEMBED_IMAGE_INVALID / X_IMAGE_INCOMPLETE']);
  await assert.rejects(st.p.acquireOperatorXVideoContent(url), { code: 'X_FXEMBED_IMAGE_INVALID' });
  assert.throws(() => x.normalizeFxTweet(backup([], [], ''), id), { code: 'X_FXEMBED_CONTENT_EMPTY' });
});

test('GET reset recovers locally without polling secondary', async () => {
  const st = setup((_, n) => { if (n === 1) throw interrupted(); return tweet; });
  assert.equal((await st.run()).metadata.conversionStatus, 'success');
  assert.deepEqual(st.calls, ['primary', 'primary']);
  assert.deepEqual(st.submissions, []);
});

test('one shared GET retry budget across two sources, no raw messages', async () => {
  const st = setup(() => { throw failure('ECONNRESET'); });
  await assert.rejects(st.run(), queued);
  assert.deepEqual(st.calls, ['primary', 'primary', 'backup']);
  assert.equal(st.submissions.length, 1);
  assert.match(st.submissions[0], /ECONNRESET/);
  assert.doesNotMatch(st.submissions[0], /private|https/);
});

test('both providers cool down independently including 429 in JSON, no duplicate FX probe', async () => {
  const st = setup(side => { if (side === 'primary') throw failure('HTTP', { status: 429 }); return { code: 429 }; });
  await assert.rejects(st.run(), queued);
  assert.deepEqual(st.calls, ['primary', 'backup']);
  assert.ok(st.p.xArticleFxEmbedBlockedUntil > Date.now() && st.p.xArticleSyndicationBlockedUntil > Date.now());
  assert.deepEqual(st.submissions, ['X_FXEMBED_RATE_LIMITED / X_RATE_LIMITED']);
  const limited = setup(side => side === 'primary' ? primary('https://invalid.test/video.mp4') : { code: 429 });
  await assert.rejects(limited.run(), queued);
  assert.deepEqual(limited.calls, ['primary', 'backup']);
  assert.equal(limited.submissions.length, 1);
});

test('cancel during GET delay, media delay or eligibility check never submits', async () => {
  for (const step of ['GET', 'media', 'gate']) {
    const controller = new AbortController();
    const stop = () => { setTimeout(() => controller.abort(), 5); throw interrupted(); };
    const st = setup(() => step === 'GET' ? stop() : step === 'media' ? primary(video) : {});
    st.p.buildTranscriptRecordFromMedia = stop;
    st.p.evaluateCloudFallbackUserGate = async () => { controller.abort(); return { allowed: true }; };
    await assert.rejects(st.run(controller.signal), { name: 'AbortError' });
    assert.deepEqual(st.submissions, []);
    assert.equal(st.calls.length, step === 'gate' ? 2 : 1);
  }
});

test('download-only retry on real local media path, first clip not repeated', async () => {
  const st = setup(() => primary(video, other));
  const seen = [];
  delete st.p.buildTranscriptRecordFromMedia;
  st.p.resumePendingCloudFallbackSubmission = async () => null;
  st.p.clearPendingDoubaoTask = async () => {};
  st.p.runLocalTranscription = async (u, opts) => {
    seen.push(u);
    if (seen.length === 2) {
      opts.onMediaDownloadDiagnostic({ transport: 'node-http-file', ok: false, code: 'ECONNRESET' });
      throw interrupted();
    }
    return { transcription: u === video ? '首段' : '末段' };
  };
  const m = (await st.run()).metadata;
  assert.deepEqual(seen, [video, other, other]);
  assert.equal(m.transcription, '首段\n\n末段');
  assert.deepEqual(st.submissions, []);
});

test('no replay when both download transports have failed, ASR failed or response is pending', async () => {
  for (const kind of ['transport', 'asr', 'pending', 'uncertain', 'setup']) {
    const st = setup(side => side === 'primary' ? primary(video) : backup([], [video]));
    let n = 0;
    const special = { pending: queued.code, uncertain: 'CLOUD_FALLBACK_SUBMISSION_UNCERTAIN', setup: 'LOCAL_COMPONENT_SETUP_REQUIRED' };
    st.p.buildTranscriptRecordFromMedia = async () => {
      n++;
      if (special[kind]) throw failure(special[kind]);
      return { metadata: { transcriptionStatus: 'failed', transcriptionErrorCode: 'ECONNRESET',
        mediaResolutionDiagnostic: { failure: { code: 'ECONNRESET', stage: kind === 'asr' ? 'transcription' : 'media-download' },
          downloadAttempts: kind === 'asr' ? [{ ok: true }] : [{ ok: false }, { ok: false }] } } };
    };
    await assert.rejects(st.run(), { code: special[kind] || queued.code });
    assert.equal(n, 1, kind);
    assert.equal(st.submissions.length, special[kind] ? 0 : 1);
  }
});

test('media 429 stops remaining clips and does not switch transport or refetch backup', async () => {
  const st = setup(() => primary(video, other));
  let n = 0;
  st.p.buildTranscriptRecordFromMedia = async () => { n++; throw failure('X_MEDIA_HTTP_429'); };
  await assert.rejects(st.run(), queued);
  assert.equal(n, 1);
  assert.deepEqual(st.calls, ['primary']);
  assert.deepEqual(st.submissions, ['X_MEDIA_HTTP_429']);
  const transfer = download.downloadXVideoToFile;
  let transports = 0;
  try {
    download.downloadXVideoToFile = async () => { transports++; throw failure('X_MEDIA_HTTP_429'); };
    await assert.rejects(st.p.downloadXMediaToTempFile(video), { code: 'X_MEDIA_HTTP_429' });
    assert.equal(transports, 1);
  } finally { download.downloadXVideoToFile = transfer; }
});

test('empty ASR success does not count, same alternate is not downloaded twice', async () => {
  const st = setup(side => side === 'primary' ? primary(video) : backup([], [video]));
  let n = 0;
  st.p.buildTranscriptRecordFromMedia = async () => { n++; return { metadata: { transcriptionStatus: 'success', transcription: '   ' } }; };
  await assert.rejects(st.run(), queued);
  assert.equal(n, 1);
  assert.equal(st.submissions.length, 1);
});

test('new backup media can rescue a single clip but cannot mask another missing clip', async () => {
  for (const partial of [false, true]) {
    const replacement = video.replace('file.mp4', 'alt.mp4');
    const st = setup(side => side === 'primary' ? (partial ? primary(video, other) : primary(video)) : backup([], [replacement]));
    st.p.buildTranscriptRecordFromMedia = async (_, opts) => {
      if (opts.mediaUrl !== replacement) throw failure('X_MEDIA_HTTP_404');
      return ok;
    };
    if (partial) await assert.rejects(st.run(), queued);
    else assert.deepEqual((await st.run()).metadata.mediaUrls, [replacement]);
    assert.equal(st.submissions.length, Number(partial));
  }
});

test('permanent download reset plus denied cloud submission preserves stage and rejection', async () => {
  const st = setup(side => side === 'primary' ? primary(video) : backup([], [video]));
  let n = 0, submitted = 0;
  st.p.buildTranscriptRecordFromMedia = async () => { n++; throw interrupted(); };
  st.p.submitCloudFallbackJob = async () => { submitted++; throw failure('SOURCE_ATTEMPT_CONFLICT', { status: 400 }); };
  await assert.rejects(st.run(), e => e.code === 'ECONNRESET' && e.mediaResolutionDiagnostic.failure.stage === 'media-download'
    && e.mediaResolutionDiagnostic.stages.at(-1).error.code === 'SOURCE_ATTEMPT_CONFLICT');
  assert.equal(n, 2);
  assert.equal(submitted, 1);
});

test('existing outbox resumes without extraction, a completed result is not replayed', async () => {
  const st = setup(() => { throw Error('unexpected fetch'); });
  st.p.findCloudFallbackSubmission = () => ({ pending: true });
  await assert.rejects(st.run(), queued);
  assert.equal(st.submissions.length, 1);
  const done = { ...record, metadata: { cloudFallbackJobId: 'fixture', cloudFallbackStatus: 'succeeded', markdown: '完成' } };
  assert.equal(await st.p.hydrateXArticle(done, '', '', ''), done);
  assert.deepEqual(st.calls, []);
  assert.equal(st.submissions.length, 1);
});

test('missing second rendition is locally enriched before ASR without repeating the first', async () => {
  const mixed = primary(video);
  mixed.mediaDetails.push({ type: 'video', video_info: { variants: [] } });
  const st = setup(side => side === 'primary' ? mixed : backup([], [video, other]));
  const urls = [];
  st.p.buildTranscriptRecordFromMedia = async (_, opts) => { urls.push(opts.mediaUrl); return ok; };
  const m = (await st.run()).metadata;
  assert.equal(m.transcriptionStatus, 'success');
  assert.deepEqual(urls, [video, other]);
  assert.deepEqual(st.calls, ['primary', 'backup']);
  assert.deepEqual(st.submissions, []);
});

test('Electron reset and secondary HTTP 503 receive one bounded recovery, 403 gets none', async () => {
  const electron = setup((side, n) => {
    if (n === 1) throw Error('net::ERR_CONNECTION_RESET');
    return tweet;
  });
  await electron.run();
  assert.deepEqual(electron.calls, ['primary', 'primary']);
  const alt = setup((side, n) => {
    if (side === 'primary') throw failure('HTTP', { status: 403 });
    if (n === 2) throw failure('HTTP', { status: 503 });
    return backup([{ url: good }]);
  });
  await alt.run();
  assert.deepEqual(alt.calls, ['primary', 'backup', 'backup']);
  assert.deepEqual(alt.submissions, []);
});

test('watchdog expiry preserves one handoff while explicit cancellation never queues', async () => {
  for (const timedOut of [true, false]) {
    const controller = new AbortController();
    const st = setup(() => primary(video));
    st.p.getPendingStoppedTranscriptionDeletes = () => new Set();
    st.p.buildTranscriptRecordFromMedia = async () => {
      controller.abort({ code: timedOut ? 'RECORD_PROCESSING_TIMEOUT' : 'USER_CANCELLED' });
      throw failure('ABORT_ERR', { name: 'AbortError' });
    };
    await assert.rejects(st.run(controller.signal), timedOut ? queued : { name: 'AbortError' });
    assert.equal(st.submissions.length, Number(timedOut));
  }
});

test('denied gate and disabled fallback never submit a blank success', async () => {
  const st = setup(() => ({}));
  st.p.evaluateCloudFallbackUserGate = async () => ({ allowed: false, code: 'LOCAL_TRANSCRIPTION_MEMBERSHIP_REQUIRED' });
  await assert.rejects(st.run(), { code: 'LOCAL_TRANSCRIPTION_MEMBERSHIP_REQUIRED' });
  st.p.settings.cloudFallbackEnabled = false;
  const recovered = await st.run();
  assert.equal(recovered.metadata.conversionStatus, 'link_saved');
  assert.equal(Plugin.__test.getSyncLifecycleOutcomeError(recovered).code, 'EXTRACTION_FAILED');
  assert.deepEqual(st.submissions, []);
});
