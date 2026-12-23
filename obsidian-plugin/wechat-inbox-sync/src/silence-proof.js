'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// No paths or decoder output leave this module. Unknown is never silence.
const evidence = new Set(['full-decode-and-vad-no-speech-segments', 'non-speech-markers',
  'verified-silent-audio', 'verified-no-audio-track']);
function confirmed(error) {
  return error?.code === 'TRANSCRIPTION_NO_SPEECH' && evidence.has(error.noSpeechEvidence);
}
function outcome(proof) {
  if (!evidence.has(proof) && proof !== 'all-x-videos-verified') throw new Error('Missing no-speech proof');
  return { outcome: 'no_speech', error: {
    code: 'TRANSCRIPTION_NO_SPEECH', stage: proof, message: '已核实无可转写语音', retryable: false,
  } };
}
function providerProof(result,id) {
  if (!id || result?.status !== 'no_speech' || result.transcription || result.providerNoSpeechCode !== '20000003') return {};
  return {error:{code:'TRANSCRIPTION_NO_SPEECH',stage:'doubao-20000003',retryable:false,message:'语音识别服务未检测到可转写语音'}};
}
function confirmedCloud(job) {
  if (job?.status !== 'no_speech' || job.retryable || job.transcription
      || job.error?.code !== 'TRANSCRIPTION_NO_SPEECH' || job.error.retryable !== false) return false;
  if (job.sourceType === 'x_url') return job.error.stage === 'all-x-videos-verified'
    && !!job.content?.markdown && Number.isInteger(job.content.videoCount) && job.content.videoCount > 0
    && job.content.videoCount <= 8 && job.content.noSpeechVideoCount === job.content.videoCount;
  if (job.error.stage === 'doubao-20000003') return !job.content && !!job.providerRequestId
    && job.phase === 'asr' && job.backend === 'doubao' && job.mediaReady === true
    && job.mediaFormat === 'mp3' && Number.isSafeInteger(job.mediaSize) && job.mediaSize > 0;
  return !job.content && evidence.has(job.error.stage);
}
function silentError(proof) {
  return Object.assign(new Error('未检测到可转写语音'), {
    code: 'TRANSCRIPTION_NO_SPEECH', noSpeechEvidence: proof, retryable: false,
  });
}
function emptyError() {
  return Object.assign(new Error('未获得可验证的转写结果'), { code: 'TRANSCRIPTION_EMPTY_OUTPUT' });
}

// Inspect only the box headers needed for a complete, non-fragmented ISO BMFF
// file. A standalone DASH video track is not proof about the original audio.
function inspect(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 32) return null;
    const read = (off, n) => {
      const b = Buffer.alloc(n);
      if (fs.readSync(fd, b, 0, n, off) !== n) throw Error('short read');
      return b;
    };
    let budget = 512;
    const boxes = (start, end) => {
      const list = [];
      for (let i = start; i < end;) {
        if (--budget < 0 || end - i < 8) throw Error('incomplete box');
        const b = read(i, 8), type = b.toString('latin1', 4);
        let size = b.readUInt32BE(0), header = 8;
        if (size === 1) { size = Number(read(i + 8, 8).readBigUInt64BE()); header = 16; }
        if (!Number.isSafeInteger(size) || size < header || size > end - i) throw Error('invalid box');
        list.push({ type, data: i + header, end: i + size });
        i += size;
      }
      return list;
    };
    const root = boxes(0, stat.size);
    const only = (items, type) => {
      const matches = items.filter(x => x.type === type);
      if (matches.length !== 1) throw Error('ambiguous box');
      return matches[0];
    };
    const inside = box => boxes(box.data, box.end);
    const bytes = (box,n) => {
      if (box.end - box.data < n) throw Error('short box');
      return read(box.data,n);
    };
    const ftyp = only(root, 'ftyp');
    if (ftyp.end - ftyp.data > 4096 || /dash|cmf[asv]|msdh|msix/i.test(bytes(ftyp, ftyp.end-ftyp.data).toString('latin1'))
      || !root.some(b => b.type === 'mdat' && b.end > b.data)
      || root.some(b => ['moof','sidx','styp'].includes(b.type))) return null;
    const movie = inside(only(root,'moov'));
    if (movie.some(b => b.type === 'mvex')) return null;
    const tracks = {};
    for (const track of movie.filter(b => b.type === 'trak')) {
      const media = inside(only(inside(track), 'mdia'));
      const kind = bytes(only(media,'hdlr'), 12).toString('latin1', 8, 12);
      if (!['vide','soun'].includes(kind) || tracks[kind]) return null;
      const mdhd = only(media,'mdhd'), long = bytes(mdhd,1)[0] === 1;
      const h = bytes(mdhd,long ? 32 : 20);
      const rate = h.readUInt32BE(long ? 20 : 12);
      const duration = long ? Number(h.readBigUInt64BE(24)) : h.readUInt32BE(16);
      if (h[0]>1 || !rate || !(duration > 0) || !Number.isSafeInteger(duration)) return null;
      const table = inside(only(inside(only(media,'minf')),'stbl'));
      const count = bytes(only(table,'stsz'),12).readUInt32BE(8);
      if (!count) return null;
      tracks[kind] = { count, duration, seconds: duration/rate };
    }
    return tracks.vide ? { ...tracks, size: stat.size, mtime: stat.mtimeMs } : null;
  } finally { fs.closeSync(fd); }
}

