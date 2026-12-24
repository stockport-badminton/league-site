// The ELO backfill replays every season since 2018/19, and two of its inputs were read
// from the LIVE tables rather than the season being replayed. Both failed silently —
// the backfill ran to completion, printed counts, and produced plausible numbers:
//
//   - The fixture list inner-joined the live `division` table. It has no Division 4
//     (id 11), so every Division 4 fixture of 2018/19 and 2019/20 simply was not in the
//     list — about 2,500 games never rated, and the players in them started 2021/22 as
//     if new.
//   - A player's division rank, which drives the reserving adjustment, came from their
//     CURRENT team. In 2021/22, 268 of the 387 players who played are registered in a
//     different division today.
//
// And the live publish path read a player's previous rating by taking their latest game
// FIRST and discarding it if unrated SECOND, so a void fixture or walkover in someone's
// recent history reset them to 1500.
//
// What is left here needs no database: the season name is refused before any query. The
// rest moved to __tests__/db/ (see below).

jest.mock('../../db_connect.js', () => {
  const state = { log: [], respond: () => [] };
  return {
    __state: state,
    isObject: o => o === Object(o),
    otherConnect: async () => ({
      query: jest.fn(async (sql, params) => {
        const flat = sql.replace(/\s+/g, ' ').trim();
        state.log.push({ sql: flat, params });
        const rows = state.respond(flat, params) || [];
        rows.affectedRows = rows.length;
        return [rows];
      }),
    }),
  };
});

const db = require('../../db_connect.js');
const Player = require('../../models/players');
const seasonModel = require('../../models/season');

beforeEach(() => {
  db.__state.log = [];
  db.__state.respond = () => [];
});

// Which season's tables the fixture list and the season ranks read is tested against a
// real Postgres, in __tests__/db/season-history-readers.test.js: both read the season
// history views since REARCH-02, and getSeasonRanks is on the typed query layer.

describe('Player.getSeasonRanks', () => {
  it('refuses a malformed season before it reaches the database', async () => {
    await expect(Player.getSeasonRanks('2021 AS x --')).rejects.toThrow(/invalid season/);
    expect(db.__state.log).toHaveLength(0);
  });
});

// getPrevRating and refreshRatings were checked here by reading the SQL a faked database
// was handed. Since REARCH-01 converted them (Dec 2026) they are tested against a real
// Postgres instead: __tests__/db/elo-prev-rating.test.js and players-writes.test.js.

// Keeps the fake honest: current() must not be one of the archive seasons used above,
// or "current season reads live tables" would be testing the wrong branch.
it('the current season is not one of the archived seasons these tests use', () => {
  expect(['20182019', '20212022', '20172018']).not.toContain(seasonModel.current());
});
