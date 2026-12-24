# REARCH-01 — a typed query layer replaces the MySQL wrapper

**Size:** L · **Window:** in-season OK, except the functions on the publish path
**Blocked by:** REARCH-08's snapshot harness (step 0 below). Soft: HARD-41 (Node 24), only
if the `.ts` route is chosen in decision 1.
**Owns:** `db_connect.js`, a new `db/` (Kysely instance, generated types), `tsconfig.json`,
`models/**` **except the 14 season-switched functions listed in the folder README, and
`players.getPlayerGameData`** — those belong to REARCH-02.
**Source:** the 24 Oct 2026 "build it from scratch" review.

## Progress

**Step 1 (infrastructure) landed 25 Oct 2026.** No model function is converted yet; step 2
starts with `auth`. What is there, and what was decided on the way:

- **The decisions below were taken as recommended**: JSDoc checked by `tsc`, Kysely, types
  from a migrations-built database, no column renames.
- **Kysely is `^0.28.18`, and must stay below 0.29.** 0.29 is ESM-only, and Jest 30 on
  Node 22 cannot load it — the sanitize-html trap again (HARD-41, which moved us to Node 24 on 28 Oct 2026), confirmed by a probe
  suite that failed on 0.29.7 and passed on 0.28.18. A caret on a `0.x` version does not
  cross a minor, so `npm update` cannot take it there; a deliberate bump can, and needs
  Node 24.9+ first.
- **`checkJs` is off; a file opts in with `// @ts-check` on line 1.** With `checkJs` on,
  checking `db/` dragged in everything it requires — `db_connect.js`, then `utils/sqlScan.js`
  — and each converted model would drag in its utils the same way. Opt-in is what keeps the
  check scoped to converted files. `__tests__/unit/typed-sql-guard.test.js` fails if a file
  that requires `kysely` or `db/` lacks the line, so it is not something to remember.
  TypeScript is 7.x and takes under a second.
- **Proved to catch the bugs it is for**, on a probe file that tsc rejected four times:
  `row.clubSecEmail` on a row whose key is `clubsecemail` (NODE-12), a misspelt column, a
  team name where `homeTeam` is an id, and `insertId` read off an insert without
  `.returning`.
- **The bridge does not change `withTransaction`'s BEGIN/COMMIT.** That path carries
  `POST /scorecard-beta`, so instead of rebasing it on Kysely's own transactions, `fn` gets
  a second argument, `trx`: a Kysely over the same checked-out client, which refuses
  `.transaction()` rather than nesting (db/kysely.js). A body that ignores it runs exactly
  as before. The rollback test runs on a **real multi-connection Pool** as well as the
  one-connection test pool: on the test pool a removed bridge only deadlocks, and a timeout
  is weak evidence. On the real one, replacing `trx` with a pool-wide Kysely makes the test
  fail with the Kysely row still present after the rollback.
- **A cast is an assertion.** tsc infers a `sql` template's type from whatever JSDoc says
  — `@returns RawBuilder<number>` on `encrypt()` passes. So the guard's rule that every
  template carries a cast buys a *stated* type a reviewer reads, not a checked one; the
  builder is the checked path, and the allowlist (`db/encrypted.js` alone) should stay
  short.
- `npm run db:types` regenerates `db/schema.d.ts` from `sdbl_test` (run `npm run test:db`
  first); CI runs it with `--verify` after the db step. The 53 season archives are excluded.

**Step 2, converted so far** (evidence in `rearch-01-snapshots/`, one commit per batch):
`season.init`, `siteSettings`, `division`, `venue`, `emailEvent`, `invoiceRun`,
`socialToken`, `socialResultPost` / `threadsResultPost` except `enqueue`, `homepageContent`,
`spamControls`, `registrationRequest`, `club` and `teams` (both except REARCH-02's
function), `game` except the two below, `liveScorecard`, `roster`, `clubRegistration`'s writes, `league`, `players` except the five below and REARCH-02's
five (eight dead functions deleted first), `fixture` except the eleven below and REARCH-02's
two (two dead functions deleted first). `auth` has no SQL. **Step 2 is complete for
everything outside the off-season list and REARCH-02** — so nothing of REARCH-01 is left
in-season; step 3 below waits for May 2027.

