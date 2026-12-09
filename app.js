// Sentry instrumentation — must load before express and other modules.
require('./instrument');
const config = require('./config');
const log = require('./utils/log');
const Sentry = require('@sentry/node');


var express = require('express');
var session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
var passport = require('passport');
var Auth0Strategy = require('passport-auth0');
var bodyParser = require('body-parser');
var helmet = require('helmet');
var path = require('path');
const fs = require('fs');
const compression = require('compression');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { S3_KEY: VENUES_MAP_S3_KEY } = require('./utils/venues-map-generator');
// Required up here rather than beside the startup block below, because /healthz uses it
// and a hoisted `var` that only happens to be assigned in time is not something to rely
// on.
var db = require('./db_connect');

// Refuses to start, naming every missing variable. The required ones are declared in
// config/schema.js; this used to check AUTH0_AUDIENCE, which nothing read after HARD-49.
config.validate();

// See utils/clientIp.js for why this is not `req.connection.remoteAddress` — the short
// version is that behind Firebase → Cloud Run that value is a Google frontend, so the
// IP blacklist below has been comparing a Google internal address against a list of
// spammers and matching nothing since the day it was written.
const { clientIp: getClientIp } = require('./utils/clientIp');
// Who may call each route — the first middleware of every route here and in routes/ (REARCH-04).
const access = require('./middleware/access');

var app = express();

// First, so every line logged while handling a request carries its id — and, on Cloud
// Run, the trace field that files it under the request in Cloud Logging (utils/log.js).
app.use(log.requestIds);

// ---------------------------------------------------------------------------
// Security response headers
// ---------------------------------------------------------------------------
//
// Mounted first, above everything including the static handlers, the IP blocklist and
// /healthz, because "present on every response" is the requirement — a header that is
// missing from the one response an attacker cares about is not a control.
//
// The policy itself lives in utils/securityHeaders.js, where each allowlist entry sits
// next to the template that forces it. Read that file before changing anything here.
//
// Two CSP headers go out. The enforcing one carries no resource allowlist at all, so it
// cannot blank a page that works today; the full allowlist ships report-only until it
// has been observed. See the module for why that split, and for why a nonce-based
// policy is not the answer on a site with 159 inline onclick handlers.
var securityHeaders = require('./utils/securityHeaders');

app.use(helmet({
  // Set explicitly below, as two headers rather than helmet's single enforcing one.
  contentSecurityPolicy: false,

  // Helmet's default is no-referrer, which also strips the referrer from links out to
  // the clubs' own websites and from analytics. strict-origin-when-cross-origin keeps
  // the full path same-origin and sends only the origin outward — the modern browser
  // default, and enough for the privacy the strict setting was buying.
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },

  // A year, for this host only. Built in utils/securityHeaders.js with the rest of the
  // policy — including why `includeSubDomains` and `preload` are both off by default, and
  // which env var turns the first one on.
  strictTransportSecurity: securityHeaders.strictTransportSecurity(),

  // Everything on this site is public, and it is meant to be embedded elsewhere:
  // views/emails/websiteUpdated.ejs mails a generated result image hosted here, and the
  // og:image is fetched by other people's link previewers. Helmet's same-origin default
  // would tell browsers not to render our own images anywhere but our own pages.
  crossOriginResourcePolicy: { policy: 'cross-origin' },

  // Helmet's default is same-origin, which severs window.opener for any popup. The
  // Auth0 login here is a redirect flow so nothing depends on it today, but the
  // Facebook SDK opens popups and the allow-popups variant keeps the isolation that
  // matters without betting on that.
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },

  // Off (which is also helmet's default since v6). Requiring CORP on every cross-origin
  // subresource would block Cloudinary, Google Maps tiles, the Facebook plugin and
  // every avatar Auth0 hands back, none of which send one.
  crossOriginEmbedderPolicy: false,
}));

// Chrome no longer honours report-uri; it wants a named group declared in this header.
// Firefox and Safari have it the other way round, so both go out — see the module.
app.use(function(req, res, next) {
  var endpoints = securityHeaders.reportingEndpointsHeader();
  if (endpoints) res.setHeader('Reporting-Endpoints', endpoints);
  next();
});

