// The browser error reporter in static/beta/js/monitoring.js: what it sends to
// POST /client-error, and the guard that keeps it to pages we are actually serving.
// It replaced Sentry's browser SDK in Dec 2026 (REARCH-07); the collector's side is
// tested in __tests__/integration/client-error.test.js.
//
// `views/header.ejs` decides at RENDER time, from NODE_ENV/K_SERVICE, whether the page
// reports at all. That keeps localhost and the Playwright suite out. What it cannot do is
// keep a *production* render from being saved and reopened somewhere else: the saved HTML
// carries the config block, the account id with it, and goes on reporting as
// `environment: production` for as long as the file exists.
//
// 14 Sep 2026, issue JAVASCRIPT-1VF: a saved copy of `/email-scorecard` — a `secured`
// page, so whoever saved it was logged in — opened off a Windows network share at
// `file://server/Data/.../stockport-badminton.co.uk/email-scorecard.html` and reported
// `ReferenceError: $ is not defined`, because jQuery cannot load over `file://`. Nothing
// was wrong with the site. The "user" was a file path.
//
// These run the code WE SHIP (static/beta/js/monitoring.js, with the config the header
// renders) rather than a copy of it written here: a test that restates the logic can
// only ever agree with itself.

const { renderHeader, configBlock, runMonitoring, MONITORING } = require('../helpers/monitoring');

const USER = { user_id: 'auth0|test' };
const SITE = { protocol: 'https:', hostname: 'stockport-badminton.co.uk', pathname: '/results' };

function servedByUs(html, location) {
  return runMonitoring(html, location).window.sblServedByUs;
}

// An uncaught error as the browser dispatches it to window's 'error' listeners.
function errorEvent(message, filename = 'https://stockport-badminton.co.uk/static/beta/js/x.js', line = 12) {
  const error = new Error(message);
  error.stack = `Error: ${message}\n    at f (${filename}:${line}:3)`;
  return { message: 'Uncaught Error: ' + message, filename, lineno: line, colno: 3, error };
}

