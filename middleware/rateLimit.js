const rateLimit = require('express-rate-limit');
const { MemoryStore } = require('express-rate-limit');
const { clientIp } = require('../utils/clientIp');
const config = require('../config');

// Rate limits for the public surface.
//
// This is the highest-value piece of the anti-spam work because it is the only part
// that caps abuse we haven't specifically thought about. A captcha, a blocklist and a
// honeypot each stop a known technique; a request ceiling stops volume regardless of
// technique, including on endpoints nobody remembered were public.
//
// Keyed on utils/clientIp rather than the default, so the limiters and the IP blocklist
// agree on who a visitor is. The default key generator uses req.ip, which is the same
// value while `trust proxy` is set — going through one function means it stays the same
// if that ever changes. Note the caveat in utils/clientIp.js: the leftmost
// X-Forwarded-For entry is ultimately client-settable, so a determined caller can move
// between buckets. That degrades this to a cost rather than a wall, which is why the
// captcha and honeypot sit alongside it.
//
// In-memory store, so counters are per-instance and reset on deploy. With maxScale 2
// the real ceiling is up to double the numbers below. That is fine for the volumes here
// and avoids giving the DB a write on every request; if it ever needs to be exact, the
// store becomes Postgres.

function keyGenerator(req) {
  return clientIp(req) || 'unknown';
}

// /api/ answers JSON (there's a JSON error handler ahead of the HTML one in
// routes/index.js), everything else is a form post from a browser and gets a page.
function tooMany(req, res) {
  const retryAfterMins = Math.ceil((res.getHeader('Retry-After') || 900) / 60);
  if (req.path.startsWith('/api/')) {
    return res.status(429).json({ error: 'Too many requests. Try again shortly.' });
  }
  return res.status(429).render('429-error', {
    static_path: '/static',
    pageTitle: 'Too many requests',
    pageDescription: 'Please wait a little before trying again',
    retryAfterMins,
    canonical: undefined,
  });
}

const base = {
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator,
  handler: tooMany,
};

// Each limiter gets its own store, kept here so tests can clear the counters between
// cases. Without that, an existing suite that posts a scorecard twenty times starts
// getting 429s from a limiter it isn't testing — which is the limiter working, but it
// makes unrelated failures look like regressions.
const stores = [];
function makeLimiter(options) {
  const store = new MemoryStore();
  stores.push(store);
  return rateLimit({ ...base, ...options, store });
}

function resetRateLimits() {
  for (const store of stores) {
    if (typeof store.resetAll === 'function') store.resetAll();
  }
}

// Anything that sends an email or writes a row from an unauthenticated request.
// Deliberately tight: a captain submits a scorecard once a week, and a visitor asks for
// one reminder. Ten an hour is far above legitimate use and far below useful abuse.
const publicFormLimiter = makeLimiter({
  windowMs: 60 * 60 * 1000,
  limit: 10,
});

// The push subscription API (/api/push/*). Not publicFormLimiter: /notifications looks up the
// browser's subscription on every visit, and a club's members turning notifications on
// together in a sports hall share one address. Each call writes or reads one small row.
const pushLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 60,
});

// The contact form specifically — the one with a human writing prose, and the one that
// has been attracting spam.
const contactLimiter = makeLimiter({
  windowMs: 60 * 60 * 1000,
  limit: 5,
});

// SNS delivers in bursts and retries, and messages are signature-checked before this
// matters, so this is a backstop against a flood rather than a behaviour limit.
const webhookLimiter = makeLimiter({
  windowMs: 5 * 60 * 1000,
  limit: 120,
});

// GET /scorecard-photo/:id — the only read path for a scorecard photo (HARD-02b).
//
// Its own limiter, and not publicFormLimiter, because that one is ten an hour: a
// confirmation page reloaded a few times would lock the captain out of their own photo.
// But it cannot go unlimited either, unlike every other GET on the site — this one
// streams bytes out of S3, so a caller working through the sitewide 600-per-15-minutes
// budget is buying us egress rather than page renders. Generous enough that a human
// reading a confirmation email never meets it.
const mediaLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 120,
});

// CSP violation reports (see utils/securityHeaders.js). Its own limiter rather than the
// sitewide one because it is mounted above globalLimiter in app.js: a browser fires one
// report per blocked subresource, so a single page load under a bad policy can be a
// dozen hits, and counting those against the visitor's sitewide budget would rate-limit
// the pages they were actually trying to read. Generous — the reports are the point —
// but not unbounded, since the endpoint is unauthenticated by necessity.
const cspReportLimiter = makeLimiter({
  windowMs: 5 * 60 * 1000,
  limit: 300,
});

// Browser error reports (utils/clientErrors.js), above globalLimiter for the same reason.
// monitoring.js sends at most ten a page load, so this is several broken pages' worth.
const clientErrorLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 100,
});

// GET /api/live-scorecard/:id/state — the live scorecard's poll. Its own limiter, mounted
// above globalLimiter in app.js, because the people polling it are all in one sports hall:
// a dozen phones on the club's wifi share one public IP, and at one poll each every five
// seconds they spend the sitewide 600 per quarter hour in about four minutes — after which
// every page on the site is a 429 for the whole team. Sized for twenty phones polling
// continuously; an unchanged poll is a 204 and one indexed read.
const livePollLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 4000,
});

// Sitewide backstop. Generous enough that no real visitor meets it — a page with images
// and scripts is one request here (static assets are mounted before the router), and
// crawlers stay well under it.
// Never rate-limit the crawl surface: a 429 to Googlebot on the sitemap costs
// indexing, and these are cheap GETs. Exported so it can be tested directly —
// express-rate-limit doesn't expose the option back off the middleware it returns.
function skipCrawlSurface(req) {
  return req.method === 'GET'
    && (req.path === '/sitemap.xml' || req.path === '/robots.txt');
}

// The sitewide backstop: 600 requests per quarter hour from one IP.
//
// Overridable ONLY so the browser suite can raise it for its own dev server. That suite
// drives a real browser through 71 specs from a single address, and at 600 it exhausts
// the budget partway through — after which every page is a 429 that renders without the
// elements the tests are looking for, so the failures name a missing locator and say
// nothing about a rate limit. It has happened twice: once when the limiter sat above the
// static handlers and one page view cost a dozen requests, and again here simply because
// the suite grew from 44 specs to 71.
//
// Production never sets it, so production gets 600.
const globalLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: config.GLOBAL_RATE_LIMIT,
  skip: skipCrawlSurface,
});

module.exports = {
  publicFormLimiter,
  pushLimiter,
  contactLimiter,
  webhookLimiter,
  mediaLimiter,
  cspReportLimiter,
  clientErrorLimiter,
  livePollLimiter,
  globalLimiter,
  keyGenerator,
  skipCrawlSurface,
  resetRateLimits,
};