app.use(helmet.contentSecurityPolicy({
  useDefaults: false,
  directives: securityHeaders.enforcedDirectives(),
}));

if (securityHeaders.observedDirectives()) {
  app.use(helmet.contentSecurityPolicy({
    useDefaults: false,
    reportOnly: true,
    directives: securityHeaders.observedDirectives(),
  }));
}

// 'unsafe-inline' back into script-src for the three scorecard templates only (REARCH-07
// step 6). After helmet's, whose headers it edits.
app.use(securityHeaders.inlineScriptAllowance);

// Past seasons for the History nav / archive, loaded from the DB at startup
// (below). Default to empty so views always have an array to iterate.
app.locals.pastSeasons = [];

// Event-page URLs are built in two places that must not drift: the homepage's
// upcoming-fixtures list and the generated sitemap. Exposed as a view local so
// the template calls the same function the sitemap does, rather than reassembling
// the date arithmetic inline.
app.locals.eventPath = require('./utils/canonical').eventPath;

// Same reasoning for club pages: /info/clubs links them, the sitemap lists them and
// their SportsClub markup names them as `url`. One builder, so they cannot diverge.
app.locals.clubPath = require('./utils/canonical').clubPath;
app.locals.resultImagePath = require('./utils/canonical').resultImagePath;
app.locals.leagueTableImagePath = require('./utils/canonical').leagueTableImagePath;
app.locals.tournamentImagePath = require('./utils/canonical').tournamentImagePath;
app.locals.fixturesImagePath = require('./utils/canonical').fixturesImagePath;
// Embedding a JSON value inside an inline <script>. `JSON.stringify` alone is not safe
// there — a string containing a closing script tag ends the block early, because the
// browser finds the end of a script element before any JS is parsed. See
// utils/jsonForScript.js.
app.locals.jsonForScript = require('./utils/jsonForScript');
// Versioned asset URLs (HARD-42): never build a /static or /scripts URL by hand in a view.
app.locals.asset = require('./utils/assets').asset;
// Inline SVG icons (HARD-44): `<%- icon('trophy') %>`, never a Font Awesome class.
app.locals.icon = require('./utils/icons').icon;
// The page background's <link rel=preload> tags, read from custom.css (HARD-44 item 2).
app.locals.backgroundPreloads = require('./utils/backgroundPreload').backgroundPreloads;
// Exposed for the browser-Sentry origin check in views/header.ejs, which needs to know
// which host is legitimately ours at runtime — see the note there.
app.locals.siteOrigin = require('./utils/canonical').siteOrigin;
// The environment, for views/header.ejs (PostHog key, Sentry environment). See config/schema.js.
app.locals.config = config;
app.locals.socialLinksFor = require('./utils/socialLinks').socialLinksFor;
// Club-night text with placeholders ("NA", "None") as blank: utils/clubNight.js.
app.locals.clubNightText = require('./utils/clubNight').clubNightText;
// The superadmin's short Admin dropdown (views/nav.ejs); see utils/adminTools.js.
app.locals.adminNavShortlist = require('./utils/adminTools').shortlist;

// Honeypot field name and a freshly signed render timestamp, for views/spam-fields.ejs.
// Per-request rather than app-wide because the stamp has to be the time this page was
// rendered — that is the whole point of it. One HMAC per request is nothing.
const spamChecks = require('./utils/spamChecks');
app.locals.spamHoneypotField = spamChecks.HONEYPOT_FIELD;
app.use(function(req, res, next) {
  res.locals.spamFormStamp = spamChecks.formStamp();
  next();
});

