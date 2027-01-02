/**
 * GET /m/:token: what an invitation to a meetup shows in a browser. WhatsApp and SMS don't make syncup:// links tappable, so an
 * invitation is a web address with a button. The token is the key: whoever has the link may join anyway. The page shows the
 * place and who invites, never where somebody is.
 */
const express = require('express');
const Meetup = require('../models/Meetup');
const { _internal: { escapeHtml, PAGE_CSS } } = require('./rippleShareRoutes');

const router = express.Router();

router.get('/:token', async (req, res) => {
  const { token } = req.params;
  const meetup = /^[\w-]{8,64}$/.test(token)
    ? await Meetup.findOne({ inviteToken: token, status: 'active', expiresAt: { $gt: new Date() } }).select('hostName destination').lean().catch(() => null)
    : null;
  const title = meetup ? `Meet at ${meetup.destination.name}` : 'This meetup is over';
  const detail = meetup ? `${(meetup.hostName || 'A friend').split(' ')[0]} invites you on Syncup` : 'Ask for a new link, or start a meetup of your own in Syncup.';
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' }).type('html').send(`<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(detail)}">
<style>${PAGE_CSS}</style>
</head><body>
<div class="card"><div class="body">
<p class="eyebrow">Syncup</p>
<h1>${escapeHtml(title)}</h1>
${meetup?.destination.address ? `<p class="place">${escapeHtml(meetup.destination.address)}</p>` : ''}
<p class="place">${escapeHtml(detail)}</p>
${meetup ? `<p class="place">When you join, everybody in the meetup sees where the others are, until it ends or you leave.</p>
<a class="cta" href="syncup://meetup/${escapeHtml(token)}">Open in Syncup</a>
<p class="sub">Nothing happens? Install Syncup on this phone first, sign in, and tap the link again.</p>` : ''}
</div></div>
</body></html>`);
});

module.exports = router;
