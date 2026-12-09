# Spam controls and security headers

Moved out of `CLAUDE.md`, word for word, so that file holds only the rules most tasks need.

### Spam and abuse controls

Five layers, deliberately independent, because each covers what the others can't:

| Layer | Where | Notes |
|---|---|---|
| reCAPTCHA | `validCaptcha` in `contactusController` | On `/contact-us` only. It works — a fake token is rejected |
| Rate limits | `middleware/rateLimit.js` | 12 public endpoints + sitewide backstop |
| Blocklists | `blocked_entry` table, `models/spamControls.js` | ip / email / phrase / word |
| Honeypot + timing | `views/spam-fields.ejs`, `utils/spamChecks.js` | Catches bots we've never seen |
| Submission log | `submission_log` table | The only way to tell whether any of it works |

**Blocking someone is a form submission, not a deploy** — `/admin/spam` (superadmin, in
the Admin nav). It used to be a source edit: 89 spammer addresses and ~180 phrases were
hardcoded in `contactusController.js` and three IPs in `app.js`. Don't put lists back in
code.

Rules worth not rediscovering:

- **Mount `globalLimiter` after the static handlers.** Above them it counts every
  stylesheet, script and image, so one page view is a dozen hits — the Playwright suite
  exhausted a 600-request budget partway through and only 23 of 44 specs ran.
- **A new public form must include `views/spam-fields.ejs`** inside its `<form>`, and its
  route must carry `spamGate()` and a limiter. The shared partial exists so the honeypot
  and the timing floor can't drift apart or be forgotten.
- **A rejection is deliberately indistinguishable from a success.** Naming the check that
  fired is how a spammer tunes a payload. The cost is that a false positive silently eats
  a real message — which is why only the two checks with negligible false-positive rates
  behave this way, and why every rejection is logged with a reason. **Watch the
  `validation` count on `/admin/spam`:** rising means real people failing the form.
- **A missing timing stamp is not spam.** Caches, autofill and any form rendered before
  the field existed would all be caught. Only the floor is enforced, so a stale tab still
  submits.
- **`models/spamControls` never fails closed.** A DB hiccup means empty lists, not
  rejecting every submission. The cache is warmed before `listen()` because the IP check
  reads it synchronously on every request.
- **Rate limiters keep counters in module state**, so `resetRateLimits()` runs before each
  test from `__tests__/setupAfterEnv.js`. It can't live in `setup.js` — that's a
  `setupFiles` entry and runs before `beforeEach` exists. A test that wants to see a limit
  bite must exhaust it within one case.

Anything unauthenticated that sends email must derive its recipients server-side.
`/fixture/reminder` took the address from the request body and was an open relay from our
own verified domain; the risk there is the domain's sending reputation, not spam arriving.

**`POST /fixture/rearrangement` is superadmin-only** (Sep 2026). It was unauthenticated
behind nothing but a rate limit: anyone who could POST could set a fixture to
`rearranged` and insert a replacement from `{homeTeam, awayTeam, date}`. The worry at
the time was that locking it down would change how captains request rearrangements —
it didn't, because the only client is the modal in `fixtures-results.ejs`, which has
always been inside `if (superadmin)`. Captains ask by email; they never had the form.

`Fixture.rearrangeByTeamNames` was tightened in the same pass, and the shape of what was
wrong is worth keeping:
- The INSERT resolved both teams inline with `(SELECT id FROM team WHERE name = ?)`, so
  a name matching nothing inserted a fixture with a **NULL team** instead of failing —
  a supply of exactly the rows `--check ghost-teams` keeps finding.
- The UPDATE and the INSERT were unrelated statements, so a pairing that archived
  nothing still created a replacement. One typo, one phantom fixture.
- No transaction, so a failure between them left a fixture `rearranged` with no
  replacement — invisible until a captain asked where their match had gone.

Both teams are resolved first, the fixture is found explicitly, and both writes share
one `db.withTransaction`. It answers JSON (`{ok, action, fixtureId, replacementId}`) and
passes its 4xx messages to the client; the modal shows them, because reporting only
success made a rejection look identical to an acceptance.