**REARCH-02's functions, converted 25 Nov 2026.** Once REARCH-02 step 4 had moved them
onto the `<entity>_at` views with the season bound, nothing about them was untypeable, so
REARCH-01 took them back: `league.getLeagueTable`, `getAllLeagueTables` and `getRunIn`
(new since, written on the wrapper), `clubRegistration.getStatus` (and so `getDigest`),
and `players.getNamesClubsTeams`, `getPlayerGameData`, `newGetPlayerStats` and
`newGetPairStats`. Each is a typed `sql` template with its SQL as it was. Optional clauses
are `sql` fragments cast to `RawBuilder<unknown>`, each value bound where it is written,
which retires the placeholder-and-array bookkeeping the stats functions had. The officers
query is the builder, through `decrypt()`. Evidence: 8 snapshot pairs, 240 cases, all
identical. Two of them were also broken on purpose (the junior and division fragments)
to show the comparison catches it. Three unit tests that went through a `db_connect` mock
or read source text were ported to `__tests__/db/`. Each was passed against the string
queries first, and checked to fail with the behaviour removed:
`club-registration.test.js` covers officers, season and deadline, and
`season-history-readers.test.js` covers pair-stats binding and a deleted team as "Former
team". `getDigest`'s grouping stays a unit test, over a stubbed `getStatus`.

What is left on the wrapper is the off-season list below, and nothing else in `models/`
but `gapFinder.tameside`, which runs on Tameside's own pool and is not this wrapper.
`fixture.getMatchPlayerOrderDetails` joins the list: `full_fixture_post` calls it for the
confirmation page, inside `afterCommit`.

**The off-season list below: DONE 24 Dec 2026**, brought forward to the Christmas break
(no fixtures until 5 Jan 2027). Nothing in `models/` calls the wrapper now. Evidence: snapshot
pairs for the nine reads (47 cases, identical; four of them broken on purpose and caught);
database tests written against the string queries first for every write, plus
`fixture-publish.test.js` for `getFixturesForTeams` (current season only, so a snapshot
of the local copy would have been empty); and one real publish of a local fixture through
the form (`POST /scorecard-beta`: fixture complete, 18 games rated, ratings refreshed),
the local database restored afterwards. The functions run inside the publish and re-rate
transactions take a query builder `q` and are handed the transaction's `trx`. Two behaviour
notes: `game.createBatch` pairs values with columns by name (the old `Object.values`
pairing swapped Start and End on a game with all four players 0, invisibly); and
`getMatchPlayerOrderDetails` binds its `limit` instead of pasting it into the SQL.

**Found while converting:** `getFixtureDetails({ type: 'eloSetting' })`, behind the
superadmin's `/players/eloPop`, **always failed**: its `GROUP BY fixture.id` could not carry
the joined team and club columns ("column hometeam.name must appear in the GROUP BY").
eloChain and the backfill do that job now, and the 30 days of request logs kept held no
call to it. **Deleted 24 Dec 2026** (Neil): the route, its handler, and the `type` filter
with its branches in `getFixtureDetails`. The snapshot pair predates that, so its two
`eloSetting` cases now differ (rows instead of the error, `type` being ignored); the
other 17 are unchanged.

