'use strict';

// This is a document-only exception for an official region redirect. It does
// not add a cookie origin, browser session, user input source, or media host.
function noteUrl(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
    const match = u.pathname.match(/^\/(?:explore|discovery\/item)\/([a-f0-9]{24})\/?$/i);
    return match ? { url: u, id: match[1].toLowerCase() } : null;
  } catch (_) { return null; }
}

function createOperatorNoteRedirectPolicy(source, { trustedTransport, trustedCookie, noteId }) {
  let identity = trustedCookie(source) ? noteUrl(source) : null;
  const regional = new Set();
  function allow(next, previous) {
    const from = noteUrl(previous), to = noteUrl(next);
    if (!identity && from && trustedCookie(previous)) identity = from;
    if (trustedTransport(next)) {
      const officialId = trustedCookie(next) ? String(noteId(next) || '').toLowerCase() : '';
      if (identity && officialId && officialId !== identity.id) return false;
      // Once the region surface was entered, do not restart identity discovery
      // through a shortlink, login page, query alias or another note.
      if (regional.size && (!to || !trustedCookie(next) || to.id !== identity.id)) return false;
      if (to && trustedCookie(next) && !identity) identity = to;
      return true;
    }
    if (!to || to.url.hostname !== 'www.rednote.com' || !identity || to.id !== identity.id) return false;
    if (!from || from.id !== identity.id || !(trustedCookie(previous) || regional.has(from.url.href))) return false;
    regional.add(to.url.href);
    return true;
  }
  function identityUrl(value) {
    const parsed = noteUrl(value);
    if (parsed && regional.has(parsed.url.href) && identity && parsed.id === identity.id) return identity.url.href;
    return trustedTransport(value) ? (identity ? identity.url.href : value) : '';
  }
  return { allow, identityUrl, isRegional: value => regional.has(String(value)), regionalSeen: () => regional.size > 0 };
}
module.exports = { createOperatorNoteRedirectPolicy };
