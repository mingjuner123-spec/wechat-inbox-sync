'use strict';

// The public Channels feed answer already tells us what this link is. Classify
// it before touching media so an image-text post is never mistaken for a video
// and a platform refusal is never retried as a network failure.
function getWechatChannelsFeedKind(feed = {}) {
  const source = feed && typeof feed === 'object' ? feed : {};
  const messageType = Number(source.errMsgType || 0) || 0;
  if (messageType === 3) return 'privacy';
  if (messageType === 1) return 'violation';
  if (messageType !== 0) return 'unavailable';
  if (String(source.videoUrl || '').trim()
    || (Array.isArray(source.mediaUrls) && source.mediaUrls.length > 0)) return 'video';
  // Only an explicit picture list proves an image-text post. A video whose
  // public preview hides its media also returns a description with no media,
  // so a description alone must never be classified as image-text.
  if (Number(source.imageCount || 0) > 0) return 'image-text';
  return 'empty';
}

function createWechatChannelsFeedKindError(kind, feed = {}) {
  const source = feed && typeof feed === 'object' ? feed : {};
  const platformTitle = String(source.errMsgTitle || source.errMsgContent || '').trim();
  if (kind === 'privacy') {
    return Object.assign(new Error('作者设置了隐私，暂时无法查看这条内容。'), {
      code: 'CHANNELS_PRIVACY_RESTRICTED',
      retryable: false,
      channelsTerminal: true,
    });
  }
  if (kind === 'violation') {
    return Object.assign(new Error('该内容因违规无法播放。'), {
      code: 'CHANNELS_CONTENT_VIOLATION',
      retryable: false,
      channelsTerminal: true,
    });
  }
  if (kind === 'image-text') {
    return Object.assign(new Error('暂不支持视频号图文内容；请改用视频或其他方式收集。'), {
      code: 'CHANNELS_IMAGE_TEXT_UNSUPPORTED',
      retryable: false,
      channelsTerminal: true,
    });
  }
  // An empty probe is not proof of a terminal platform verdict: the public
  // endpoint can answer without fields during a transient outage. Fall through
  // to the existing media path instead of turning it into a new failure mode.
  if (kind === 'unavailable') {
    return Object.assign(new Error('平台返回：此内容暂时无法播放（可能已删除、失效或当前不可见）。'), {
      code: 'CHANNELS_CONTENT_UNAVAILABLE',
      retryable: false,
      channelsTerminal: true,
    });
  }
  return null;
}

// Feed probing and media preparation are our own service path. When either
// fails (5xx, timeout, network error) the content itself was never inspected,
// so the result must not be reported as a content or parsing failure.
function createWechatChannelsServiceUnavailableError() {
  return Object.assign(new Error('视频号内容解析服务暂不可用，未能取得内容。'), {
    code: 'CHANNELS_SERVICE_UNAVAILABLE',
    retryable: true,
    channelsTerminal: true,
  });
}

// The resolver reports a platform verdict in the HTTP error body. Keeping that
// code is the difference between the user seeing "图文不支持" and a generic
// "内容解析失败", so an explicit verdict must never be re-shaped downstream.
const WECHAT_CHANNELS_FEED_KIND_BY_CODE = Object.freeze({
  CHANNELS_PRIVACY_RESTRICTED: 'privacy',
  CHANNELS_CONTENT_VIOLATION: 'violation',
  CHANNELS_CONTENT_UNAVAILABLE: 'unavailable',
  CHANNELS_IMAGE_TEXT_UNSUPPORTED: 'image-text',
});

function getWechatChannelsFeedKindForErrorCode(code) {
  const normalized = String(code || '').trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(WECHAT_CHANNELS_FEED_KIND_BY_CODE, normalized)
    ? WECHAT_CHANNELS_FEED_KIND_BY_CODE[normalized]
    : '';
}

module.exports = {
  getWechatChannelsFeedKind,
  createWechatChannelsFeedKindError,
  createWechatChannelsServiceUnavailableError,
  getWechatChannelsFeedKindForErrorCode,
};