**What step 3 still has to clear outside `models/`** — the wrapper's last caller in app
code: `utils/eloChain.js` (the advisory lock and its read of the chain's games, on `conn`
inside the re-rate transaction). Its database test landed 24 Dec 2026
(`__tests__/db/elo-chain.test.js`: agreement with the backfill, a late fixture restored,
the lock waited on; it fails if the lock goes, if the games read returns nothing or reads
a fixture's games out of order). It is on the publish path: convert it after the first
publishes of January 2027 have gone through. **Found while writing it:** `rerateFrom`
calls `Fixture.getFixtureDetails` and `Player.getSeasonRanks` on the module-wide pool
from inside its transaction, so a re-rate holds two connections at once (it deadlocks on
the one-connection test harness; the test hands those two reads back by spy). Pass them
`trx` when converting. The three controllers were cleared on 24 Dec 2026: `/dev/elo-raw`
reads `game.getEloHistory`, the weekly video `fixture.getResultsBetween` (both typed,
both identical to the string queries on the local database: 3,870 rows over 41 players,
230 over 31 weeks), and the audit digest's `checks.runAll()` reads the pg pool directly —
its checks are whole SQL statements by design (`dbq --check` prints them), with nothing
for the wrapper to convert. `tools/` and the tests' `run` helpers still use
`otherConnect()`; step 3 decides whether it survives as a thin raw-SQL helper for them.

Was **left on the wrapper for the off-season, because the publish request calls them**:

| Function | Called from |
|---|---|
| `socialResultPost.enqueue` | `Fixture.sendResultZap`, inside `POST /scorecard-beta` |
| `threadsResultPost.enqueue` | `scorecardController`, inside `POST /scorecard-beta` |
| `game.createBatch` | `scorecardController`, inside the publish transaction (takes its `conn`) |
| `game.updateEloBatch` | `utils/eloChain`, the re-rate after a publish (takes its `conn`) |
| `players.getMatchStats`, `getNominatedPlayers`, `getPrevRating`, `refreshRatings` | `full_fixture_post` |
| `players.getRatingStateBefore` | `utils/eloChain`, inside the re-rate's transaction (takes its `conn`) |
| `fixture.getScorecardById`, `createScorecard`, `supersedeEarlierDrafts` | `POST /email-scorecard` (filing) and `full_fixture_post` |
| `fixture.getDraftSupersession`, `getFixtureDetailsById`, `getFixturesForTeams`, `resolveFixtureForResult`, `sendResultZap`, `updateById` | `full_fixture_post` |
| `fixture.getFixtureDetails` | `utils/eloChain.rerateFrom`, after `full_fixture_post` commits |
| `fixture.getMatchPlayerOrderDetails` | `full_fixture_post`'s confirmation page, after commit (REARCH-02's rewrite, Oct 2026) |

**`messer_scorecard."scoresheet-url"` needed one too (027).** It was in migration 003, but
003's first statement now hits "already exists" and the replay rule ends the file, so a
Messer scorecard could be filed only in production. Recorded in production 25 Oct 2026
(23:32), the same no-op way as 026.

**`league.getAnnualInvoices` needed a migration first.** It reads `season."clubFee"`,
which production had (`bigint NOT NULL DEFAULT 15`) and no migration created, so neither
the generated types nor any local database had it and the query ran nowhere else.
Migration 026 adds it with `IF NOT EXISTS`, a no-op against production's existing column
that only wrote the `schema_migrations` row; recorded 25 Oct 2026 (22:50), confirmed by
`node run-migration.js --status --prod` on 26 Oct.

**Found while converting, and converted as they behave — each needs its own decision:**

- **`fixture.getAll` and `getFixtureIdFromTeamNames` hardcoded `season.id = 2`** — 2019/20
  in production — behind `/fixtures` and `/fixture/home-:h/away-:a`. Thirty days of
  request logs held one call between them, nothing linked to either, and both were
  **deleted on 26 Oct 2026**, routes, handlers and model functions.
- **`fixture.getClubFixtureDetails` has no caller** — REARCH-02 owns it, and may be able to
  delete it rather than rewrite it.



- **A snapshot that cannot fail is not evidence.** `season.init` falls back to a date rule
  that gives today's answer, `invoiceRun.findings` answers `[]` for an exempt season, and
  `socialToken` has no local rows. Each got a database test that can tell the query from
  the fallback — for `socialToken`, written and passed against the string queries first,
  then run unchanged against the typed ones.
- **Bind values exactly as before.** No `Number()` around an id: `undefined` bound as NULL
  finds nothing, where `Number(undefined)` is NaN and Postgres rejects it. The JSDoc says
  what the column holds; callers passing `'8'` keep working as they did.
