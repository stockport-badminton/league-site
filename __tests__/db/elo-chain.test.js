// utils/eloChain.rerateFrom against a real Postgres (REARCH-01 step 3's prerequisite).
//
// Its own two queries — the advisory lock and the read of the chain's games — are on the
// MySQL-shaped wrapper, on the transaction's `conn`, and the unit test (elo-chain.test.js)
// fakes them. This runs them, and everything the walk does with them, for real.
//
// Fixture.getFixtureDetails and Player.getSeasonRanks are read once here and handed back
// by a spy. rerateFrom calls them on the module-wide pool from INSIDE its transaction,
// which in production borrows a second connection and here, on the one-connection
// harness, waits forever (helpers/onePool.js says why). The data is the same rows they
// return; only the connection differs. Everything else — the lock, the games read,
// getRatingStateBefore, updateEloBatch, refreshRatings — runs on the transaction.
const { Client } = jest.requireActual('pg');
const db = require('../../db_connect');
const Fixture = require('../../models/fixture');
const Player = require('../../models/players');
const { rerateFrom } = require('../../utils/eloChain');
const { recalcSeasonElo } = require('../../controllers/playerController');

const run = (text, params) => db.otherConnect().then(c => c.query(text, params)).then(([r]) => [...r]);

const ELO = ['homePlayer1Start', 'homePlayer2Start', 'awayPlayer1Start', 'awayPlayer2Start',
  'homePlayer1End', 'homePlayer2End', 'awayPlayer1End', 'awayPlayer2End'];
const LOCK_KEY = 20261021; // utils/eloChain.js

let season;
const eloOf = async ids => run(`SELECT id, ${ELO.map(c => `"${c}"`).join(', ')} FROM game
  WHERE fixture = ANY(?::int[]) ORDER BY id`, [ids]);

beforeEach(async () => {
  season = await Fixture.getFixtureDetails({ status: 'complete' });
  const ranks = await Player.getSeasonRanks();
  jest.spyOn(Fixture, 'getFixtureDetails').mockResolvedValue(season);
  jest.spyOn(Player, 'getSeasonRanks').mockResolvedValue(ranks);
});

afterEach(() => jest.restoreAllMocks());

describe('eloChain.rerateFrom', () => {
  // The starting state is the backfill's (recalcSeasonElo), not a walk of rerateFrom's
  // own: eloChain promises to agree with the backfill exactly, and a reference computed
  // by the code under test would agree with any mistake it made twice (reading a
  // fixture's games in the wrong order, say). The seed has no earlier seasons, so the
  // backfill's season-start games count of 0 is everyone's lifetime count too.
  beforeEach(() => recalcSeasonElo());

  it('has a season of complete fixtures with games to work on', async () => {
    expect(season.length).toBeGreaterThanOrEqual(3);
    const rated = await eloOf(season.map(f => f.id));
    expect(rated.length).toBeGreaterThan(0);
    expect(rated.every(g => g.homePlayer1End > 0)).toBe(true);
  });

  it('agrees with the backfill: nothing to change from the first fixture on', async () => {
    const r = await rerateFrom(season[0].id, { dryRun: true });
    expect(r).toMatchObject({ games: 0, dryRun: true });
  });

  // A result rated against stale history: its stored ratings are wrong. The walk re-rates
  // it, follows its players forward, and must leave the season exactly as a backfill does.
  it('restores a fixture rated out of order, and leaves every other game as the backfill had it', async () => {
    const ids = season.map(f => f.id);
    const before = await eloOf(ids);
    const late = season[1];
    await run(`UPDATE game SET ${ELO.map(c => `"${c}" = "${c}" + 37`).join(', ')} WHERE fixture = ?`, [late.id]);
    expect(await eloOf(ids)).not.toEqual(before);

    const r = await rerateFrom(late.id);
    expect(r.games).toBe((await run('SELECT count(*)::int AS n FROM game WHERE fixture = ?', [late.id]))[0].n);
    expect(r.maxShift).toBe(37);
    expect(await eloOf(ids)).toEqual(before);
  });

  it('skips a fixture that is not a complete one this season', async () => {
    expect(await rerateFrom(999999, { dryRun: true })).toMatchObject({ fixtures: 0, skipped: expect.any(String) });
  });

});

// Not after a backfill: the lock is transaction-scoped, and on this harness every "commit"
// is a savepoint inside the test's own transaction, so a lock taken by a walk earlier in
// the same test is held until the test ends and the other session would wait forever.
describe('eloChain.rerateFrom: the advisory lock', () => {
  // Two publishes at once must not walk the same fixtures together.
  it('waits for the advisory lock while another session holds it', async () => {
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT pg_advisory_xact_lock($1::bigint)', [LOCK_KEY]);
      let settled = false;
      const walk = rerateFrom(season[0].id, { dryRun: true }).then(r => { settled = true; return r; });
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(settled).toBe(false);
      await other.query('COMMIT');
      expect(await walk).toMatchObject({ dryRun: true });
    } finally {
      await other.end();
    }
  });
});
