// The publish path's own fixture functions against a real Postgres (REARCH-01, Dec 2026):
// finding the fixture a result belongs to, writing the result, and filing and superseding
// a draft. Written and passed against the string queries first, then run unchanged against
// the typed ones. createScorecard's id and supersedeEarlierDrafts' count are in
// fixture.test.js.
const db = require('../../db_connect');
const Fixture = require('../../models/fixture');
const Season = require('../../models/season');

const run = (text, params) => db.otherConnect().then(c => c.query(text, params)).then(([r]) => [...r]);

const H = 1001, A = 1002;
let DIVISION;
beforeEach(async () => {
  await run(`INSERT INTO season (id, name, "startDate", "endDate", label)
    SELECT 1001, ?, now() - interval '120 days', now() + interval '300 days', 'test'
    WHERE NOT EXISTS (SELECT 1 FROM season WHERE name = ?)`, [Season.current(), Season.current()]);
  const [club] = await run('SELECT id, venue FROM club WHERE venue IS NOT NULL AND id <> 63 ORDER BY id LIMIT 1');
  const [division] = await run('SELECT id, name, rank FROM division ORDER BY id LIMIT 1');
  DIVISION = division;
  await run(`INSERT INTO team (id, name, club, venue, rank, division) VALUES
    (${H}, 'Pubhome A', ${club.id}, ${club.venue}, 1, ${division.id}), (${A}, 'Pubaway A', ${club.id}, ${club.venue}, 2, ${division.id})`);
});

const start = `(SELECT "startDate" FROM season WHERE name = '${Season.current()}')`;
async function fixture(id, days, status = 'outstanding', home = H, away = A) {
  await run(`INSERT INTO fixture (id, "homeTeam", "awayTeam", date, status) VALUES (?, ?, ?, ${start} + make_interval(days => ?), ?)`,
    [id, home, away, days, status]);
}

describe('getFixturesForTeams', () => {
  it("returns the pairing's fixtures this season, newest first, the later id first on a tie", async () => {
    await fixture(9101, 10, 'rearranged');
    await fixture(9102, 20);
    await fixture(9103, 20, 'complete');
    await fixture(9104, -5);                // before the season: not this season's
    await fixture(9105, 30, 'outstanding', A, H);  // the return fixture: the other pairing
    const rows = await Fixture.getFixturesForTeams({ homeTeam: H, awayTeam: A });
    expect(rows.map(r => r.id)).toEqual([9103, 9102, 9101]);
    expect(Object.keys(rows[0]).sort()).toEqual(['awayScore', 'date', 'homeScore', 'id', 'name', 'rank', 'status']);
    expect(rows[0]).toMatchObject({ status: 'complete', name: DIVISION.name, rank: DIVISION.rank });
    expect(rows[0].date).toBeInstanceOf(Date);
  });

  it('takes ids as a form posts them, and refuses something that is not an object', async () => {
    await fixture(9106, 15);
    expect((await Fixture.getFixturesForTeams({ homeTeam: String(H), awayTeam: String(A) })).map(r => r.id)).toEqual([9106]);
    await expect(Fixture.getFixturesForTeams(null)).rejects.toThrow('not object');
  });
});

describe('updateById', () => {
  it('writes the columns given and reports one row', async () => {
    await fixture(9111, 10);
    const result = await Fixture.updateById({ homeScore: 11, awayScore: 7, status: 'complete' }, 9111);
    expect(result.affectedRows).toBe(1);
    expect(await run('SELECT "homeScore", "awayScore", status FROM fixture WHERE id = 9111'))
      .toEqual([{ homeScore: 11, awayScore: 7, status: 'complete' }]);
  });

  // fixtureController's date change answers 404 on this.
  it('reports no rows for a fixture that does not exist', async () => {
    expect((await Fixture.updateById({ date: '2027-01-01 00:00:00' }, 999999)).affectedRows).toBe(0);
  });

  it('writes an undefined value as NULL, and an id as a string', async () => {
    await fixture(9112, 10, 'complete');
    await run('UPDATE fixture SET "homeScore" = 3 WHERE id = 9112');
    await Fixture.updateById({ homeScore: undefined }, '9112');
    expect(await run('SELECT "homeScore" FROM fixture WHERE id = 9112')).toEqual([{ homeScore: null }]);
  });

  it('refuses something that is not an object', async () => {
    await expect(Fixture.updateById(null, 1)).rejects.toThrow('not object');
  });
});

describe('the draft', () => {
  async function draftRow(extra) {
    const cols = await run(`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'scorecardstore' AND is_nullable = 'NO' AND column_default IS NULL`);
    return Object.assign(Object.fromEntries(cols.map(c => [c.column_name, 0])), extra);
  }

  it('createScorecard writes an undefined value as NULL', async () => {
    const [{ id }] = await Fixture.createScorecard(await draftRow({ homeTeam: H, awayTeam: A, date: '2027-02-10', email: undefined }));
    expect(await run('SELECT email, "homeTeam" FROM scorecardstore WHERE id = ?', [id])).toEqual([{ email: null, homeTeam: H }]);
  });

  it('getScorecardById returns the row in an array, and nothing for no row', async () => {
    const [{ id }] = await Fixture.createScorecard(await draftRow({ homeTeam: H, awayTeam: A, date: '2027-02-10' }));
    const rows = await Fixture.getScorecardById(String(id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, homeTeam: H, awayTeam: A });
    expect(await Fixture.getScorecardById(999999)).toHaveLength(0);
  });

  it('supersedeEarlierDrafts marks only the same pairing on the same date, every earlier one at the newest', async () => {
    const file = async (extra) => (await Fixture.createScorecard(await draftRow({ homeTeam: H, awayTeam: A, date: '2027-02-10', ...extra })))[0].id;
    const first = await file(), second = await file(), otherDay = await file({ date: '2027-02-11' }), reversed = await file({ homeTeam: A, awayTeam: H });
    const newest = await file();
    expect(await Fixture.supersedeEarlierDrafts(newest, { homeTeam: H, awayTeam: A, date: '2027-02-10' })).toBe(2);
    for (const id of [first, second]) expect(await Fixture.getDraftSupersession(id)).toEqual({ id, supersededBy: newest });
    for (const id of [otherDay, reversed, newest]) expect(await Fixture.getDraftSupersession(id)).toEqual({ id, supersededBy: null });
    expect(await Fixture.supersedeEarlierDrafts(newest, { homeTeam: H, awayTeam: A, date: '2027-02-10' })).toBe(2);
    expect(await Fixture.getDraftSupersession(999999)).toBeNull();
  });
});