- **`now()` is `eb.fn('now')`**, including as a column value in `.set()`/`.values()`. A
  raw `sql` template is for what the builder cannot say (`make_interval(secs => …)`), and
  carries a cast.
- **A jsonb column takes `JSON.stringify(value)`.** The `Json` type accepts an array, and
  `pg` would send it as a Postgres array literal. The type does not catch this; the test
  does.
- **`json_agg` directly, not `jsonArrayFrom`**, where the old query could return NULL —
  the helper coalesces to `[]`.
- **Write a model's database test against the string queries first**, and only then
  convert. If it does not pass on the old code it describes the new code, not the
  behaviour. Two of this round's first drafts failed that way, both the test's fault.
- **Constant strings are `sql.lit(…)`, not `eb.val(…)`.** A bound parameter inside
  `CONCAT(first, ' ', last)` is refused — CONCAT takes `any`, so Postgres cannot type it.
- **Kysely leaves out a key whose value is `undefined`; the wrapper wrote NULL.** Where a
  model writes a caller's object (`createFull`, `updateById`), read the caller: if it can
  pass `undefined`, map it to `null` (`game.updateById` does).
- **A converted model reached through a `db_connect` mock fails**, with a message saying
  so. A unit test that read SQL out of that mock moves to `__tests__/db/` as a behaviour test.
- **Inside `db.withTransaction(async (conn, trx) => …)`, a converted helper takes a query
  builder `q`** — `kysely` by default, `trx` inside a transaction (`roster` is the worked
  example). Handing it the module-wide `kysely` there runs that statement on another
  connection: on the one-connection test pool it deadlocks, which is how the tests notice.
- **`NULLS LAST` is `orderBy(col, ob => ob.asc().nullsLast())`**, not a `sql` fragment.
- **A unit test that faked the database to check behaviour is ported, not deleted.**
  `roster`'s 29 rank cases became `__tests__/db/roster.test.js`, each asserted on the ranks
  stored; a simulated failure became a real one (a trigger, inside the rolled-back test).
- **A long analytic query is a typed `sql` template, not a rebuild.** `getMissedThreePlayers`
  (seven CTEs, windows, a five-way UNION) keeps its SQL verbatim with a declared row type;
  rewriting it as builder calls would be harder to read and easier to get wrong.
- **Map callers before converting, and delete what has none.** Eight `players` functions
  were referenced nowhere but their own definition; they went in their own commit.
- **`FROM a, b JOIN c ON …` binds the JOIN to `b` alone.** A comma list followed by joins
  (`selectFrom(['fixture', 'season']).innerJoin(...)`) puts `fixture` out of scope in the ON
  clause; join the second table instead. The snapshot caught it as an error.
- **The db project runs on one worker** (`jest.db.config.js`): files inserting the same
  fixed ids in parallel transactions deadlock.
- **A guard that reads SQL strings has to learn the builder's spelling**, or it reads less
  each conversion without saying so. `optional-join-guard` now scans `.innerJoin('player…')`
  too, and treats a condition it cannot read as one that tests a role.
- **A conflict target on an expression index** (`blocked_entry (kind, LOWER(value))`) is
  `oc.expression(…)` with a cast template: `ON CONSTRAINT` names constraints, not indexes.
- **A test that read SQL as source text** (`venue-popup.test.js`) is replaced by a database
  test of the same behaviour, not kept beside it.

## Why

`db_connect.js` makes Postgres look like mysql2: `?` placeholders, a `[rows]` tuple,
`affectedRows` hung off the array. Every query is a string, and nothing checks a string
against the schema or the code that reads its result. The bugs that has produced are
spread across `CLAUDE.md`, and they are one kind of bug:

