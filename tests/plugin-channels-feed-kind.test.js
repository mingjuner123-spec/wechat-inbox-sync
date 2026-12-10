'use strict';

const assert = require('node:assert');
const {
  getWechatChannelsFeedKind,
  createWechatChannelsFeedKindError,
  createWechatChannelsServiceUnavailableError,
  getWechatChannelsFeedKindForErrorCode,
} = require('../obsidian-plugin/wechat-inbox-sync/src/channels-feed-kind-utils');

assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 3 }), 'privacy');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 1 }), 'violation');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 2 }), 'unavailable');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 0, videoUrl: 'https://finder.video.qq.com/x' }), 'video');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 0, mediaUrls: ['https://finder.video.qq.com/x'] }), 'video');
// A description-only feed can be a video whose public preview hides its media.
// Only an explicit picture list proves an image-text post.
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 0, description: '文字内容' }), 'empty');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 0, description: '文字内容', imageCount: 0 }), 'empty');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 0, description: '文字内容', imageCount: 2 }), 'image-text');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 0 }), 'empty');

const privacy = createWechatChannelsFeedKindError('privacy', { errMsgTitle: '根据作者隐私设置，暂时无法查看此内容' });
assert.strictEqual(privacy.code, 'CHANNELS_PRIVACY_RESTRICTED');
assert.strictEqual(privacy.retryable, false);
assert.strictEqual(privacy.channelsTerminal, true);
assert.match(privacy.message, /隐私/);

const violation = createWechatChannelsFeedKindError('violation', { errMsgTitle: '视频因违规无法播放' });
assert.strictEqual(violation.code, 'CHANNELS_CONTENT_VIOLATION');
assert.strictEqual(violation.retryable, false);
assert.match(violation.message, /违规/);

const imageText = createWechatChannelsFeedKindError('image-text', { description: '文字内容' });
assert.strictEqual(imageText.code, 'CHANNELS_IMAGE_TEXT_UNSUPPORTED');
assert.strictEqual(imageText.retryable, false);
assert.match(imageText.message, /暂不支持视频号图文/);

const unavailable = createWechatChannelsFeedKindError('unavailable', { errMsgTitle: '内容暂不可用' });
assert.strictEqual(unavailable.code, 'CHANNELS_CONTENT_UNAVAILABLE');
assert.strictEqual(unavailable.message, '平台返回：此内容暂时无法播放（可能已删除、失效或当前不可见）。');

const serviceUnavailable = createWechatChannelsServiceUnavailableError();
assert.strictEqual(serviceUnavailable.code, 'CHANNELS_SERVICE_UNAVAILABLE');
assert.strictEqual(serviceUnavailable.retryable, true);
assert.match(serviceUnavailable.message, /内容解析服务暂不可用/);

assert.strictEqual(createWechatChannelsFeedKindError('video', {}), null);
assert.strictEqual(createWechatChannelsFeedKindError('empty', {}), null);

// A platform verdict reported by the resolver in an HTTP error body must be
// mapped back to its terminal kind instead of collapsing into a generic code.
assert.strictEqual(getWechatChannelsFeedKindForErrorCode('CHANNELS_IMAGE_TEXT_UNSUPPORTED'), 'image-text');
assert.strictEqual(getWechatChannelsFeedKindForErrorCode('channels_image_text_unsupported'), 'image-text');
assert.strictEqual(getWechatChannelsFeedKindForErrorCode('CHANNELS_PRIVACY_RESTRICTED'), 'privacy');
assert.strictEqual(getWechatChannelsFeedKindForErrorCode('CHANNELS_CONTENT_VIOLATION'), 'violation');
assert.strictEqual(getWechatChannelsFeedKindForErrorCode('CHANNELS_CONTENT_UNAVAILABLE'), 'unavailable');
assert.strictEqual(getWechatChannelsFeedKindForErrorCode('CHANNELS_SERVICE_UNAVAILABLE'), '');
assert.strictEqual(getWechatChannelsFeedKindForErrorCode('MEDIA_PREPARE_EMPTY'), '');
assert.strictEqual(getWechatChannelsFeedKindForErrorCode(''), '');
assert.strictEqual(getWechatChannelsFeedKindForErrorCode(undefined), '');

console.log('plugin channels feed kind tests passed');
