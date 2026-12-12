'use strict';

// A note URL copied from the browser address bar usually has no xsec_token.
// Xiaohongshu's security server answers anonymous requests to those URLs with
// a /404/sec_* page, so they must be treated as a link-level verdict instead
// of being fetched and then sent to the paid cloud fallback lane.

const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function load(name, ...args) {
  if (name === 'obsidian') {
    return {
      Plugin: class {}, PluginSettingTab: class {}, Setting: class {}, Modal: class {},
      Notice: class {}, requestUrl: async () => { throw new Error('Unexpected network'); },
    };
  }
  return originalLoad.call(this, name, ...args);
};
const Plugin = require('../obsidian-plugin/wechat-inbox-sync/main');
Module._load = originalLoad;
const h = Plugin.__test;

// Tokenless long links are not usable share links.
assert.equal(h.isXiaohongshuNoteUrlMissingShareToken('https://www.xiaohongshu.com/explore/6956d7fc0000000022021ad7'), true);
assert.equal(h.isXiaohongshuNoteUrlMissingShareToken('https://www.xiaohongshu.com/discovery/item/6b0874f00000000025009fa6?source=webshare&xsec_source=pc_share'), true);
// A real share link carries the token and must still be fetched normally.
assert.equal(h.isXiaohongshuNoteUrlMissingShareToken('https://www.xiaohongshu.com/explore/6b0874f00000000025009fa6?xsec_token=ABC&xsec_source=pc_share'), false);
assert.equal(h.isXiaohongshuNoteUrlMissingShareToken('https://www.xiaohongshu.com/discovery/item/6a76a732000000003300b1cd?type=video&xsec_token=CBsqly2KM_SDPDUM_xa3Y6tCVX6hr0jZCgqHsT-N_twkI%3D'), false);
// Short links embed the token in the short code and are resolved first.
assert.equal(h.isXiaohongshuNoteUrlMissingShareToken('https://xhslink.com/o/njvosBwD4H0WFic'), false);
// Non-note pages and other hosts are not affected.
assert.equal(h.isXiaohongshuNoteUrlMissingShareToken('https://www.xiaohongshu.com/'), false);
assert.equal(h.isXiaohongshuNoteUrlMissingShareToken('https://www.douyin.com/video/1'), false);

// A share short link that never leaves xhslink, or lands on the generic home
// page, is a dead link: no extraction and no cloud fallback can recover it.
assert.equal(h.isDeadXiaohongshuShortLinkDiagnostic({
  request: { sourceHost: 'xhslink.com', finalHost: 'xhslink.com', pageType: 'unknown', responseStatus: 200 },
  extraction: { bodyCharacterCount: 0, imageCount: 0 },
}), true);
assert.equal(h.isDeadXiaohongshuShortLinkDiagnostic({
  request: { sourceHost: 'xhslink.com', finalHost: 'www.xiaohongshu.com', pageType: 'xiaohongshu-generic-landing', responseStatus: 200 },
  extraction: { bodyCharacterCount: 0, imageCount: 0, genericLanding: true },
}), true);
// A transport failure is not a dead link: the short link was never resolved.
assert.equal(h.isDeadXiaohongshuShortLinkDiagnostic({
  request: { sourceHost: 'xhslink.com', finalHost: 'xhslink.com', pageType: 'transport-failed', responseStatus: 0, requestFailed: true },
  extraction: { bodyCharacterCount: 0, imageCount: 0 },
}), false);
assert.equal(h.isDeadXiaohongshuShortLinkDiagnostic({
  request: { sourceHost: 'xhslink.com', finalHost: 'xhslink.com', pageType: 'unknown', responseStatus: 0, browserTimedOut: true },
  extraction: { bodyCharacterCount: 0, imageCount: 0 },
}), false);
assert.equal(h.isDeadXiaohongshuShortLinkDiagnostic({
  request: { sourceHost: 'xhslink.com', finalHost: 'www.xiaohongshu.com', pageType: 'xiaohongshu-note' },
  extraction: { bodyCharacterCount: 120, imageCount: 3, genericLanding: false },
}), false);
assert.equal(h.isDeadXiaohongshuShortLinkDiagnostic({
  request: { sourceHost: 'www.xiaohongshu.com', finalHost: 'www.xiaohongshu.com', pageType: 'xiaohongshu-note' },
  extraction: { bodyCharacterCount: 0, imageCount: 0 },
}), false);

// A login / app-only shell is access-limited, not dead: the cloud worker on
// another network may still open the note.
assert.equal(h.isDeadXiaohongshuShortLinkDiagnostic({
  request: { sourceHost: 'xhslink.com', finalHost: 'www.xiaohongshu.com', pageType: 'xiaohongshu-generic-landing', responseStatus: 200, loginLanding: true },
  extraction: { bodyCharacterCount: 0, imageCount: 0, genericLanding: true },
}), false);
// Missing or non-numeric response status must not be read as "answered".
assert.equal(h.isDeadXiaohongshuShortLinkDiagnostic({
  request: { sourceHost: 'xhslink.com', finalHost: 'xhslink.com', pageType: 'unexpected-host' },
  extraction: { bodyCharacterCount: 0, imageCount: 0 },
}), false);
assert.equal(h.isDeadXiaohongshuShortLinkDiagnostic({
  request: { sourceHost: 'xhslink.com', finalHost: 'xhslink.com', pageType: 'unknown', responseStatus: 'not-a-number' },
  extraction: { bodyCharacterCount: 0, imageCount: 0 },
}), false);

console.log('plugin-xhs-link-token-verdict.test.js passed');
