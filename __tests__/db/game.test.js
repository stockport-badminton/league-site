// models/game.js's writes against a real Postgres (REARCH-01): the publish path's batch
// insert and ELO batch update, the ELO backfill's single update, and the two resets.
const db = require('../../db_connect');
const Game = require('../../models/game');

const run = (text, params) => db.otherConnect().then(c => c.query(text, params)).then(([r]) => [...r]);

const ELO = ['homePlayer1Start', 'homePlayer2Start', 'awayPlayer1Start', 'awayPlayer2Start',
  'homePlayer1End', 'homePlayer2End', 'awayPlayer1End', 'awayPlayer2End'];
const eloSum = where => run(`SELECT count(*)::int AS n, COALESCE(sum(${ELO.map(c => `"${c}"`).join(' + ')}), 0)::int AS total
  FROM game g JOIN fixture f ON f.id = g.fixture ${where}`);

describe('game writes', () => {
  // Every seed game gets a rating, so a reset has something to clear.
  beforeEach(() => run(`UPDATE game SET ${ELO.map(c => `"${c}" = 1500`).join(', ')}`));

  it('updateById writes the columns given, and writes undefined as NULL', async () => {
    const [{ id }] = await run('SELECT id FROM game ORDER BY id LIMIT 1');
    await Game.updateById({ homePlayer1Start: 1510, homePlayer1End: undefined }, id);
    const [g] = await Game.getByFixture((await run('SELECT fixture FROM game WHERE id = ?', [id]))[0].fixture);
    const mine = (await run('SELECT "homePlayer1Start", "homePlayer1End", "homePlayer2Start" FROM game WHERE id = ?', [id]))[0];
    expect(mine).toEqual({ homePlayer1Start: 1510, homePlayer1End: null, homePlayer2Start: 1500 });
    expect(g).toBeDefined();
  });

  it('resetSeasonElo clears only completed fixtures inside the season window', async () => {
    const [season] = await run(`SELECT s.name FROM season s
      WHERE EXISTS (SELECT 1 FROM fixture f JOIN game g ON g.fixture = f.id
                    WHERE f.date > s."startDate" AND f.date < s."endDate" AND f.status = 'complete')
      ORDER BY s."startDate" DESC LIMIT 1`);
    const window = `JOIN season s ON f.date > s."startDate" AND f.date < s."endDate" AND s.name = '${season.name}'`;
    const outside = await eloSum(`WHERE g.id NOT IN (SELECT g2.id FROM game g2 JOIN fixture f ON f.id = g2.fixture ${window} WHERE f.status = 'complete')`);
    expect((await eloSum(`${window} WHERE f.status = 'complete'`))[0].total).toBeGreaterThan(0);

    await Game.resetSeasonElo(season.name);

    expect((await eloSum(`${window} WHERE f.status = 'complete'`))[0].total).toBe(0);
    expect(await eloSum(`WHERE g.id NOT IN (SELECT g2.id FROM game g2 JOIN fixture f ON f.id = g2.fixture ${window} WHERE f.status = 'complete')`))
      .toEqual(outside);
  });

  it('resetAllElo clears every game', async () => {
    await Game.resetAllElo();
    expect((await eloSum(''))[0].total).toBe(0);
  });

  it('getSeasonGamesOrdered returns rated games in date order, as integers', async () => {
    const [season] = await run(`SELECT s.name FROM season s ORDER BY s."startDate" DESC LIMIT 1`);
    const games = await Game.getSeasonGamesOrdered(season.name);
    for (let i = 1; i < games.length; i++) expect(games[i].date >= games[i - 1].date).toBe(true);
    for (const g of games) expect(Number.isInteger(g.homePlayer1Start)).toBe(true);
  });

  // The publish path (REARCH-01, Dec 2026). Written against the string queries first.
  const COLS = ['homePlayer1', 'homePlayer2', 'awayPlayer1', 'awayPlayer2', 'homeScore', 'awayScore', 'fixture', 'gameType', ...ELO];

  async function aGame() {
    const [g] = await run('SELECT * FROM game ORDER BY id LIMIT 1');
    return g;
  }

  it('createBatch inserts every row, each value in its own column, from strings as a form posts them', async () => {
    const g = await aGame();
    const before = (await run('SELECT count(*)::int AS n FROM game WHERE fixture = ?', [g.fixture]))[0].n;
    const row = (i) => ({
      homePlayer1: String(g.homePlayer1), homePlayer2: String(g.homePlayer2),
      awayPlayer1: String(g.awayPlayer1), awayPlayer2: String(g.awayPlayer2),
      homeScore: String(21 - i), awayScore: String(10 + i), fixture: g.fixture, gameType: 'FirstMens',
      homePlayer1Start: 1501 + i, homePlayer2Start: 1502, awayPlayer1Start: 1503, awayPlayer2Start: 1504,
      homePlayer1End: 1511 + i, homePlayer2End: 1512, awayPlayer1End: 1513, awayPlayer2End: 1514,
    });
    await Game.createBatch({ tablename: 'game', fields: COLS, data: [row(0), row(1)] });
    const added = await run(`SELECT ${COLS.map(c => `"${c}"`).join(', ')} FROM game WHERE fixture = ? ORDER BY id DESC LIMIT 2`, [g.fixture]);
    expect((await run('SELECT count(*)::int AS n FROM game WHERE fixture = ?', [g.fixture]))[0].n).toBe(before + 2);
    expect(added.reverse()).toEqual([0, 1].map(i => ({ ...row(i),
      homePlayer1: g.homePlayer1, homePlayer2: g.homePlayer2, awayPlayer1: g.awayPlayer1, awayPlayer2: g.awayPlayer2,
      homeScore: 21 - i, awayScore: 10 + i })));
  });

  it('createBatch refuses something that is not an object', async () => {
    await expect(Game.createBatch(null)).rejects.toThrow('not object');
  });

  it('updateEloBatch writes the eight ELO columns of each game given, and nothing else', async () => {
    const games = await run('SELECT * FROM game ORDER BY id LIMIT 3');
    const writes = games.slice(0, 2).map((g, i) => ({ id: g.id, ...Object.fromEntries(ELO.map((c, j) => [c, 1600 + 10 * i + j])) }));
    await Game.updateEloBatch(writes);
    const after = await run('SELECT * FROM game WHERE id = ANY(?::int[]) ORDER BY id', [games.map(g => g.id)]);
    expect(after[0]).toEqual({ ...games[0], ...writes[0] });
    expect(after[1]).toEqual({ ...games[1], ...writes[1] });
    expect(after[2]).toEqual(games[2]);
  });

  it('updateEloBatch with nothing to write does nothing', async () => {
    await expect(Game.updateEloBatch([])).resolves.toBeUndefined();
    await expect(Game.updateEloBatch(undefined)).resolves.toBeUndefined();
  });

  it('createBatch writes games only', async () => {
    await expect(Game.createBatch({ tablename: 'player', fields: ['id'], data: [{ id: 1 }] })).rejects.toThrow('writes games');
  });

  // Given the transaction's trx, both writes are inside it: the publish path relies on a
  // failure after them undoing them (a result with no games was the bug that started it).
  it('createBatch and updateEloBatch, given trx, roll back with the transaction', async () => {
    const g = await aGame();
    const count = async () => (await run('SELECT count(*)::int AS n FROM game WHERE fixture = ?', [g.fixture]))[0].n;
    const before = await count();
    const data = [{ ...Object.fromEntries(COLS.map(c => [c, g[c]])), gameType: 'FirstMens' }];
    await expect(db.withTransaction(async (conn, trx) => {
      await Game.createBatch({ tablename: 'game', fields: COLS, data }, trx);
      await Game.updateEloBatch([{ id: g.id, ...Object.fromEntries(ELO.map(c => [c, 1999])) }], trx);
      expect(await trx.selectFrom('game').select('homePlayer1End').where('id', '=', g.id).executeTakeFirst())
        .toEqual({ homePlayer1End: 1999 });
      throw new Error('after the writes');
    })).rejects.toThrow('after the writes');
    expect(await count()).toBe(before);
    expect((await aGame()).homePlayer1End).toBe(g.homePlayer1End);
  });
});


