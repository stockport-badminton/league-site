// What the publish path reads a player's previous rating from (Player.getPrevRating),
// against a real Postgres. Ported from __tests__/unit/elo-season-context.test.js, which
// checked the same behaviour by reading the SQL a faked database was handed (REARCH-01,
// Dec 2026). Passed against the string query first, then unchanged against the typed one.
//
// The bugs these pin: the lookup inner-joined player -> team, so a player with no current
// team lost their history and restarted at 1500; and it took the latest game FIRST and
// discarded it if unrated SECOND, so a void fixture or walkover reset a player to 1500.
const db = require('../../db_connect');
const Player = require('../../models/players');

const run = (text, params) => db.otherConnect().then(c => c.query(text, params)).then(([r]) => [...r]);

// A player's latest End rating in a completed fixture before `before`, worked out a
// different way from the model (one row per slot), so the test is not the query checking
// itself.
const latestEnd = async (id, before) => (await run(`
  SELECT s.rating, f.date FROM game g JOIN fixture f ON f.id = g.fixture
  CROSS JOIN LATERAL (VALUES (g."homePlayer1", g."homePlayer1End", 1), (g."homePlayer2", g."homePlayer2End", 2),
                             (g."awayPlayer1", g."awayPlayer1End", 3), (g."awayPlayer2", g."awayPlayer2End", 4)) s(pid, rating, slot)
  WHERE s.pid = ? AND f.status = 'complete' AND s.rating > 0 AND f.date < ?
  ORDER BY f.date DESC, g.id DESC, s.slot ASC LIMIT 1`, [id, before]))[0];

const LATER = '2100-01-01';
let P;
beforeEach(async () => {
  await run(`UPDATE game SET "homePlayer1End" = 1000 + id, "homePlayer2End" = 2000 + id,
                             "awayPlayer1End" = 3000 + id, "awayPlayer2End" = 4000 + id`);
  // A player with at least two completed games, so "the one before the latest" exists.
  [{ id: P }] = await run(`SELECT g."homePlayer1" AS id FROM game g JOIN fixture f ON f.id = g.fixture
    WHERE f.status = 'complete' AND g."homePlayer1" > 0 GROUP BY 1 HAVING count(*) > 1 ORDER BY 1 LIMIT 1`);
});
afterEach(() => jest.restoreAllMocks());

describe('Player.getPrevRating', () => {
  it("takes the latest rating, and the rank from the season being replayed", async () => {
    jest.spyOn(Player, 'getSeasonRanks').mockResolvedValue({ [P]: 4 });
    const out = await Player.getPrevRating(LATER, { [P]: {} }, { season: '20212022', fallbackRank: 2 });
    const expected = await latestEnd(P, LATER);
    expect(out[P]).toEqual({ rating: expected.rating, date: expected.date, rank: 4 });
    expect(Player.getSeasonRanks).toHaveBeenCalledWith('20212022', [P]);
  });

  it('does not need the player to have a team', async () => {
    await run('UPDATE player SET team = NULL WHERE id = ?', [P]);
    const out = await Player.getPrevRating(LATER, { [P]: {} });
    expect(out[P].rating).toBe((await latestEnd(P, LATER)).rating);
  });

  it('only counts games before the date', async () => {
    const latest = await latestEnd(P, LATER);
    const out = await Player.getPrevRating(latest.date, { [P]: {} });
    const earlier = await latestEnd(P, latest.date);
    expect(out[P].rating).toBe(earlier ? earlier.rating : 1500);
    expect(out[P].rating).not.toBe(latest.rating);
  });

  it('skips an unrated game rather than letting it reset the player to 1500', async () => {
    const latest = await latestEnd(P, LATER);
    await run(`UPDATE game g SET "homePlayer1End" = 0 FROM fixture f
               WHERE f.id = g.fixture AND g."homePlayer1" = ? AND f.date = ?`, [P, latest.date]);
    const out = await Player.getPrevRating(LATER, { [P]: {} });
    const expected = await latestEnd(P, LATER);
    expect(expected.rating).not.toBe(latest.rating);
    expect(out[P].rating).toBe(expected.rating);
  });

  it("gives a player with no rated game 1500 and the fixture's rank, not Premier", async () => {
    await run(`INSERT INTO player (id, first_name, family_name, gender, club) VALUES (9201, 'No', 'Games', 'Male', 63)`);
    jest.spyOn(Player, 'getSeasonRanks').mockResolvedValue({});
    const out = await Player.getPrevRating(LATER, { 9201: {} }, { season: '20212022', fallbackRank: 3 });
    expect(out[9201]).toEqual({ rating: 1500, date: '2020-01-01 00:00:00', rank: 3 });
  });

  it('gives a placeholder player the defaults', async () => {
    const out = await Player.getPrevRating(LATER, { 0: {} }, { fallbackRank: 2 });
    expect(out[0]).toMatchObject({ rating: 1500, rank: 2 });
  });
});
