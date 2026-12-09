// POST /client-error: browser errors, reported by static/beta/js/monitoring.js and
// written to Cloud Logging. Replaced Sentry's browser SDK in Dec 2026 (REARCH-07).
//
// Why our own: in the 90 days before, the browser SDK caught 3 issues, one event each,
// while costing every logged-in page 33 KB gzipped and four CSP allowances. And it loaded
// deferred, so it missed anything that failed while the page was loading; monitoring.js
// is in <head> and listens from the start.
//
// Logged at WARNING, not ERROR, like /csp-report: a browser error is as likely to be an
// extension's or an old phone's as ours, and at ERROR it would sit among the server's own
// failures in every `severity>=ERROR` search. Search for them with
//   jsonPayload.message:"client-error"
//
// Mounted in app.js above the session middleware and globalLimiter, so there is no
// req.user here: the account id is the one the header rendered into the page, which makes
// it a label, not an identity. Everything in the body is the visitor's to write, so every
// field is capped and stripped of control characters before it reaches a log line.

const log = require('./log');

const MAX_FIELD = 500;
const MAX_STACK_LINES = 20;

// A newline in a logged value would forge a line of its own in a terminal.
/** @param {unknown} value @param {number} [max] */
function logSafe(value, max = MAX_FIELD) {
  if (typeof value !== 'string' || value === '') return undefined;
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max);
}

// Draft confirmation links carry their token as `?t=` (utils/scorecardLinks.js), and an
// inline script's frames are named by the page's full URL. So no query string or fragment
// survives: not in the page, not in the source, not in any stack frame.
/** @param {string | undefined} value */
// A frame ends `…/page?t=abc:12:34`, so a trailing line:column is kept.
function withoutQuery(value) {
  if (!value) return value;
  return value.replace(/[?#][^\s)]*/g, (run) => {
    const position = run.match(/(?::\d+){1,2}$/);
    return position ? position[0] : '';
  });
}

// chrome-extension:, moz-extension:, safari-web-extension: and the rest are injected
// scripts, not ours (same list as /csp-report's).
const EXTENSION = /^(?:(?:chrome|moz|safari|safari-web|ms-browser)-extension|webkit-masked-url):/i;

const KINDS = new Set(['error', 'rejection', 'console']);

/**
 * The log fields for one report, or null if there is nothing worth logging.
 * @param {any} body
 * @param {string | undefined} userAgent
 */
function describe(body, userAgent) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const message = logSafe(body.message);
  if (!message) return null;
  const source = withoutQuery(logSafe(body.source));
  if (source && EXTENSION.test(source)) return null;
  const stack = typeof body.stack === 'string'
    ? body.stack.split('\n').slice(0, MAX_STACK_LINES)
        .map((line) => withoutQuery(logSafe(line.trim(), 300)))
        .filter(Boolean)
    : undefined;
  return {
    kind: KINDS.has(body.kind) ? body.kind : 'error',
    message: withoutQuery(message),
    source,
    line: Number.isInteger(body.line) ? body.line : undefined,
    column: Number.isInteger(body.column) ? body.column : undefined,
    stack: stack && stack.length ? stack : undefined,
    page: withoutQuery(logSafe(body.page, 300)),
    environment: logSafe(body.environment, 40),
    account: logSafe(body.account, 100),
    userAgent: logSafe(userAgent, 300),
  };
}

/** @type {import('express').RequestHandler} */
function handler(req, res) {
  // Answer first and unconditionally, as /csp-report does: there is nothing for the
  // browser to do with the answer, and a collector that can 4xx is a probe.
  res.status(204).end();
  const report = describe(req.body, req.get('user-agent'));
  if (!report) return;
  log.warn({ clientError: report }, 'client-error: ' + report.message.slice(0, 200));
}

module.exports = { handler, describe, withoutQuery };