// /dev/elo-raw's read (REARCH-01 step 3: it was the controller's own string query).
describe('getEloHistory', () => {
  it("returns each of a player's games oldest first, with the slot they filled and its ratings", async () => {
    const [g] = await run(`SELECT g.id, g.fixture, g."awayPlayer1" AS p FROM game g
      WHERE g."awayPlayer1" IS NOT NULL ORDER BY g.id LIMIT 1`);
    await run('UPDATE game SET "awayPlayer1Start" = 1601, "awayPlayer1End" = 1612 WHERE id = ?', [g.id]);

    const rows = await Game.getEloHistory(g.p);
    expect(rows.find(r => r.gameId === g.id)).toMatchObject(
      { fixtureId: g.fixture, slot: 'awayPlayer1', startVal: 1601, endVal: 1612 });

    const [{ n }] = await run(`SELECT count(*)::int AS n FROM game WHERE ? IN
      ("homePlayer1", "homePlayer2", "awayPlayer1", "awayPlayer2")`, [g.p]);
    expect(rows).toHaveLength(n);
    for (const r of rows) {
      const [slot] = await run('SELECT "homePlayer1", "homePlayer2", "awayPlayer1", "awayPlayer2" FROM game WHERE id = ?', [r.gameId]);
      expect(slot[r.slot]).toBe(g.p);
    }
    const order = rows.map(r => [new Date(r.date).getTime(), r.gameId]);
    expect(order).toEqual([...order].sort((a, b) => a[0] - b[0] || a[1] - b[1]));
  });

  it('returns nothing for a player with no games', async () => {
    expect(await Game.getEloHistory(999999)).toEqual([]);
  });
});