| What happened | Where it is recorded | What would have caught it |
|---|---|---|
| `AS teamCaptain` folds to `teamcaptain`; the reader gets `undefined`; a blank cell on every `/event/` page | Gotcha 1 | The builder quotes every identifier, so no folding; the result type names the key |
| `result.insertId` is `undefined`; scorecards emailed `/populated-scorecard-beta/undefined` for months | Gotcha 2b | `.returning('id')` is how an insert says what it returns, and the type says so |
| `const [, info]` is always `undefined`; a script reported "0 of 4 cleared" after clearing 4 | Gotcha 2d | `executeTakeFirst().numUpdatedRows` is a typed field |
| `DB_PI_KEY` concatenated into SQL and logged | HARD-27 | An `encrypted()` helper that can only bind the key |
| `rows[0].clubSecEmail.indexOf` on a row whose key is `clubsecemail`; enquiries lost | Gotcha 1, NODE-12 | The row type has no `clubSecEmail` key, so this does not compile |

Three guards exist because of these: `sql-alias-quoting.test.js`, `no-secrets-in-sql.test.js`
and `tools/key-contract.js`. CLAUDE.md is candid about their limit: the alias guard
*"cannot find a broken CONSUMER"*, and key-contract *"reports suspects, not bugs"*. A typed
builder checks producer and consumer against each other at the point where you write them.

Measured 24 Oct 2026: 265 `.query(` call sites, 253 of them in `models/`, across ~266
exported model functions in 23 files. 37 test files mock `db_connect`.

## Decisions to take first

1. **TypeScript, and how.** Two routes, both with no runtime change:
   - **JS with JSDoc, checked by `tsc --noEmit --checkJs`.** Files stay `.js`, Node and Jest
     run them exactly as now, the Dockerfile does not change. Kysely's types flow through
     its method chains under `checkJs` without annotations on every line.
   - **`.ts` files run by Node's type stripping.** Needs Node 24 (HARD-41) to run unflagged,
     and Jest needs a transform for `.ts` (Jest does not use Node's stripping).

   **Recommended: the JSDoc route.** It is the one that changes nothing about how the app
   is built, tested or deployed, and it can be switched later file by file. The CI cost is
   one `tsc` step of seconds.
2. **Kysely, not an ORM.** Kysely is a query *builder*: the SQL you would have written, with
   types. It takes the existing `pg` Pool through `PostgresDialect`, so `PG_POOL_MAX`, the
   pool's `'error'` listener (gotcha 2c) and the Supabase connection are unchanged. An ORM
   (Prisma, TypeORM) brings its own connection management and query engine, and Prisma a
   binary in the image — both changes to how the database is reached.
3. **Types generated from the local database, never production.** `kysely-codegen` against
   a database built by `tools/local-db.sh load`, which is the migrations replayed. Generated
   into `db/schema.d.ts` and committed. A CI step regenerates and diffs, so a migration that
   is not reflected in the types fails the build. (That needs a Postgres in CI —
   REARCH-08.)
4. **Column names stay as they are.** The camelCase columns stay quoted camelCase; Kysely
   quotes every identifier, which is what removes the folding. No `CamelCasePlugin` — it
   assumes a snake_case schema. Renaming columns is not this package.

## What to do

**Step 0 — the safety net (REARCH-08).** `tools/query-snapshot.js`: given a model function
and a list of argument sets, run it against the local database and write the result —
keys, values *and* order — to a file. Run before converting a function, run after,
compare. This is the method that proved HARD-19's 177 alias rewrites inert (421 keys
snapshotted before and after), extended from keys to values. A conversion is done when the
snapshots are identical. "Tests pass" is not the criterion: 37 suites mock the database and
cannot see a query change at all.

**Step 1 — infrastructure, one PR.**

- `db/index.js`: one `Kysely<DB>` over the *existing* Pool from `db_connect.js`.
- **A transaction bridge.** `db.withTransaction(fn)` hands `fn` a client that old code calls
  as `conn.query(sql, params)`. During the conversion a transaction will contain both old and
  converted functions, so the same checked-out client must also be reachable as a Kysely
  instance. Build it once: a Kysely over a single-connection driver wrapping that client,
  passed alongside `conn`. Without this, converting one function inside a transaction would
  silently move it onto a different connection — outside the transaction. **Test this with
  a rollback**: write through both, throw, confirm neither write survives.