async function probe(file, ffmpeg, { signal, standalone = false, markers = false, matchesOriginal = null } = {}) {
  if (!file || !ffmpeg || signal?.aborted || !path.isAbsolute(file)) return '';
  let info;
  try { info = inspect(file); } catch (_) { return ''; }
  if (!info || (!info.soun && !standalone)) return '';
  if (matchesOriginal) {
    try { if (!await matchesOriginal(file) || signal?.aborted) return ''; } catch (_) { return ''; }
  }
  const args = ['-hide_banner','-nostdin','-nostats','-v','error','-xerror','-err_detect','explode',
    '-protocol_whitelist','file,pipe','-f','mov','-i',file,'-map','0:v:0','-fps_mode','passthrough'];
  if (info.soun) args.push('-map','0:a:0','-af',
    'astats=metadata=1:reset=0:measure_perchannel=none:measure_overall=Peak_level+Number_of_samples,ametadata=print:file=-');
  args.push('-progress','pipe:2','-f','null','-');
  return new Promise(resolve => {
    let child, tail='', progress='', stopped=false;
    try { child = spawn(ffmpeg,args,{windowsHide:true,stdio:['ignore','pipe','pipe']}); }
    catch (_) { resolve(''); return; }
    const cancel = () => { stopped=true; try { child.kill(); } catch (_) {} };
    const timer=setTimeout(cancel,120000);
    signal?.addEventListener('abort',cancel,{once:true});
    if (signal?.aborted) cancel();
    child.stdout.on('data', c => { tail=(tail+c.toString('ascii')).slice(-4096); });
    child.stderr.on('data', c => { progress=(progress+c.toString('ascii')).slice(-4096); });
    child.once('error', () => { stopped=true; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
      if (code!==0 || stopped || signal?.aborted || !/progress=end\s*$/.test(progress)) return resolve('');
      const last = (text, re) => Array.from(text.matchAll(re)).at(-1)?.[1];
      const frames=Number(last(progress,/^frame=(\d+)\s*$/gm));
      if (frames!==info.vide.count) return resolve('');
      try {
        const stat=fs.statSync(file);
        if (stat.size!==info.size || stat.mtimeMs!==info.mtime) return resolve('');
      } catch (_) { return resolve(''); }
      if (!info.soun) return resolve('verified-no-audio-track');
      const peak=last(tail,/^lavfi\.astats\.Overall\.Peak_level=([^\s]+)$/gm);
      const samples=Number(last(tail,/^lavfi\.astats\.Overall\.Number_of_samples=([\d.]+)$/gm));
      if (!(samples>0) || Math.abs(samples-info.soun.duration)>2048
        || Math.abs(info.soun.seconds-info.vide.seconds)>0.25) return resolve('');
      if (peak==='-inf') return resolve('verified-silent-audio');
      return resolve(markers && Number.isFinite(Number(peak)) ? 'non-speech-markers' : '');
    });
  });
}

module.exports={providerProof, probe, confirmed, confirmedCloud, outcome, silentError, emptyError, evidence};
