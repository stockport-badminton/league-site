const securityHeaders = require('../../utils/securityHeaders');

// The enforcement switch (HARD-12).
//
// The whole design rests on being able to promote the observed policy to enforcing
// without touching code — one env var, so the decision can be made by whoever is
// watching the reports, and reversed in a redeploy rather than a code change. A switch
// that has never been exercised is not a switch, so it is exercised here: the
// report-only path is what ships, and this is the only thing that proves the other
// branch produces a coherent policy rather than throwing at boot.

const ORIGINAL = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL };
});

describe('by default', () => {
  it('enforces only the directives that need no allowlist', () => {
    delete process.env.CSP_ENFORCE;
    const enforced = securityHeaders.enforcedDirectives();
    expect(Object.keys(enforced).sort()).toEqual(
      ['base-uri', 'default-src', 'form-action', 'frame-ancestors', 'object-src']
    );
    // Not a real source list — helmet's sentinel for "deliberately omit default-src".
    // The enforced header must name no source of scripts, styles or images at all.
    expect(Array.isArray(enforced['default-src'])).toBe(false);
  });

  it('observes the full allowlist separately', () => {
    delete process.env.CSP_ENFORCE;
    const observed = securityHeaders.observedDirectives();
    expect(observed['script-src']).toContain('https://cdn.jsdelivr.net');
    expect(observed['default-src']).toEqual(["'self'"]);
  });
});

describe('with CSP_ENFORCE=true', () => {
  beforeEach(() => { process.env.CSP_ENFORCE = 'true'; });

  it('folds the observed allowlist into the enforcing header', () => {
    const enforced = securityHeaders.enforcedDirectives();
    expect(enforced['script-src']).toContain('https://cdn.jsdelivr.net');
    expect(enforced['default-src']).toEqual(["'self'"]);
    // The baseline survives the merge — enforcing the allowlist must not quietly drop
    // the clickjacking and form-action protection that was already live.
    expect(enforced['frame-ancestors']).toEqual(["'self'"]);
    expect(enforced['form-action']).toEqual(["'self'"]);
  });

  it('stops sending a report-only header, rather than sending both', () => {
    expect(securityHeaders.observedDirectives()).toBeNull();
  });

  it('keeps reporting violations once enforcing', () => {
    // Enforcing is when a violation costs a real visitor a broken page, so this is the
    // point at which the reports matter most.
    const enforced = securityHeaders.enforcedDirectives();
    expect(enforced['report-uri']).toEqual(['/csp-report']);
  });
});

describe('where reports are sent', () => {
  it('defaults to the collector in app.js', () => {
    delete process.env.CSP_REPORT_URI;
    expect(securityHeaders.reportUri()).toBe('/csp-report');
    expect(securityHeaders.reportingEndpointsHeader())
      .toBe('csp-endpoint="/csp-report"');
  });

  it('can be pointed at Sentry, or anywhere else, without a code change', () => {
    process.env.CSP_REPORT_URI = 'https://example.ingest.de.sentry.io/api/1/security/?sentry_key=k';
    const observed = securityHeaders.observedDirectives();
    expect(observed['report-uri']).toEqual([process.env.CSP_REPORT_URI]);
    expect(securityHeaders.reportingEndpointsHeader()).toContain('sentry.io');
  });

  it('emits no reporting directives at all when set empty', () => {
    process.env.CSP_REPORT_URI = '';
    const observed = securityHeaders.observedDirectives();
    expect(observed['report-uri']).toBeUndefined();
    expect(observed['report-to']).toBeUndefined();
    expect(securityHeaders.reportingEndpointsHeader()).toBeNull();
  });
});

// REARCH-07 step 6, 2 Dec 2026: script-src has no 'unsafe-inline', except on a response
// rendered from one of the three scorecard templates, which still carry inline script.
describe("script-src without 'unsafe-inline'", () => {
  it('is the allowlist, asking for a sample of anything it blocks', () => {
    expect(securityHeaders.OBSERVED['script-src']).not.toContain("'unsafe-inline'");
    expect(securityHeaders.OBSERVED['script-src']).toContain("'report-sample'");
    process.env.CSP_ENFORCE = 'true';
    expect(securityHeaders.enforcedDirectives()['script-src']).not.toContain("'unsafe-inline'");
  });

  // The other half of the split: inline styles are a different argument (HARD-15).
  it("leaves style-src's 'unsafe-inline' alone", () => {
    expect(securityHeaders.OBSERVED['style-src']).toContain("'unsafe-inline'");
  });
});

describe('allowInlineScript', () => {
  const { allowInlineScript } = securityHeaders;

  it("adds 'unsafe-inline' to script-src and to nothing else", () => {
    const out = allowInlineScript("default-src 'self';script-src 'self' 'report-sample' https://a.example;script-src-attr 'none';style-src 'self'");
    expect(out).toBe("default-src 'self';script-src 'self' 'report-sample' https://a.example 'unsafe-inline';script-src-attr 'none';style-src 'self'");
  });

  it('adds it once', () => {
    const once = allowInlineScript("script-src 'self'");
    expect(allowInlineScript(once)).toBe(once);
  });

  it('leaves a policy without script-src as it is', () => {
    expect(allowInlineScript("frame-ancestors 'self';base-uri 'self'")).toBe("frame-ancestors 'self';base-uri 'self'");
  });
});

// The middleware edits whichever header carries script-src. Production enforces, so the
// enforcing header is the one that matters; the integration suite runs report-only.
describe('inlineScriptAllowance', () => {
  function fakeRes(headers) {
    const h = { ...headers };
    const rendered = [];
    return {
      rendered,
      getHeader: (n) => h[n],
      setHeader: (n, v) => { h[n] = v; },
      headers: h,
      render(view) { rendered.push(view); },
    };
  }

  it.each(['index-scorecard', 'messer-scorecard', 'populated-scorecard'])(
    "puts 'unsafe-inline' into the enforcing script-src for %s",
    (view) => {
      const res = fakeRes({ 'Content-Security-Policy': "default-src 'self';script-src 'self' 'report-sample'" });
      securityHeaders.inlineScriptAllowance({}, res, () => {});
      res.render(view, {});
      expect(res.headers['Content-Security-Policy']).toBe("default-src 'self';script-src 'self' 'report-sample' 'unsafe-inline'");
      expect(res.rendered).toEqual([view]);
    });

  it('does the same for the report-only header when that carries script-src', () => {
    const res = fakeRes({
      'Content-Security-Policy': "frame-ancestors 'self'",
      'Content-Security-Policy-Report-Only': "script-src 'self'",
    });
    securityHeaders.inlineScriptAllowance({}, res, () => {});
    res.render('index-scorecard');
    expect(res.headers['Content-Security-Policy']).toBe("frame-ancestors 'self'");
    expect(res.headers['Content-Security-Policy-Report-Only']).toBe("script-src 'self' 'unsafe-inline'");
  });

  it('leaves every other view strict', () => {
    const res = fakeRes({ 'Content-Security-Policy': "script-src 'self'" });
    securityHeaders.inlineScriptAllowance({}, res, () => {});
    res.render('homepage');
    expect(res.headers['Content-Security-Policy']).toBe("script-src 'self'");
  });
});