- `db/encrypted.js`: `encrypt(value)` / `decrypt(column)` expressions that bind `DB_PI_KEY`
  as a parameter and cannot do otherwise. Every `pgp_sym_*` call (7 model files) goes
  through these. This replaces the job `no-secrets-in-sql.test.js` does by inspection.
- A lint rule (or a small test, matching this repo's style) that fails on `sql.raw(` and on
  a `sql` template whose result is not typed (`sql<Row>`), outside an allowlist. `sql.raw` is
  how string-built SQL gets back in.
- `tsc --noEmit --checkJs` in `cloudbuild.yaml`, scoped to `db/` and converted files.

**Step 2 — convert, a model file per PR.** Smallest and simplest first, to settle the
idioms before the hard ones: `auth`, `season` (except `getAll`), `siteSettings`, `venue`,
`division`, `emailEvent`, `invoiceRun`, `socialToken`, `socialResultPost`,
`threadsResultPost`, `homepageContent`, `spamControls`, `registrationRequest`, `club`,
`teams`, `game`, `liveScorecard`, `roster`, `clubRegistration`, `league`, then `players`
and `fixture` last — the biggest, with the most dynamically assembled SQL.

For each function:

1. Snapshot it (step 0) over argument sets that reach every branch. A function that builds
   its `WHERE` from a filter object (`getFixtureDetails`, `getAllFixtureDetails`) needs a set
   per filter.
2. Rewrite with Kysely. Dynamic filters become `.$if(cond, qb => qb.where(…))` — this is
   where the conversion buys the most: today they push SQL fragments onto an array.
3. **Return the same shape, folded keys included.** If a function returns `clubsecemail`
   today, the converted one aliases to `clubsecemail`. Callers do not change in this
   package. Fixing a name is a separate, later commit — with the caveat below.
4. Snapshot again; identical or it is not done.
5. Where the old function had a mocked unit test, add a database test (REARCH-08) and keep
   the mock test only if it tests something other than the SQL.

**Step 3 — remove the wrapper.** When no model calls `conn.query` with a string, delete
`pgify`, `pgQuery` and the `[rows]` shim. `utils/sqlScan.js` stays (the migration runner
uses it). The three guards are then either still meaningful or retired *with a note saying
what replaced them* — not silently deleted.

## The limit, stated up front

**Types reach JavaScript, not EJS.** A controller reading `row.clubSecEmail` stops
compiling; a template doing `<%= row.clubSecEmail %>` does not. Most of this codebase's
blank-cell bugs were in templates. So:

- `tools/key-contract.js` stays, because it reads `views/`.
- Before renaming any returned key, render the pages that use it and compare
  (CLAUDE.md's *— real render* pattern), or type the view's locals at the controller with a
  JSDoc `@typedef` so at least the hand-off is checked.

## Window

In-season OK: every conversion is proven identical on real data and reverted by one
deploy. **Except** the functions `full_fixture_post` and `email-scorecard` call
(`Fixture` writes, `scorecardstore` writes) — leave those to the off-season, where a mistake
does not cost a Tuesday night's results.

## Acceptance criteria

- Every model function outside REARCH-02's 14 goes through Kysely or a typed `sql<Row>`.
- `pgify` / `pgQuery` deleted; `grep -rn "\.query(\`" models` finds nothing.
- A snapshot pair on file for every converted function, identical.
- `tsc --noEmit --checkJs` passes in CI over `db/` and `models/`.
- The transaction bridge has a rollback test that fails if the bridge is removed.
- `node tools/key-contract.js` reports no new suspects; `--check all` unchanged.
- Cost: no runtime change (one dependency, no network); CI gains a `tsc` step.

## Out of scope

- The 14 season-switched functions, and `players.getPlayerGameData` (REARCH-02).
- Renaming columns or returned keys (REARCH-03 does the one that matters).
- Controllers and views, beyond what a changed import requires.
- `tools/` and `scripts/` — they can adopt the builder later; `dbq.js` takes free SQL by
  design.