// Blocked addresses now come from the blocked_entry table via models/spamControls, so
// blocking someone is a form submission on /admin/spam rather than an edit to this file
// followed by a deploy. The three addresses that used to be hardcoded here are seeded in
// migration 010.
//
// Read from the in-memory cache synchronously: this runs on every request, and awaiting a
// query here would put a DB round trip in front of every page. The cache is warmed at
// startup and refreshed from here, at most once a minute and without waiting for it —
// not on a timer, which on Cloud Run fires while the instance has no CPU
// (spamControls.refreshIfStale says why).
//
// Answers 403 now. It used to `res.send(...)` a message about a "whiteList" with a 200
// status, which tells a crawler the page exists and a spammer exactly what happened.
const spamControls = require('./models/spamControls');

app.use(function(req, res, next) {
  var ipAddress = getClientIp(req);
  spamControls.refreshIfStale();
  if (!spamControls.isBlockedIpSync(ipAddress)) {
    return next();
  }
  log.info({ ip: ipAddress }, 'blocked IP refused');
  res.status(403).send('Forbidden');
});

app.use(compression());
app.set('view engine', 'ejs');
app.set('views', __dirname + '/views');

// (The sitewide request ceiling is mounted after the static handlers below — see there.)

// Must be registered before the `rootfiles` static mount below, or that
// mount shadows this route and the service worker never gets a fresh
// per-deploy cache version.
app.get('/sw.js', access.public, function(req, res) {
  res.set('Content-Type', 'application/javascript');
  res.set('Cache-Control', 'no-cache');
  res.render('sw', { cacheVersion: config.K_REVISION });
});

// Same reasoning/ordering as /sw.js above: registered before the /static
// mount so it isn't shadowed. Proxies from S3 (not local disk, which is
// ephemeral/per-instance on Cloud Run) but keeps the same site-relative
// path so the service worker's existing /static/generated/* caching rule
// applies with no changes.
var venuesMapS3 = new S3Client({ region: 'eu-west-1' });
app.get('/static/generated/venues-map.png', access.public, async function(req, res) {
  try {
    var obj = await venuesMapS3.send(new GetObjectCommand({
      Bucket: config.S3_BUCKET_NAME,
      Key: VENUES_MAP_S3_KEY
    }));
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=300');
    obj.Body.pipe(res);
  } catch (err) {
    res.status(404).end();
  }
});

// Liveness + readiness, for an external uptime monitor.
//
// Mounted here, above globalLimiter, on purpose: a monitor polling every minute would
// otherwise spend the sitewide request budget, which is the same trap that made the
// browser suite run out of requests when the limiter sat above the static handlers.
//
// It answers "can this instance reach the database", not merely "is the process alive".
// The homepage is a poor substitute for that — it is cached, and it renders happily from
// a warm instance while Postgres is unreachable, which is precisely the outage you want
// to be told about. Excluded from the sitemap: it is not a page.
//
// ⚠️ **`/health` is the address to monitor, not `/healthz`.** Google's frontend
// intercepts the exact literal path `/healthz` in front of Cloud Run and answers its own
// "Error 404 (Not Found)!!1" page — the request never reaches the container, so no
// amount of routing in here can serve it. Verified in production on 31 Aug 2026, on both
// the run.app host and the custom domain:
//
//   /healthz                     404, Google's page, none of our response headers
//   /healthz/  and  /HEALTHZ     200 from this handler
//   /definitely-not-a-route-xyz  404 from *our* 404 page, headers present
//   /health /_health /status ... all reach the container
//
// So the container was always fine and the route always worked — the one spelling that
// was documented and monitored was the one spelling that could not be reached. That is
// worse than having no health endpoint: an operator following the docs gets a 404 and
// concludes the site is down, which is the precise opposite of the job.
//
// Nothing local can catch this. It passes in Jest, it passes against a real local
// server, and it only fails once there is a Google frontend in front of the app. The
// lesson is the general one from CLAUDE.md 1b: infrastructure between us and the visitor
// changes what the app appears to do, so a new endpoint gets curled in production.
//
// `/healthz` stays registered because it works everywhere except through that frontend
// (locally, in tests, and via `/healthz/`), and removing it would break anything already
// pointed at it.
async function healthCheck(req, res) {
  res.set('Cache-Control', 'no-store');
  try {
    const conn = await db.otherConnect();
    await conn.query('SELECT 1');
    const body = { ok: true, uptime: Math.round(process.uptime()) };
    // Marker for the browser suite, and ONLY ever present when e2e/server-env.js started
    // this process. playwright.config.js has reuseExistingServer, so the suite adopts
    // whatever is already on the port — `npm run prodlocal` included, which is pointed at
    // the production database and bucket. e2e/global-setup.js refuses to run without this
    // field. Nothing in production sets E2E_SERVER, so production can never emit it, and
    // its ABSENCE is what fails the check — which is the right way round.
    if (config.E2E_SERVER === '1') body.e2e = true;
    res.status(200).json(body);
  } catch (err) {
    log.error({ err }, 'health: database unreachable');
    res.status(503).json({ ok: false, error: 'database unreachable' });
  }
}

