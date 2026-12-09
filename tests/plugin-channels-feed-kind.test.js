'use strict';

const assert = require('node:assert');
const {
  getWechatChannelsFeedKind,
  createWechatChannelsFeedKindError,
} = require('../obsidian-plugin/wechat-inbox-sync/src/channels-feed-kind-utils');

assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 3 }), 'privacy');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 1 }), 'violation');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 2 }), 'unavailable');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 0, videoUrl: 'https://finder.video.qq.com/x' }), 'video');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 0, mediaUrls: ['https://finder.video.qq.com/x'] }), 'video');
assert.strictEqual(getWechatChannelsFeedKind({ errMsgType: 0, description: '文字内容' }), 'image-text');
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
assert.strictEqual(unavailable.message, '内容暂不可用');

assert.strictEqual(createWechatChannelsFeedKindError('video', {}), null);
assert.strictEqual(createWechatChannelsFeedKindError('empty', {}), null);

console.log('plugin channels feed kind tests passed');
