'use strict';

// Operator only. Read local packets with the already installed FFmpeg. PCM
// sample counts avoid rounding 30:00 up because of MP3 padding. Also check
// presentation spans (including gaps) and the non-cover video stream.
const { spawn } = require('child_process');
const LIMIT_US = 1800 * 1000000;
function rejection(long = false) {
  return Object.assign(new Error(long ? '音视频超过 30 分钟，无法使用云端兜底。' : '无法确认音视频时长，云端未开始转写。'), {
    code: long ? 'CLOUD_MEDIA_TOO_LONG' : 'CLOUD_MEDIA_DURATION_UNKNOWN', retryable: false,
  });
}
function measure(plugin, file, { signal, observation } = {}) {
  return new Promise((resolve, reject) => {
    let ffmpeg;
    // A headless Linux worker can have a verified adapter-specific binary
    // without a desktop install or an ffmpeg executable on PATH.
    try { ffmpeg = plugin.getOperatorLocalAsrInstallStatus?.()?.ffmpegPath; } catch (_) {}
    if (!ffmpeg) try { ffmpeg = plugin.getLocalAsrInstallStatus?.()?.ffmpegPath; } catch (_) {}
    if (!ffmpeg) try { ffmpeg = plugin.resolveSystemFfmpegPath?.(); } catch (_) {}
    if (!ffmpeg || !file) return reject(rejection());
    let child, timer, done = false, pending = '', bytes = 0, maximum = 0;
    const tracks = new Map();
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) {
        try { child?.kill('SIGKILL'); } catch (_) {}
        reject(error);
      } else resolve(maximum);
    };
    const abort = () => finish(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
    if (signal?.aborted) return abort();
    try {
      child = spawn(ffmpeg, [
        '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file,pipe',
        '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,mp3,wav,aac,flac,ogg,matroska,webm,asf,flv,mpeg,mpegts,avi,aiff,amr,ape,caf,ac3,eac3',
        '-threads', '1', '-max_streams', '16', '-i', file, '-map', '0:a:0?', '-map', '0:a?', '-map', '0:V?',
        '-c:v', 'copy', '-c:a', 'copy', '-ac:a:0', '1', '-c:a:0', 'pcm_s16le', '-threads', '1', '-f', 'framecrc', 'pipe:1',
      ], { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (_) { return finish(rejection()); }
    child.once('error', () => finish(rejection()));
    child.stdout.on('error', () => finish(rejection()));
    timer = setTimeout(() => finish(rejection()), 90000);
    signal?.addEventListener('abort', abort, { once: true });
    const line = raw => {
      const tb = /^#tb (\d+):\s*(\d+)\/(\d+)/.exec(raw);
      if (tb) {
        const n = Number(tb[2]), d = Number(tb[3]);
        if (!n || !d || !Number.isSafeInteger(n) || !Number.isSafeInteger(d)) return finish(rejection());
        tracks.set(tb[1], { n, d, start: Infinity, sum: 0, end: -Infinity });
      }
      const media = /^#media_type (\d+):\s*(audio|video)\s*$/.exec(raw);
      if (media && tracks.has(media[1])) tracks.get(media[1]).type = media[2];
      if (/^#codec_id 1:\s*aac\s*$/.test(raw) && tracks.has('1')) tracks.get('1').aac = true;
      if (!raw || raw[0] === '#') return;
      const parts = raw.split(',', 5);
      const t = tracks.get(parts[0].trim()), pts = Number(parts[2]), length = Number(parts[3]);
      if (!t || !Number.isSafeInteger(pts) || !Number.isSafeInteger(length) || length <= 0) return finish(rejection());
      // Stream 1 is a copy, used solely to identify an explicitly shortened
      // final AAC packet. Codec priming and MP3 padding are not playable time.
      t.last = { pts, length };
      if (parts[0].trim() === '1' && t.type === 'audio') return;
      t.start = Math.min(t.start, pts);
      t.end = Math.max(t.end, pts + length);
      t.sum += length;
      const audio = t.type === 'audio' && parts[0].trim() === '0';
      // Secondary tracks can be longer than the default track. Check their
      // presentation end too, excluding negative encoder priming timestamps.
      t.span = audio ? Math.max(t.end - Math.min(t.start, 0), t.sum) : t.end;
      // The current audio frame is not known to be the last one yet.
      if ((t.span - (audio ? length : 0)) * t.n > 1800 * t.d) return finish(rejection(true));
    };
    child.stdout.on('data', chunk => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > 64 * 1024 * 1024) return finish(rejection());
      const lines = (pending + chunk.toString('ascii')).split(/\r?\n/);
      pending = lines.pop();
      if (pending.length > 2048) return finish(rejection());
      for (const raw of lines) { line(raw); if (done) return; }
    });
    child.once('close', code => {
      if (done) return;
      const audio = tracks.get('0'), copy = tracks.get('1');
      if (code !== 0 || pending.trim() || !audio?.sum || !audio.type
        || (audio.type === 'audio' && !copy?.last)) return finish(rejection());
      if (copy?.aac && audio.n === copy.n && audio.d === copy.d
        && audio.last.pts === copy.last.pts && audio.last.pts + audio.last.length === audio.end
        && [960, 1024, 2048].includes(audio.last.length) && copy.last.length < audio.last.length) {
        const padding = audio.last.length - copy.last.length;
        audio.span -= padding;
        // Preserve the exact playable sample count if this verified original
        // is transcoded for handoff. Do not clip unknown or over-limit inputs.
        if (observation && audio.n === 1) observation.aacSamples = audio.sum - padding;
      }
      let num = BigInt(0), den = BigInt(1);
      for (const [id, t] of tracks) {
        if (id === '1' && t.type === 'audio') continue;
        if (!Number.isSafeInteger(t.span) || t.span <= 0) return finish(rejection());
        const n = BigInt(t.span) * BigInt(t.n), d = BigInt(t.d);
        if (n > BigInt(1800) * d) return finish(rejection(true));
        if (n * den > num * d) { num = n; den = d; }
      }
      maximum = toMicros(num, den);
      if (observation) {
        observation.fraction = { num, den };
        observation.videoOnly = audio.type === 'video';
        observation.ffmpeg = ffmpeg;
      }
      finish();
    });
  });
}
// Round only once, after summing all clips on their own time bases.
function toMicros(num, den) {
  return Number((num * BigInt(1000000) + den - BigInt(1)) / den);
}
function accumulate(owner, { num, den }) {
  const prev = owner.durationFraction;
  if (prev) {
    num = prev.num * den + num * prev.den;
    den *= prev.den;
  }
  if (num > BigInt(1800) * den) throw rejection(true);
  owner.durationFraction = { num, den };
  owner.measuredDurationUs = toMicros(num, den);
}
module.exports = { measure, accumulate, LIMIT_US, rejection };