app.get('/health', access.public, healthCheck);
app.get('/healthz', access.public, healthCheck);

// Where the report-only CSP sends its violations.
//
// HARD-12 assumed Sentry would collect these. It does not do so by itself — that needs
// report-uri pointed at the project's security-header endpoint and the feature switched
// on in project settings, and neither had been done. A report-only period with nothing
// receiving the reports observes nothing, which is exactly the outcome the report-only
// step exists to avoid. So we collect them ourselves, into Cloud Logging, where they
// cost nothing and can be counted. CSP_REPORT_URI redirects them elsewhere.
//
// Mounted here for the same reason /healthz is, and more so: a browser fires one report
// per blocked subresource, so one page load under a wrong policy can be a dozen POSTs.
// Below globalLimiter those would spend a real visitor's sitewide budget and then
// rate-limit the pages they were trying to read.
//
// Deliberately not sent to Sentry. Browser extensions inject scripts into pages
// constantly and each one is a violation; forwarding them would exhaust the free-tier
// quota within days and bury the server errors it exists to show.
var cspBodyParser = express.json({
  type: ['application/csp-report', 'application/reports+json', 'application/json'],
  limit: '32kb'
});

// The report body is written by the visitor's browser about a URL an attacker may have
// chosen, and it ends up in a log. A newline in it would forge a log line of its own.
function logSafe(value) {
  if (typeof value !== 'string') return '-';
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300);
}

// chrome-extension:, moz-extension:, safari-web-extension: and friends are injected
// scripts; webkit-masked-url: is what Safari substitutes for one rather than naming it.
var IGNORED_SCHEMES = /^(?:(?:chrome|moz|safari|safari-web|ms-browser)-extension|webkit-masked-url|about):/i;

app.post('/csp-report', access.public, require('./middleware/rateLimit').cspReportLimiter, cspBodyParser, function(req, res) {
  // Answer first and unconditionally. A report endpoint that can 4xx teaches a browser
  // nothing useful and gives an attacker a probe; there is nothing for the client to do
  // with the answer either way.
  res.status(204).end();

  var body = req.body;
  // Two wire formats: report-uri posts { "csp-report": {...} }, the Reporting API posts
  // an array of { type, url, body }. Both are in the field simultaneously.
  var reports = Array.isArray(body)
    ? body.filter(function(r) { return r && r.type === 'csp-violation'; })
        .map(function(r) {
          return {
            directive: r.body && (r.body.effectiveDirective || r.body.violatedDirective),
            blocked: r.body && r.body.blockedURL,
            document: r.body && r.body.documentURL || r.url,
            source: r.body && r.body.sourceFile,
            line: r.body && r.body.lineNumber,
            sample: r.body && r.body.sample
          };
        })
    : (body && body['csp-report'] ? [{
        directive: body['csp-report']['effective-directive'] || body['csp-report']['violated-directive'],
        blocked: body['csp-report']['blocked-uri'],
        document: body['csp-report']['document-uri'],
        source: body['csp-report']['source-file'],
        line: body['csp-report']['line-number'],
        sample: body['csp-report']['script-sample']
      }] : []);

  // Which policy: the inline-script one reported to ?policy=inline (REARCH-07 step 6, 25 Nov -
  // 2 Dec 2026). Kept so a report from a page loaded before it went is still told apart.
  var policy = req.query && req.query.policy === 'inline' ? 'inline' : 'main';
  reports.forEach(function(r) {
    // Extension-injected scripts violate any policy on any site and are not ours to
    // fix. Left in, they are the overwhelming majority of the volume and the reason a
    // report-only period gets abandoned as noise.
    if (r.blocked && IGNORED_SCHEMES.test(r.blocked)) return;
    log.warn({
      csp: {
        directive: logSafe(r.directive), blocked: logSafe(r.blocked),
        page: logSafe(r.document), source: logSafe(r.source),
        line: typeof r.line === 'number' ? r.line : undefined,
        sample: r.sample ? logSafe(r.sample) : undefined,
        policy: policy,
      },
    }, 'csp-report' + (policy === 'inline' ? '[inline]' : '') + ': ' + logSafe(r.directive));
  });
});

