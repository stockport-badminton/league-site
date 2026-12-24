// The weekly digest's orphan-drafts check (tools/audit/checks.js) against a real Postgres.
//
// Racketeers A and Macclesfield A withdrew on 1 Dec 2026. The withdrawal voids every
// fixture of the season, played ones included, and the next digest reported all six of
// their filed scorecards as matching no fixture. Each one had its fixture, its score and
// its 18 game rows: void is a result set aside on purpose, not one that went missing.
const db = require('../../db_connect');
const checks = require('../../tools/audit/checks');

const run = (text, params) => db.otherConnect().then(c => c.query(text, params)).then(([r]) => [...r]);

const H = 1001, A = 1002;

beforeEach(async () => {
  const [club] = await run('SELECT id, venue FROM club WHERE venue IS NOT NULL AND id <> 63 ORDER BY id LIMIT 1');
  await run(`INSERT INTO team (id, name, club, venue, rank, division) VALUES
    (${H}, 'Audithome A', ${club.id}, ${club.venue}, 1, NULL), (${A}, 'Auditaway A', ${club.id}, ${club.venue}, 2, NULL)`);
});

const fixture = (id, days, status, home = null, away = null) => run(
  `INSERT INTO fixture (id, "homeTeam", "awayTeam", date, status, "homeScore", "awayScore")
   VALUES (?, ?, ?, date_trunc('day', now()) + make_interval(days => ?), ?, ?, ?)`,
  [id, H, A, days, status, home, away]);

// A draft dated `days` from today for the test pairing, every NOT NULL column zero.
async function draft(days) {
  const cols = await run(`SELECT column_name FROM information_schema.columns
    WHERE table_name = 'scorecardstore' AND is_nullable = 'NO' AND column_default IS NULL`);
  const row = Object.assign(Object.fromEntries(cols.map(c => [c.column_name, 0])),
    { homeTeam: H, awayTeam: A, email: 'captain@example.invalid', 'scoresheet-url': '' });
  const keys = Object.keys(row);
  const [{ id }] = await run(`INSERT INTO scorecardstore (${keys.map(k => `"${k}"`).join(',')}, date)
    VALUES (${keys.map(() => '?').join(',')}, date_trunc('day', now()) + make_interval(days => ?)) RETURNING id`,
  [...Object.values(row), days]);
  return id;
}

// Only this test's drafts: the local database may hold orphans of its own.
const orphans = async (ids) => (await run(checks.get('orphan-drafts').sql))
  .map(r => r.draft).filter(d => ids.includes(d));

describe('orphan-drafts', () => {
  it('does not report a scorecard whose fixture was voided by a withdrawal', async () => {
    await fixture(1001, -14, 'void', 12, 6);
    const id = await draft(-14);
    expect(await orphans([id])).toEqual([]);
  });

  it('still reports a scorecard with no fixture, or only an unplayed one', async () => {
    await fixture(1002, -7, 'outstanding');
    const unplayed = await draft(-7);
    const none = await draft(-30);
    expect((await orphans([unplayed, none])).sort()).toEqual([unplayed, none].sort());
  });

  it('does not report one whose fixture is complete', async () => {
    await fixture(1003, -21, 'complete', 10, 8);
    const id = await draft(-21);
    expect(await orphans([id])).toEqual([]);
  });
});

// The weekly digest and `dbq --check all` call runAll with no connection: it reads the
// pool directly rather than through db_connect's wrapper (REARCH-01 step 3).
describe('runAll', () => {
  it('runs every SQL check without a connection being handed in', async () => {
    const results = await checks.runAll();
    expect(results.map(r => r.name)).toEqual(checks.all().map(c => c.name));
    // Only the SQL ones: a check that brings its own run() reads S3, not the database.
    const sqlChecks = new Set(checks.all().map(c => checks.get(c.name)).filter(c => !c.run).map(c => c.name));
    expect(results.filter(r => sqlChecks.has(r.name) && r.error)).toEqual([]);
  });
});
