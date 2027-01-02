/**
 * Public Ripple share landing — GET /r/:id
 *
 * A self-contained HTML page (inline CSS, no external JS) so a shared link
 * unfurls with og: tags and shows a card for people who don't have the app.
 * Privacy rule: anything that isn't a public, live-ish, unflagged Ripple
 * renders the SAME generic "private or unavailable" page — no title, no
 * place, no hint about which gate failed. Invalid ids → same page, 200.
 *
 * Mounted at the app root (server.js, `app.use('/r', apiLimiter, ...)`) —
 * NO auth: the whole point is that a link works for someone without a
 * Syncup account.
 */
const express = require('express');
const mongoose = require('mongoose');
const Ripple = require('../models/Ripple');
const { areaOf } = require('../utils/rippleDto');
const { resolveUploadPath } = require('../utils/safeUploadPath');
const { serveEncryptedFile } = require('../middleware/fileEncryptionMiddleware');

const router = express.Router();

/**
 * Local-upload subdirs a Ripple cover may resolve into. Ripple media are
 * uploaded through /upload/post-media only — anything else is not ours.
 */
const COVER_SUBDIRS = new Set(['post-media']);

/**
 * Stored cover URL → local file. Accepts path-only `/uploads/<dir>/<file>`
 * or an absolute URL whose pathname matches (the upload endpoint stores
 * absolute URLs — the file content is ours regardless of which host label
 * it was saved under). Returns { subdir, filename } or null (then the URL
 * is third-party and gets a 302).
 */