// Browser errors from monitoring.js (utils/clientErrors.js). Above globalLimiter like
// /csp-report, so a page that throws in a loop cannot spend its visitor's budget. Sent by
// sendBeacon, which posts a string as text/plain.
app.post('/client-error', access.public, require('./middleware/rateLimit').clientErrorLimiter,
  express.json({ type: ['application/json', 'text/plain'], limit: '16kb' }),
  require('./utils/clientErrors').handler);

// Cache policy for both mounts is set by cacheHeaders, so serve-static must not overwrite
// it with its own max-age=0 (HARD-42). rootfiles keeps the default: it holds
// manifest.json, and /sw.js above must never be cached either.
var assets = require('./utils/assets');
app.use(['/static', '/scripts'], assets.cacheHeaders);
app.use('/static', express.static(path.join(__dirname, '/static'), { cacheControl: false }));
assets.VENDOR_DIRS.forEach(function(dir) {
  app.use('/scripts/' + dir, express.static(path.join(__dirname, 'node_modules', dir), { cacheControl: false }));
});
app.use(express.static('rootfiles'));

// The live scorecard's poll, above globalLimiter with a limiter of its own — see
// livePollLimiter in middleware/rateLimit.js for why a sports hall's worth of phones on one
// IP cannot share the sitewide budget. A GET with its token in the query, so it needs no
// body parser and no session.
app.get('/api/live-scorecard/:id/state', access.token('live-scorecard link'),
  require('./middleware/rateLimit').livePollLimiter,
  require('./controllers/liveScorecardController').state);

// Sitewide request ceiling — the backstop for anything nobody thought to limit
// individually. The per-endpoint limits in routes/index.js are the ones that matter for
// spam.
//
// Mounted *after* the static handlers deliberately. Mounted before them it counted every
// stylesheet, script and image, so one page view was a dozen or more hits and the browser
// test suite exhausted a 600-request budget partway through — which is also what a real
// visitor on a slow connection would eventually do. Below the static mounts, one page view
// is one hit.
app.use(require('./middleware/rateLimit').globalLimiter);
app.use(bodyParser.json());
app.use(bodyParser.text());
app.use(bodyParser.urlencoded({ extended: false }));

var Player = require('./models/players');
var ClubOfficers = require('./models/clubOfficers');

var strategy = new Auth0Strategy(
  {
    domain: config.AUTH0_DOMAIN,
    clientID: config.AUTH0_CLIENTID,
    clientSecret: config.AUTH0_CLIENT_SECRET,
    callbackURL: config.AUTH0_CALLBACK_URL
  },
  function(accessToken, refreshToken, extraParams, profile, done) {
    // Enrich the profile with role/club/messeradmin from the player table
    // (Postgres, not Auth0 app_metadata, is now the source of truth for
    // authorization — see migrations/008_player_auth_roles.sql). Writing to
    // the same claim keys the rest of the app already reads means no other
    // call site needs to change. The whole profile is cached in the session
    // for its lifetime, so this is one DB query per login, not per request.
    var email = profile.emails && profile.emails[0] && profile.emails[0].value;
    // Whether they are a club or match secretary only decides whether the nav offers the
    // Club Officers page; the page itself checks again on every request
    // (middleware/requireClubSecretary.js). So a failure here costs the link, not the login.
    var secretaryOf = profile._json.email_verified === false ? Promise.resolve([])
      : ClubOfficers.secretaryClubs(email).catch(function(err) {
        log.warn({ err }, 'login: could not check secretary offices');
        return [];
      });
    Promise.all([Player.getAuthRoleByEmail(email), secretaryOf]).then(function(found) {
      var authRow = found[0];
      var role = authRow && authRow.role;
      profile._json['https://my-app.example.com/role'] = role || undefined;
      profile._json['https://my-app.example.com/club'] = role === 'superadmin' ? 'All' : (role === 'admin' ? authRow.clubName : undefined);
      profile._json['https://my-app.example.com/messeradmin'] = !!(authRow && authRow.messerAdmin);
      profile._json['https://my-app.example.com/secretary'] = found[1].length > 0;
      done(null, profile);
    }).catch(function(err) { done(err); });
  }
);

