// Browser monitoring: `sblTrack` on every page, and in production PostHog and the error
// reporter.
//
// Loaded from header.ejs, in <head> and not deferred: the scorecard wizard calls
// sblTrack unconditionally from its Continue buttons, which exist before a deferred
// script would run, and a recorded page starts PostHog at once. What the server knows
// (the site's host, the PostHog key, who is logged in) arrives in the
// #sbl-monitoring JSON block just above this script, which the header emits only in
// production (NODE_ENV or Cloud Run's K_SERVICE, the same condition instrument.js uses
// for the server side). Without the block, sblTrack is defined and nothing else runs.
(function () {
  // Named PostHog events (the scorecard wizard's photo auto-fill, for a start), so a
  // recording or a funnel can be found by what happened in it. Always defined, and a
  // no-op wherever PostHog was not loaded (dev, tests, superadmins), so callers never
  // need to check.
  //
  // `opts.leaving` is for a caller about to navigate away (a filter Apply, a save
  // followed by a reload): it sends the event now rather than in the next batch, which
  // the navigation could otherwise cut off.
  window.sblTrack = function (name, props, opts) {
    if (!(window.posthog && window.posthog.__loaded)) return;
    if (opts && opts.leaving) window.posthog.capture(name, props || {}, { send_instantly: true });
    else window.posthog.capture(name, props || {});
  };

  // How far a viewer got with one of the walkthrough videos. "Opened" (sent by the
  // caller) says somebody clicked; these say whether they watched: `<prefix>_watched`
  // with `progress` 0 (started playing), 50, or 100 (reached the end). Each milestone
  // is sent once per loaded source, so scrubbing back and forth does not inflate it,
  // and swapping to the other cut counts as a fresh viewing. `props()` is read at send
  // time, so it can report which cut is loaded.
  window.sblWatchVideo = function (player, prefix, props) {
    var sent = {};
    function send(progress) {
      if (sent[progress]) return;
      sent[progress] = true;
      window.sblTrack(prefix + '_watched', Object.assign({ progress: progress }, props ? props() : {}));
    }
    player.addEventListener('loadstart', function () { sent = {}; });
    player.addEventListener('playing', function () { send(0); });
    player.addEventListener('timeupdate', function () {
      if (player.duration && player.currentTime / player.duration >= 0.5) send(50);
    });
    player.addEventListener('ended', function () { send(100); });
  };

  var el = document.getElementById('sbl-monitoring');
  if (!el) return;
  var cfg;
  try { cfg = JSON.parse(el.textContent); } catch (e) { return; }

  // Are we actually the ones serving this page? Shared by the error reporter and PostHog.
  //
  // The production gate is decided when the page is RENDERED, which keeps dev and test
  // renders out but cannot keep a *production* render from being saved and reopened
  // elsewhere. A saved page carries the config block and the user id with it, and goes
  // on reporting as `environment: production` for as long as the file exists.
  //
  // 14 Sep 2026: a saved copy of `/email-scorecard` (a `secured` page, so whoever saved
  // it was logged in) opened off a Windows network share at
  // `file://server/Data/.../stockport-badminton.co.uk/email-scorecard.html` and reported
  // `ReferenceError: $ is not defined`, because jQuery cannot load over `file://`.
  // Nothing was wrong with the site. Two events and one "user" who was a file path.
  //
  // So the runtime check: a real scheme, and a host we recognise. `.run.app` is allowed
  // because Firebase rewrites to Cloud Run and that hostname serves the whole site
  // publicly (CLAUDE.md gotcha 1b). An optional `www.` is allowed so a visitor arriving
  // that way is not silently unmonitored.
  var h = location.hostname;
  window.sblServedByUs =
    (location.protocol === 'https:' || location.protocol === 'http:') &&
    (h === cfg.expectedHost || h === 'www.' + cfg.expectedHost || /\.run\.app$/.test(h));

  // Browser errors, to our own collector: POST /client-error, which writes them to Cloud
  // Logging (utils/clientErrors.js). This replaced Sentry's browser SDK in Dec 2026. It
  // listens from here, in <head>, so an error while the page is still loading is caught,
  // which the deferred Sentry loader missed.
  //
  // Three sources: uncaught errors, unhandled promise rejections, and console.error,
  // because the scorecard wizard reports a failed photo store that way (Sentry's
  // console integration collected it at the 'error' level, so this keeps that).
  //
  // At most ten reports a page load, and an identical one only once, so a loop that
  // throws on every frame costs ten beacons, not thousands. Errors in a browser
  // extension's script and the bare "Script error." of a cross-origin script, which
  // carries nothing to act on, are not sent.
  if (cfg.errors && window.sblServedByUs) {
    var sent = 0;
    var seen = {};
    var report = function (kind, message, source, line, column, stack) {
      message = String(message || '').slice(0, 500);
      if (!message || sent >= 10) return;
      if (source && !/^https?:/.test(source)) return;
      if (/^Script error\.?$/.test(message) && !source) return;
      var key = kind + '|' + message + '|' + source + '|' + line;
      if (seen[key]) return;
      seen[key] = true;
      sent++;
      var body = JSON.stringify({
        kind: kind,
        message: message,
        source: source || undefined,
        line: line || undefined,
        column: column || undefined,
        stack: stack ? String(stack).slice(0, 4000) : undefined,
        page: location.pathname,
        environment: cfg.errors.environment,
        account: cfg.errors.account || undefined,
      });
      try {
        if (navigator.sendBeacon && navigator.sendBeacon('/client-error', body)) return;
      } catch (e) { /* fall through to fetch */ }
      try {
        fetch('/client-error', { method: 'POST', body: body, keepalive: true, headers: { 'Content-Type': 'text/plain' } });
      } catch (e) { /* nothing more to try */ }
    };
    window.sblReportError = report;

    window.addEventListener('error', function (e) {
      report('error', e.message || (e.error && e.error.message), e.filename, e.lineno, e.colno, e.error && e.error.stack);
    });
    window.addEventListener('unhandledrejection', function (e) {
      var r = e.reason;
      report('rejection', (r && r.message) || String(r), null, null, null, r && r.stack);
    });
    var consoleError = console.error;
    console.error = function () {
      try {
        var parts = [];
        var stack;
        for (var i = 0; i < arguments.length; i++) {
          var a = arguments[i];
          if (a instanceof Error) { parts.push(a.message); stack = stack || a.stack; }
          else if (typeof a === 'string') parts.push(a);
          else { try { parts.push(JSON.stringify(a)); } catch (e) { parts.push(String(a)); } }
        }
        report('console', parts.join(' '), null, null, null, stack);
      } catch (e) { /* never let reporting break the caller */ }
      return consoleError.apply(console, arguments);
    };
  }

  // PostHog: web analytics on every page, and session recordings on the results-entry
  // pages only. It replaced Google Analytics in Nov 2026 (HARD-44 item 3).
  //
  // Started after the `load` event, so the 104 KB of array.js does not share a phone's
  // connection with the stylesheets and the LCP image. The page view is still counted,
  // and the web vitals are read from buffered performance entries. A recorded page is
  // the exception: the recording exists to show the start of the session.
  //
  // cookieless_mode 'always' stores nothing in the browser, so it needs no consent.
  // identify() is not available in that mode: the account id goes on each event as a
  // property instead. Not loaded at all for a superadmin, who tests these pages daily.
  //
  // Recorded only on a results-entry page, to watch how captains use the photo
  // auto-fill. Inputs are unmasked so scores are visible; recordings carry player names.
  var ph = cfg.posthog;
  if (!ph || !window.sblServedByUs || ph.isSuperadmin) return;
  var RECORD_PATHS = [
    /^\/email-scorecard/,
    /^\/populated-scorecard-beta/,
    /^\/messer-scorecard-beta/,
    /^\/populated-messer-scorecard/
  ];
  var record = ph.loggedIn && RECORD_PATHS.some(function (re) { return re.test(location.pathname); });

  var s = document.createElement('script');
  s.async = true;
  s.crossOrigin = 'anonymous';
  s.src = 'https://eu-assets.i.posthog.com/static/array.js';
  s.onload = function () {
    // A content blocker can serve an empty array.js: onload fires, posthog never exists.
    if (!window.posthog) return;
    // A recorded page uses in-memory persistence instead of cookieless mode, because
    // the recorder cannot run cookieless: that mode keeps no session in the browser, and
    // without one the recorder never starts. 'memory' still stores nothing in the
    // browser; the cost is that each page load is a new session.
    var storage = record ? { persistence: 'memory' } : { cookieless_mode: 'always' };
    window.posthog.init(ph.key, Object.assign({
      api_host: 'https://eu.i.posthog.com',
      person_profiles: 'never',
      // Names the element behind each LCP/INP/CLS reading. Web vitals capture itself is
      // switched on in the project settings, not here.
      capture_performance: { web_vitals_attribution: true },
      disable_session_recording: !record,
      session_recording: { maskAllInputs: false },
    }, storage));
    window.posthog.register({
      league: location.hostname.replace(/^www\./, ''),
      logged_in: ph.loggedIn,
      account_id: ph.accountId,
      role: ph.role,
      club: ph.club,
      messer_admin: ph.messerAdmin
    });
  };
  function start() { document.head.appendChild(s); }
  if (record || document.readyState === 'complete') start();
  else window.addEventListener('load', start);
})();