const OUR_UPLOAD_RE = /^(?:https?:\/\/[^/]+)?\/uploads\/([a-z0-9-]+)\/([^/?#]+)$/i;
const parseOwnUpload = (url) => {
  if (typeof url !== 'string') return null;
  const m = OUR_UPLOAD_RE.exec(url.trim());
  if (!m) return null;
  const [, subdir, filename] = m;
  if (!COVER_SUBDIRS.has(subdir)) return null;
  // Upload names are generated hex/timestamps — a '..' or %-encoded byte in
  // the stored name is a traversal attempt, not a real file.
  if (filename.includes('..') || filename.includes('%')) return null;
  if (!resolveUploadPath(subdir, filename)) return null; // traversal/bad name
  return { subdir, filename };
};

/** Escape every interpolated value — the page is only as safe as this. */
const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

/**
 * May this Ripple be shown on a public landing page?
 * Deliberately excludes drafts (never published), removed, and anything
 * under moderation review; cancelled/memory still unfurl — a share link for
 * a past Ripple is a legitimate thing to open.
 */
const isShareable = (ripple) =>
  !!ripple &&
  ripple.visibility === 'public' &&
  !['removed', 'draft'].includes(ripple.lifecycle) &&
  ripple.moderation?.reviewStatus !== 'under_review';

/** First image media url, else first video thumbnail — the og:image. */
const shareImage = (ripple) => {
  const media = Array.isArray(ripple?.media) ? ripple.media : [];
  const image = media.find((m) => m?.type === 'image' && m.url);
  if (image) return image.url;
  const video = media.find((m) => m?.type === 'video' && m.thumbnailUrl);
  return video?.thumbnailUrl || null;
};

/** Turn a stored /uploads path absolute against the request host. */
const absoluteUrl = (req, url) => {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  const base = `${req.protocol}://${req.get('host') || ''}`;
  return `${base}${url.startsWith('/') ? '' : '/'}${url}`;
};

const PAGE_CSS = `
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    background: linear-gradient(#FBF3EF, #EFF1EA 40%, #E4E9DA); color: #1A1617; min-height: 100vh;
    display: flex; align-items: center; justify-content: center; padding: 24px;
  }
  .card {
    max-width: 420px; width: 100%; background: #FFFFFF; border-radius: 28px; overflow: hidden;
    box-shadow: 0 14px 40px rgba(42, 47, 32, 0.16);
  }
  .cover { width: 100%; aspect-ratio: 16/10; object-fit: cover; display: block; background: #E3E6DC; }
  .body { padding: 26px; }
  .eyebrow { font-size: 14px; font-weight: 700; color: #86162F; margin-bottom: 8px; }
  h1 { font-size: 23px; line-height: 1.25; margin-bottom: 8px; }
  .place { font-size: 15px; line-height: 1.5; color: #63645C; margin-bottom: 14px; }
  .cta {
    display: block; text-align: center; text-decoration: none; margin-top: 22px;
    background: linear-gradient(135deg, #A8324A, #6E1229); color: #FFFFFF;
    font-weight: 700; font-size: 16px; padding: 15px 20px; border-radius: 999px;
  }
  .sub { font-size: 13px; line-height: 1.5; color: #63645C; text-align: center; margin-top: 14px; }
`;

const genericPage = (id) => `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ripple — Syncup Open Network</title>
<meta property="og:title" content="Ripple on Syncup Open Network">
<meta property="og:description" content="Shared intentions, anchored to places.">
<style>${PAGE_CSS}</style>
</head><body>
<div class="card"><div class="body">
<p class="eyebrow">Syncup Open Network</p>
<h1>This Ripple is private or no longer available</h1>
<p class="place">If you have the app installed, try opening it there.</p>
<a class="cta" href="syncup://ripple/${escapeHtml(id)}">Open in Syncup</a>
<p class="sub">Open Network — shared intentions, anchored to places</p>
</div></div>
</body></html>`;

const ripplePage = (req, ripple) => {
  const id = String(ripple._id);
  const title = ripple.title || 'Ripple';
  const place = areaOf(ripple.place) || 'Open Network'; // this page is public
  const description = `${place} · on Syncup Open Network`;
  // The cover must be fetchable WITHOUT media-auth — /uploads is gated by
  // requireMediaAccess. Route it through /r/:id/cover, which serves the file
  // after the same shareable-check as this page.
  const base = `${req.protocol}://${req.get('host') || ''}`;
  const pageUrl = `${base}/r/${id}`;
  const image = shareImage(ripple) ? `${pageUrl}/cover` : null;
  const host = ripple.hostName ? `Hosted by ${ripple.hostName}` : null;

  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Syncup Open Network</title>
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${escapeHtml(pageUrl)}">
${image ? `<meta property="og:image" content="${escapeHtml(image)}">` : ''}
<meta name="twitter:card" content="summary_large_image">
${image ? `<meta name="twitter:image" content="${escapeHtml(image)}">` : ''}
<meta property="og:type" content="website">
<style>${PAGE_CSS}</style>
</head><body>
<div class="card">
${image ? `<img class="cover" src="${escapeHtml(image)}" alt="">` : ''}
<div class="body">
<p class="eyebrow">Syncup Open Network</p>
<h1>${escapeHtml(title)}</h1>
<p class="place">${escapeHtml(description)}</p>
${host ? `<p class="place">${escapeHtml(host)}</p>` : ''}
<a class="cta" href="syncup://ripple/${escapeHtml(id)}">Open in Syncup</a>
<p class="sub">Open Network — shared intentions, anchored to places</p>
</div></div>
</body></html>`;
};

// @route GET /r/:id — no auth; a share link must unfurl for anyone.
router.get('/:id', async (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(200).type('html').send(genericPage(req.params.id));
    }
    const ripple = await Ripple.findById(req.params.id)
      .select('title place media visibility lifecycle moderation hostName')
      .lean();
    if (!isShareable(ripple)) {
      return res.status(200).type('html').send(genericPage(req.params.id));
    }
    return res.status(200).type('html').send(ripplePage(req, ripple));
  } catch (e) {
    // A landing page must never 500 for a crawler — fall back to generic.
    return res.status(200).type('html').send(genericPage(req.params.id));
  }
});

// @route GET /r/:id/cover — no auth; the public cover for a shareable Ripple.
// /uploads is behind requireMediaAccess, which browsers/crawlers don't have —
// this is the media-auth-free surface for the SAME bytes, gated by the exact
// same shareable-check as the landing page.
router.get('/:id/cover', async (req, res) => {
  const notFound = () => res.status(404).json({ success: false, message: 'Not found' });
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return notFound();
    const ripple = await Ripple.findById(req.params.id)
      .select('title place media visibility lifecycle moderation hostName')
      .lean();
    if (!isShareable(ripple)) return notFound();
    const cover = shareImage(ripple);
    if (!cover) return notFound();

    const local = parseOwnUpload(cover);
    if (!local) {
      // An /uploads/-shaped URL that failed the strict parse (bad subdir,
      // traversal) is NOT ours to hand back — 404, never redirect into it.
      let pathname = cover;
      try { pathname = new URL(cover.trim()).pathname; } catch {}
      if (pathname.startsWith('/uploads/')) return notFound();
      // Third-party absolute URL — redirect rather than proxy.
      if (/^https?:\/\//i.test(cover.trim())) {
        return res.redirect(302, cover.trim());
      }
      return notFound();
    }

    const filePath = resolveUploadPath(local.subdir, local.filename);
    if (!filePath) return notFound();

    res.set('Cache-Control', 'public, max-age=300');
    // serveEncryptedFile decrypts at-rest-encrypted post-media and falls back
    // to plaintext when there's no metadata — same path /uploads uses.
    return serveEncryptedFile(filePath, res);
  } catch (e) {
    return notFound();
  }
});

router._internal = { escapeHtml, isShareable, shareImage, absoluteUrl, PAGE_CSS };

module.exports = router;