passport.use(strategy);

passport.serializeUser(function(user, done) { done(null, user); });
passport.deserializeUser(function(user, done) { done(null, user); });

var sess = {
  name: '__session',
  // The app's own pool, not a connection string: given one, the store builds a second
  // Pool of 10 and starves Supabase's 15-slot pooler (db_connect.sessionPool).
  store: new pgSession({ pool: db.sessionPool(), createTableIfMissing: true }),
  secret: config.SESSION_SECRET,
  cookie: {},
  resave: false,
  saveUninitialized: false
};
if (config.NODE_ENV === 'production') {
  // `true`, not `1`. There are two proxies in front of this app (Firebase Hosting and
  // the Cloud Run frontend), so trusting a single hop left `req.ip` as a Google
  // address — which would put every visitor in one rate-limit bucket. Trusting the
  // chain takes the leftmost X-Forwarded-For entry, i.e. the visitor. See
  // utils/clientIp.js for the spoofability trade-off that comes with it.
  app.set('trust proxy', true);
  sess.cookie.secure = true;
  sess.proxy = true;
}

app.use(session(sess));
app.set('sessionStore', sess.store);
app.use(require('./middleware/devMode'));
app.use(passport.initialize());
app.use(passport.session());

// The pending-requests badge in a superadmin's Admin dropdown. After the session, since
// it reads req.user.
app.use(require('./middleware/adminNavCounts'));

// Parses the filter path segments (/player-stats/Division-1/gender-Male/...) into
// res.locals.filterBar, so views/filters.ejs can show what's applied and build
// links that add or drop one filter without losing the others.
app.use(require('./middleware/filterState').middleware);

app.use(require('./routes'));

// Sentry error handler — must be after all routes, before any other error middleware.
Sentry.setupExpressErrorHandler(app);

var port = config.PORT;

// ---------------------------------------------------------------------------
// Staying alive, and dying tidily
// ---------------------------------------------------------------------------

// Node 22 treats an unhandled promise rejection as fatal — the process exits. There was
// no handler anywhere in this codebase, so a single promise rejecting without a .catch()
// (an SES send in a fire-and-forget path, an S3 call, a timer callback) took the whole
// Cloud Run instance down and every in-flight request with it. Same shape as the pg pool
// crash on 6 August; that one has a listener now, nothing else did.
//
// Report it and keep serving. A rejected promise somewhere is a bug to fix, not a reason
// to drop the requests of everyone currently using the site.
process.on('unhandledRejection', function(reason) {
  const err = reason instanceof Error ? reason : new Error('Unhandled rejection: ' + reason);
  log.error({ err }, 'unhandledRejection (kept serving)');
  Sentry.captureException(err, { tags: { source: 'unhandled-rejection' } });
});

// An uncaught exception is different: the stack unwound through code that was not
// expecting it, so the process state is genuinely unknown and carrying on risks serving
// wrong answers. Report, flush, and exit non-zero so Cloud Run replaces the instance —
// still far better than dying silently with nothing recorded.
process.on('uncaughtException', function(err) {
  log.fatal({ err }, 'uncaughtException (exiting)');
  Sentry.captureException(err, { tags: { source: 'uncaught-exception' } });
  Sentry.flush(2000).catch(function() {}).finally(function() {
    process.exit(1);
  });
});