describe('the browser error reporter', () => {
  const html = renderHeader({ NODE_ENV: 'production' }, USER);

  it('sends an uncaught error to /client-error, with the page and the account', () => {
    const b = runMonitoring(html, SITE);
    b.fire('error', errorEvent('boom'));
    expect(b.beacons).toHaveLength(1);
    expect(b.beacons[0].url).toBe('/client-error');
    expect(b.beacons[0].body).toMatchObject({
      kind: 'error',
      message: 'Uncaught Error: boom',
      source: 'https://stockport-badminton.co.uk/static/beta/js/x.js',
      line: 12,
      column: 3,
      page: '/results',
      environment: 'production',
      account: 'auth0|test',
    });
    expect(b.beacons[0].body.stack).toContain('at f (');
  });

  it('sends an unhandled rejection', () => {
    const b = runMonitoring(html, SITE);
    b.fire('unhandledrejection', { reason: new Error('fetch went wrong') });
    b.fire('unhandledrejection', { reason: 'a bare string' });
    expect(b.beacons.map((x) => [x.body.kind, x.body.message])).toEqual([
      ['rejection', 'fetch went wrong'],
      ['rejection', 'a bare string'],
    ]);
  });

  // The scorecard wizard reports a photo that could not be stored with console.error
  // (views/index-scorecard.ejs), which Sentry's console integration used to collect.
  it('sends console.error, and still writes it to the console', () => {
    const b = runMonitoring(html, SITE);
    b.sandbox.console.error('scorecard photo could not be stored: ' + 'S3 said no');
    expect(b.beacons.map((x) => [x.body.kind, x.body.message])).toEqual([
      ['console', 'scorecard photo could not be stored: S3 said no'],
    ]);
    expect(b.consoleErrors).toEqual([['scorecard photo could not be stored: S3 said no']]);
  });

  it('sends an identical error once, and at most ten a page', () => {
    const b = runMonitoring(html, SITE);
    for (let i = 0; i < 5; i++) b.fire('error', errorEvent('same'));
    expect(b.beacons).toHaveLength(1);
    for (let i = 0; i < 50; i++) b.fire('error', errorEvent('loop ' + i));
    expect(b.beacons).toHaveLength(10);
  });

  it("does not send an extension's error, or a cross-origin script's empty one", () => {
    const b = runMonitoring(html, SITE);
    b.fire('error', errorEvent('injected', 'chrome-extension://abcdef/content.js'));
    b.fire('error', { message: 'Script error.', filename: '', lineno: 0, colno: 0, error: null });
    expect(b.beacons).toEqual([]);
  });

  it('reports for an anonymous visitor too, without an account', () => {
    const anon = renderHeader({ NODE_ENV: 'production' });
    const b = runMonitoring(anon, SITE);
    b.fire('error', errorEvent('boom'));
    expect(b.beacons).toHaveLength(1);
    expect(b.beacons[0].body.account).toBeUndefined();
  });

  it('no longer loads the Sentry browser SDK', () => {
    expect(html).not.toMatch(/sentry/i);
    expect(MONITORING).not.toMatch(/Sentry\./);
  });

  it('takes the expected host from siteOrigin, not a hardcoded string', () => {
    expect(JSON.parse(configBlock(html)).expectedHost).toBe('stockport-badminton.co.uk');
    expect(MONITORING).not.toMatch(/['"](www\.)?stockport-badminton\.co\.uk['"]/);
  });

  // The case that actually happened.
  it('sends nothing from a page opened from a file:// path', () => {
    const b = runMonitoring(html, { protocol: 'file:', hostname: 'server' });
    b.fire('error', errorEvent('$ is not defined'));
    expect(b.beacons).toEqual([]);
    expect(servedByUs(html, { protocol: 'file:', hostname: '' })).toBe(false);
  });

  it('refuses a copy re-hosted on somebody else’s domain', () => {
    expect(servedByUs(html, { protocol: 'https:', hostname: 'example.com' })).toBe(false);
    // A lookalike must not pass on a suffix match.
    expect(servedByUs(html, { protocol: 'https:', hostname: 'stockport-badminton.co.uk.evil.test' })).toBe(false);
    expect(servedByUs(html, { protocol: 'https:', hostname: 'notstockport-badminton.co.uk' })).toBe(false);
  });

  it('allows the real site, www, and the Cloud Run hostname', () => {
    expect(servedByUs(html, { protocol: 'https:', hostname: 'stockport-badminton.co.uk' })).toBe(true);
    expect(servedByUs(html, { protocol: 'https:', hostname: 'www.stockport-badminton.co.uk' })).toBe(true);
    // Firebase rewrites to Cloud Run and that hostname serves the whole site publicly
    // (CLAUDE.md gotcha 1b), so it is a legitimate origin, not an impostor.
    expect(servedByUs(html, { protocol: 'https:', hostname: 'league-site-akvq7tsxuq-nw.a.run.app' })).toBe(true);
  });

  // The render-time gate is the other half and must keep working: without it, localhost
  // and the browser suite report into production, which is what the July 2026 triage found.
  it('reports nothing outside production', () => {
    const dev = renderHeader({ NODE_ENV: 'development' }, USER);
    expect(dev).not.toMatch(/sbl-monitoring/);
    const b = runMonitoring(dev, SITE);
    b.fire('error', errorEvent('boom'));
    expect(b.beacons).toEqual([]);
    expect(b.window.sblReportError).toBeUndefined();
  });

  // K_SERVICE alone (Cloud Run) counts as production, as it does for instrument.js.
  it('reports from Cloud Run whatever NODE_ENV says', () => {
    const run = renderHeader({ NODE_ENV: 'development', K_SERVICE: 'league-site' }, USER);
    const b = runMonitoring(run, SITE);
    b.fire('error', errorEvent('boom'));
    expect(b.beacons).toHaveLength(1);
  });
});
