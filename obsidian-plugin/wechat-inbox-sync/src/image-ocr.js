'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_IMAGES = 30;
const MAX_REMOTE_BYTES = 5 * 1024 * 1024;
const MAX_LOCAL_BYTES = 20 * 1024 * 1024;

function enabled(settings) {
  return settings?.xiaohongshuImageOcrEnabled === true
    && settings.xiaohongshuImageOcrConsentVersion === 1;
}

function imageFormat(bytes) {
  if (bytes.length < 12) return '';
  const header = bytes.toString('latin1', 0, 12);
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (header.startsWith('\xff\xd8\xff')) return 'jpg';
  if (/^GIF8[79]a/.test(header)) return 'gif';
  if (header.startsWith('RIFF') && header.endsWith('WEBP')) return 'webp';
  if (header.startsWith('BM')) return 'bmp';
  if (/^ftyp(?:heic|heix|hevc|hevx|mif1|avif)$/.test(header.slice(4))) return 'heif';
  return '';
}

function renderText(results, multiple) {
  const sections = [];
  let previous = [];
  for (const item of results) {
    if (item.status !== 'ok' || !item.text) continue;
    const lines = item.text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    // Repeated boundaries in consecutive screenshots should only appear once.
    let overlap = Math.min(previous.length, lines.length, 8);
    while (overlap && !previous.slice(-overlap).every((line, i) => line === lines[i])) overlap--;
    previous = lines;
    // OCR text is untrusted. Keep it readable without activating embeds,
    // HTML comments, note markers or markdown links in the vault.
    const text = lines.slice(overlap).map(line => line.replace(/&/g, '&amp;')
      .replace(/</g, '&lt;').replace(/([\\[\]!\x60*_~|])/g, '\\$1')
      .replace(/^([#>+\-=])/g, '\\$1')).join('  \n');
    if (text) sections.push(multiple ? '### 第 ' + item.index + ' 张\n\n' + text : text);
  }
  return sections.length ? '## 图片文字\n\n' + sections.join('\n\n') : '';
}

// The inputs live only in the current write. Neither the byte buffers nor
// the resulting text are added to the source record or AI metadata request.
async function recognizePictures(plugin, pictures, signal) {
  if (!pictures?.length || !enabled(plugin.settings) || signal?.aborted) return '';
  let dir;
  try {
    if (!await plugin.hasProFeatureAccess()) return '';
    await plugin.ensureLocalComponentReadyForUse('图片 OCR', {
      reason: 'first-use', requireAsr: false, requireOcr: true,
    });
    if (!enabled(plugin.settings) || signal?.aborted) return '';
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-inbox-pictures-'));
    const entries = [], seen = new Set();
    const deadline = Date.now() + 90000;
    for (const [position, picture] of pictures.slice(0, MAX_IMAGES).entries()) {
      if (signal?.aborted || !enabled(plugin.settings)) return '';
      try {
        // The source branch supplies the platform validator. Never derive
        // a URL from note text, cover images, or a generic record field.
        const { platform, url, allowUrl } = picture;
        if (platform !== 'upload' && !allowUrl?.(url)) continue;
        let bytes = picture.buffer;
        if (!bytes && !picture.attempted && allowUrl) {
          picture.attempted = true;
          const remaining = deadline - Date.now();
          if (remaining <= 0) continue;
          // No session, cookies, referer, or Xiaohongshu headers.
          bytes = Buffer.from(await plugin.downloadArrayBuffer(url, {}, {
            signal, maxBytes: MAX_REMOTE_BYTES, totalTimeoutMs: Math.min(12000, remaining),
            allowRedirect: allowUrl,
          }));
        }
        if (!bytes || bytes.length > (platform === 'upload' ? MAX_LOCAL_BYTES : MAX_REMOTE_BYTES)) continue;
        const ext = imageFormat(bytes);
        if (!ext) continue;
        const hash = crypto.createHash('sha256').update(bytes).digest('hex');
        if (seen.has(hash)) continue;
        const index = position + 1, id = 'image-' + index;
        const imagePath = path.join(dir, id + '.' + ext);
        fs.writeFileSync(imagePath, bytes);
        seen.add(hash);
        entries.push({ id, index, imagePath });
      } catch (_) {
        // A failed download or temporary write must not discard other pictures.
      }
    }
    if (!entries.length || signal?.aborted || !enabled(plugin.settings)) return '';
    const results = await plugin.runLocalImageOcrBatch(entries);
    if (!enabled(plugin.settings) || signal?.aborted || results.length !== entries.length
      || !results.every((item, i) => item.id === entries[i].id && item.index === entries[i].index)) return '';
    return renderText(results, pictures.length > 1);
  } catch (_) {
    // The original record and attachment must remain deliverable.
    return '';
  } finally {
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* Best effort. */ }
    }
  }
}

module.exports = { enabled, recognizePictures, MAX_REMOTE_BYTES, MAX_LOCAL_BYTES };