// Cloud Run sends SIGTERM and allows ten seconds before killing the container. With no
// handler the process died at once, severing whatever was in flight — on every deploy
// and every scale-down. Usually a page load somebody retries; occasionally a captain
// submitting a scorecard.
//
// `server` is captured from app.listen below; without a reference there is nothing to
// close. The timeout is deliberately under Cloud Run's grace period, so a single stuck
// request cannot hold the shutdown past the point where we are killed anyway.
const SHUTDOWN_GRACE_MS = 8000;
function shutdown(signal, server) {
  log.info(`${signal} received — draining`);
  const done = function(code) {
    db.end().catch(function() {}).finally(function() { process.exit(code); });
  };
  const timer = setTimeout(function() {
    log.error('drain timed out; exiting anyway');
    done(1);
  }, SHUTDOWN_GRACE_MS);
  timer.unref();

  if (!server) return done(0);
  server.close(function() {
    clearTimeout(timer);
    log.info('drained cleanly');
    done(0);
  });
}

if (require.main === module) {
  // Before anything connects. See utils/devDatabaseGuard.js — a dev server has written to
  // the live database before, and a warning here would be read once and then scroll past.
  const devDbGuard = require('./utils/devDatabaseGuard');
  const devDbRefusal = devDbGuard.refusalReason(config);
  if (devDbRefusal) {
    log.fatal(devDbRefusal);
    process.exit(1);
  }
  // And when the override IS in force, say so unmissably. An escape hatch nobody can see
  // they are standing on is the original hazard with extra steps.
  const devDbOverride = devDbGuard.overrideWarning(config);
  if (devDbOverride) log.warn(devDbOverride);

  try {
    db.connect();
    // Resolve the current/previous season from the DB (cached) before serving,
    // so all season-scoped queries agree on which season is "current".
    const seasonModel = require('./models/season');
    seasonModel.init().then(async function() {
      // Cache past seasons (all but the current) for the History nav / archive.
      try {
        const all = await seasonModel.getAll();
        const current = seasonModel.current();
        app.locals.pastSeasons = all.filter(function(s) { return s.name !== current; });
      } catch (err) {
        log.error({ err }, 'pastSeasons load failed');
      }
      // Which seasons the archive can actually serve, for the /tables season guard
      // (middleware/validateSeason.js). Falls back to format-only checks if this
      // fails, so a hiccup here means some 500s rather than a 404 on every archive
      // page — see models/season.js.
      try {
        const servable = await seasonModel.loadServable();
        log.info(`Servable seasons loaded: ${servable}`);
      } catch (err) {
        log.error({ err }, 'servable seasons load failed');
      }
      // Division/season option lists for the filter toolbar. Runs after
      // season.init() because the current season decides which seasons are
      // offerable (see middleware/filterState.js).
      try {
        const counts = await require('./middleware/filterState').init();
        log.info(counts, `Filter options loaded: ${counts.divisions} divisions, ${counts.seasons} seasons`);
      } catch (err) {
        log.error({ err }, 'filterState load failed');
      }
      // Warm the blocklist cache before serving, because the IP check on every request
      // reads it synchronously. A failure here leaves the lists empty rather than
      // failing closed — the rate limits, captcha and honeypot all still apply — and the
      // first request picks it up (the IP middleware above refreshes a stale cache, which
      // is how an admin change lands within a minute on every instance).
      try {
        await spamControls.refresh();
        log.info('Blocklists loaded');
      } catch (err) {
        log.error({ err }, 'blocklist load failed');
      }
    }).finally(function() {
      const server = app.listen(port, function() {
        log.info('Server running at http://127.0.0.1:' + port + '/');
      });
      ['SIGTERM', 'SIGINT'].forEach(function(sig) {
        process.on(sig, function() { shutdown(sig, server); });
      });
    });
  } catch {
    log.fatal('Unable to connect to database.');
    process.exit(1);
  }
}

module.exports = app;