### Security response headers and the CSP

`helmet` is mounted at the very top of `app.js` — above the static handlers, the IP
blocklist and `/healthz` — because the requirement is every response. The policy itself
is in **`utils/securityHeaders.js`**, where every allowlist entry sits beside the
template that forces it. Read that file, not `app.js`, to understand the policy.

The policy was built in two halves, and `CSP_ENFORCE` joins them:

| Half | Holds | Header |
|---|---|---|
| `ENFORCED` | `frame-ancestors`, `base-uri`, `object-src`, `form-action` | always `Content-Security-Policy` |
| `OBSERVED` | the full `script-src`/`style-src`/`img-src`/… allowlist | `Content-Security-Policy` when `CSP_ENFORCE=true` (**production, since 11 Sep 2026**); `Content-Security-Policy-Report-Only` otherwise (dev, Jest, the browser suite) |

Unsetting `CSP_ENFORCE` on the service is the rollback: one redeploy, the allowlist goes
back to report-only.

- **Adding a CDN to a view means adding it to `OBSERVED`.** A test walks `views/**/*.ejs`
  for external `<script src>` / `<link href>` and fails if a host is missing, so this is
  caught rather than discovered when enforcement is flipped on.
- **Not everything is greppable.** Google Maps injects a `fonts.googleapis.com`
  stylesheet at runtime, and reCAPTCHA creates an iframe that appears in no template.
  Grepping for `<iframe>` finds nothing and builds a policy that breaks both. (The
  Facebook page plugin did the same until it was replaced by a plain link, Oct 2026.)
- **`script-src` has no `'unsafe-inline'` (since 2 Dec 2026), except on the three
  scorecard templates.** REARCH-07 moved every other inline handler and `<script>` block
  into files; a response rendered from one of `INLINE_SCRIPT_VIEWS` (`index-scorecard`,
  `messer-scorecard`, `populated-scorecard`) gets it added back, until REARCH-07 step 4
  empties them. **A new inline `onclick` or `<script>` in any other template is blocked
  in production**, and `no-inline-handlers.test.js` fails on it first. Do not "improve"
  the scorecard exception with a nonce: a nonce makes the browser *ignore*
  `'unsafe-inline'`, and no nonce can be attached to an `onclick` at all.
- **The browser suite cannot enforce by environment variable**: the schema gives
  `CSP_ENFORCE` `e2e: 'unset'`, so `e2e/server-env.js` drops it. To run the suite against
  an enforcing server, start one with a second preload after `server-env.js` that sets
  `process.env.CSP_ENFORCE = 'true'`, and Playwright adopts it (`reuseExistingServer`).
- **`frame-ancestors` is ignored in a report-only header**, which is why the clickjacking
  protection had to go in the enforcing one to do anything.
- Violations POST to `/csp-report` (in `app.js`, above `globalLimiter` for the same reason
  `/healthz` is). Sentry does *not* collect these by default — that needs `report-uri`
  pointed at its security endpoint and the feature enabled, which was never set up.
- **Browser errors POST to `/client-error`** (`utils/clientErrors.js`, beside `/csp-report`
  and above `globalLimiter` too), sent by `static/beta/js/monitoring.js` from every
  production page: uncaught errors, unhandled rejections and `console.error`, at most ten a
  page. They are WARNING lines in Cloud Logging, found with
  `jsonPayload.message:"client-error"` (the fields are under `jsonPayload.clientError`).
  This replaced Sentry's browser SDK in Dec 2026, so the CSP trusts no Sentry host;
  `@sentry/node` on the server is unchanged. No query string reaches the log (draft
  tokens travel as `?t=`).
- **`worker-src` is `'self'` alone** (since 9 Dec 2026). Turning on canvas recording in
  PostHog's replay settings needs `blob:` back: the recorder's canvas capture is its only
  blob worker, and without it recording on the scorecard pages stops silently.

