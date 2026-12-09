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
  if (String(source.description || '').trim()) return 'image-text';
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
    return Object.assign(new Error(platformTitle || '视频号内容暂不可用。'), {
      code: 'CHANNELS_CONTENT_UNAVAILABLE',
      retryable: false,
      channelsTerminal: true,
    });
  }
  return null;
}

module.exports = {
  getWechatChannelsFeedKind,
  createWechatChannelsFeedKindError,
};
