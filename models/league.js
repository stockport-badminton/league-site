// @ts-check
var db = require('../db_connect.js');
var seasonModel = require('./season');
const { sql } = require('kysely');
const { kysely, decrypt } = require('../db');
const config = require('../config');

// REARCH-01: on the typed query layer. The three standings queries are typed `sql`
// templates — their SQL kept as it was (Nov 2026), since a nested UNION ALL rebuilt as
// builder calls would be harder to read and easier to get wrong. getLeagueTable and
// getAllLeagueTables read a season's teams and divisions from team_at / division_at
// (REARCH-02), with the season bound like any other value. getAnnualInvoices waited on
// season."clubFee" being in a migration (026).

/** @typedef {import('kysely').Kysely<import('../db/schema').DB>} Q */

// A withdrawn team is out of the live league table (HARD-10) — clearing its division
// already drops it, since every table query INNER JOINs division, but the filter is
// stated as well so a division re-entered on the edit form cannot quietly put a
// withdrawn team back in the standings.
//
// It applies to the current season only. A team that folds in February must still
// appear in the tables for the seasons it actually played — that is the whole reason the
// row is kept rather than deleted — and the older seasons' history has no `withdrawn`.
/** @typedef {import('kysely').RawBuilder<unknown>} Fragment */
/** @param {string} season @returns {Fragment} */
function WITHDRAWN_FILTER(season) {
  return season === seasonModel.current()
    ? /** @type {Fragment} */ (sql` AND team.withdrawn IS NULL`)
    : /** @type {Fragment} */ (sql``)
}

// SUM over integers is a bigint, which pg hands back as a string; the pages print it.
/** @typedef {{ name: string, played: string, gamesWon: string, gamesLost: string }} TableRow */
/** @typedef {TableRow & { divisionName: string, division: number, divRank: number | null }} AllTablesRow */

/** @param {string} division @param {string} [season] */
exports.getLeagueTable = async function(division, season) {
  // A malformed season is a 404 (models/season.js), not a query for no rows.
  const resolvedSeason = seasonModel.assertName(season) || seasonModel.current()
  const withdrawnFilter = WITHDRAWN_FILTER(resolvedSeason)
  division = division.replace('-', ' ')
  const { rows } = await /** @type {import('kysely').RawBuilder<TableRow>} */ (sql`SELECT c.name, c.played, c.pointsfor AS "gamesWon", c.pointsagainst AS "gamesLost"
     FROM (
       SELECT team.name, b.played, b.pointsfor - team.penalties AS pointsfor, b.pointsagainst, team.division
       FROM (
         SELECT SUM(a.played) AS played, SUM(a.pointsfor) AS pointsfor, SUM(a.pointsagainst) AS pointsagainst, a.teamid
         FROM (
           SELECT fixture.date,
             CASE WHEN fixture."homeScore" IS NOT NULL THEN 1 ELSE 0 END AS played,
             CASE WHEN fixture."homeScore" > 9 THEN 1 ELSE 0 END AS gameswon,
             CASE WHEN fixture."homeScore" = 9 THEN 1 ELSE 0 END AS gamesdrawn,
             "homeScore" AS pointsfor, "awayScore" AS pointsagainst, fixture."homeTeam" AS teamid
           FROM fixture, season
           WHERE season.name = ${resolvedSeason} AND fixture.date > season."startDate" AND fixture.date < season."endDate"
           UNION ALL
           SELECT fixture.date,
             CASE WHEN fixture."awayScore" IS NOT NULL THEN 1 ELSE 0 END AS played,
             CASE WHEN fixture."awayScore" > 9 THEN 1 ELSE 0 END AS gameswon,
             CASE WHEN fixture."awayScore" = 9 THEN 1 ELSE 0 END AS gamesdrawn,
             "awayScore" AS pointsfor, "homeScore" AS pointsagainst, fixture."awayTeam" AS teamid
           FROM fixture, season
           WHERE season.name = ${resolvedSeason} AND fixture.date > season."startDate" AND fixture.date < season."endDate"
         ) AS a
         GROUP BY a.teamid
       ) AS b
       JOIN team_at AS team ON team.id = b.teamid AND team.season = ${resolvedSeason}${withdrawnFilter}
     ) AS c
     JOIN division ON c.division = division.id
     WHERE division.name = ${division} AND division.league = 1
     ORDER BY "gamesWon" DESC`).execute(kysely)
  return rows
}

// A withdrawn team is no longer entered in the league, so it is not billable — see
// the withdrawal section at the foot of this file. The join condition rather than a
// WHERE clause because `clubFilter` may already own the WHERE, and because a club
// whose only team has withdrawn should drop out of the count rather than appear
// with a phantom one.
/** @param {string} [clubName] */
exports.getAnnualInvoices = async function(clubName) {
  // `No Club` (63) is the sentinel a released player is parked on — Roster.NO_CLUB_ID —
  // and it holds `No Team` (52), so it looks like a club with two teams and would be
  // invoiced. It was excluded only by ACCIDENT until now: it has nobody flagged as club
  // secretary, and the officer join below used to be INNER, which dropped it. Making that
  // join LEFT (correctly, so a real club missing a secretary is no longer silently
  // dropped) surfaced it. Excluded on purpose instead, which does not depend on its data
  // staying incomplete.
  const SENTINEL_CLUB = 63
  const current = seasonModel.current()
  const previous = seasonModel.previous()

  return kysely.selectFrom('club')
    .innerJoin('team', join => join.onRef('team.club', '=', 'club.id').on('team.withdrawn', 'is', null))
    .leftJoin('fines', join => join.onRef('fines.club', '=', 'club.id').on(eb => eb.or([
      eb.and([eb('fines.season', '=', current), eb('fines.desc', 'in', ['agm'])]),
      eb.and([eb('fines.season', '=', previous), eb('fines.desc', 'in', ['rearrangement', 'card'])]),
      eb('fines.season', 'is', null),
    ])))
    .leftJoin('team as fineTeam', 'fines.team', 'fineTeam.id')
    .leftJoin('club as fineClub', 'fines.club', 'fineClub.id')
    .innerJoin('season', join => join.on('season.name', '=', current))
    // LEFT, because a club secretary is OPTIONAL in the data and this was an inner join.
    // A club with nobody flagged as clubSecretary was dropped from the result entirely, so
    // it would silently never be invoiced — no error, no empty row, just absent from the
    // run. All 18 clubs happen to have one flagged today, which is the only reason this
    // has not already cost the league money. CLAUDE.md gotcha 1c: an INNER JOIN to
    // something optional loses the whole row.
    //
    // The club now appears with a NULL secretary and email, and the caller
    // (contactusController.send_invoices) reports that rather than handing SES a null
    // recipient.
    .leftJoin('player', join => join.onRef('player.club', '=', 'club.id').on('player.clubSecretary', '=', 1))
    .select(eb => ['club.id as clubId', 'club.name as clubName', eb.fn.count('team.id').as('teamsCount'),
      'fines.id as fineId', 'fines.desc', 'fines.amount', 'fineTeam.name as fineTeam', 'fineClub.name as fineClub',
      'fines.season', 'player.first_name as secretary', decrypt(eb.ref('player.playerEmail')).as('playerEmail'),
      'season.clubFee'])
    .where('club.id', '<>', SENTINEL_CLUB)
    .$if(typeof clubName !== 'undefined', qb => qb.where('club.name', '=', /** @type {string} */ (clubName)))
    .groupBy(['club.id', 'club.name', 'fines.id', 'fines.desc', 'fines.amount', 'fineTeam.name', 'fineClub.name',
      'fines.season', 'player.first_name', 'player.playerEmail', 'season.clubFee'])
    .execute()
}

/** @param {string} [season] */
exports.getAllLeagueTables = async function(season) {
  const resolvedSeason = seasonModel.assertName(season) || seasonModel.current()
  const withdrawnFilter = WITHDRAWN_FILTER(resolvedSeason)
  const { rows } = await /** @type {import('kysely').RawBuilder<AllTablesRow>} */ (sql`SELECT division.name AS "divisionName", division.id AS division, c.name, c.played, c.pointsfor AS "gamesWon", c.pointsagainst AS "gamesLost", c."divRank"
     FROM (
       SELECT team.name, b.played, b.pointsfor - team.penalties AS pointsfor, b.pointsagainst, team.division, team."divRank"
       FROM (
         SELECT SUM(a.played) AS played, SUM(a.pointsfor) AS pointsfor, SUM(a.pointsagainst) AS pointsagainst, a.teamid
         FROM (
           SELECT fixture.date,
             CASE WHEN fixture."homeScore" IS NOT NULL THEN 1 ELSE 0 END AS played,
             CASE WHEN fixture."homeScore" > 9 THEN 1 ELSE 0 END AS gameswon,
             CASE WHEN fixture."homeScore" = 9 THEN 1 ELSE 0 END AS gamesdrawn,
             "homeScore" AS pointsfor, "awayScore" AS pointsagainst, fixture."homeTeam" AS teamid
           FROM fixture, season
           WHERE season.name = ${resolvedSeason} AND fixture.date > season."startDate" AND fixture.date < season."endDate"
             AND fixture.status IN ('conceded','complete',NULL,'','outstanding')
           UNION ALL
           SELECT fixture.date,
             CASE WHEN fixture."awayScore" IS NOT NULL THEN 1 ELSE 0 END AS played,
             CASE WHEN fixture."awayScore" > 9 THEN 1 ELSE 0 END AS gameswon,
             CASE WHEN fixture."awayScore" = 9 THEN 1 ELSE 0 END AS gamesdrawn,
             "awayScore" AS pointsfor, "homeScore" AS pointsagainst, fixture."awayTeam" AS teamid
           FROM fixture, season
           WHERE season.name = ${resolvedSeason} AND fixture.date > season."startDate" AND fixture.date < season."endDate"
             AND fixture.status IN ('conceded','complete',NULL,'','outstanding')
         ) AS a
         GROUP BY a.teamid
       ) AS b
       JOIN team_at AS team ON team.id = b.teamid AND team.season = ${resolvedSeason}${withdrawnFilter}
     ) AS c
     JOIN division_at AS division ON c.division = division.id AND division.season = ${resolvedSeason}
     WHERE division.league = 1
     ORDER BY division, "gamesWon" DESC, "divRank"`).execute(kysely)
  return rows
}

// This season's standings with the fixtures each team has left, for the run-in page
// (utils/leagueRunIn.js works out who can still go up or down). The current season only:
// a finished season has nothing left to play. A fixture is still to play while it has no
// score; void and rearranged ones are left out, as the old run-in query did.
// Numbers come back as numbers, not the strings Postgres gives a SUM.
/** @typedef {{ division: number, divisionName: string, divisionRank: number | null, id: number, name: string,
 *   divRank: number | null, played: string, remaining: string, gamesWon: string, gamesLost: string }} RunInRow */
exports.getRunIn = async function() {
  const season = seasonModel.current()
  const { rows } = await /** @type {import('kysely').RawBuilder<RunInRow>} */ (sql`SELECT division.id AS division, division.name AS "divisionName", division.rank AS "divisionRank",
            team.id, team.name, team."divRank", s.played, s.remaining,
            s.won - COALESCE(team.penalties, 0) AS "gamesWon", s.lost AS "gamesLost"
     FROM (
       SELECT x.team, SUM(x.played) AS played, SUM(x.remaining) AS remaining,
              COALESCE(SUM(x.won), 0) AS won, COALESCE(SUM(x.lost), 0) AS lost
       FROM (
         SELECT f."homeTeam" AS team, f."homeScore" AS won, f."awayScore" AS lost,
                CASE WHEN f."homeScore" IS NOT NULL THEN 1 ELSE 0 END AS played,
                CASE WHEN f."homeScore" IS NULL THEN 1 ELSE 0 END AS remaining
         FROM fixture f JOIN season ON f.date > season."startDate" AND f.date < season."endDate"
         WHERE season.name = ${season} AND (f.status IN ('conceded', 'complete', '', 'outstanding') OR f.status IS NULL)
         UNION ALL
         SELECT f."awayTeam", f."awayScore", f."homeScore",
                CASE WHEN f."awayScore" IS NOT NULL THEN 1 ELSE 0 END,
                CASE WHEN f."awayScore" IS NULL THEN 1 ELSE 0 END
         FROM fixture f JOIN season ON f.date > season."startDate" AND f.date < season."endDate"
         WHERE season.name = ${season} AND (f.status IN ('conceded', 'complete', '', 'outstanding') OR f.status IS NULL)
       ) AS x
       GROUP BY x.team
     ) AS s
     JOIN team ON team.id = s.team AND team.withdrawn IS NULL
     JOIN division ON division.id = team.division
     WHERE division.league = 1
     ORDER BY division.rank, "gamesWon" DESC, team."divRank"`).execute(kysely)
  return rows.map(r => ({
    ...r,
    played: Number(r.played), remaining: Number(r.remaining),
    gamesWon: Number(r.gamesWon), gamesLost: Number(r.gamesLost),
  }))
}

// ---------------------------------------------------------------------------
// Withdrawing a team mid-season (HARD-10)
//
// Before this, a team that folded had nowhere to go: /admin/teams could create, edit,
// promote and relegate, but not withdraw. So the team stayed in its division, showed in
// the league table as a row of zeros to every visitor, and stayed on the annual invoice.
// Parrswood C sat like that through August 2026 and was withdrawn by hand.
//
// Three decisions are baked in here, because each of the alternatives is worse:
//
// 1. **The team row is never deleted.** `fixture` has no foreign keys and 2,132 rows
//    already point at team ids that no longer exist (HARD-11). Deleting a team is how
//    that number got where it is; withdrawing must not add to it. The division is
//    cleared instead, and remembered in "withdrawnDivision" so it can be put back.
//
// 2. **Every fixture of the team's season is VOIDED** — results included (Neil, 1 Dec
//    2026: a withdrawn team's record is expunged, so no opponent keeps or loses anything
//    for having met it, whichever end of the fixture list they were on).
//      - *Conceded* would award 18-0 to every opponent the team had not yet played,
//        inventing results nobody played.
//      - *Deleted* destroys the record that the fixture was ever arranged, and any
//        row later found referring to it becomes unexplainable.
//      - *Void* adds nothing: the league table's status filter
//        (`IN ('conceded','complete','','outstanding')`) does not include 'void', so a
//        voided fixture stops counting for both teams, and player stats only read
//        'complete'. Scores and game rows are kept, so Reinstate can put a result back.
//    'rearranged' is left alone: it is the superseded row of a moved fixture, and its
//    replacement is voided in its own right. 'rearranging' (no new date yet) is voided.
//
// 3. **Reinstate restores each fixture to the status it had**, from
//    "withdrawnFixtureStatus" (041). A withdrawal from before that only voided unplayed
//    fixtures, so without the map 'outstanding' is the right answer.
//
// The operation refuses to run twice (`withdrawn IS NULL` is both checked and repeated
// in the WHERE), and `reinstateTeam` is its inverse.
// ---------------------------------------------------------------------------

// A fixture a withdrawal voids: anything this season except the superseded half of a
// rearrangement and what is already void. Repeated in the UPDATE's own WHERE.
const NOT_VOIDABLE = ['rearranged', 'void']
// The preview splits those into results and fixtures still to play.
const RESULTS = ['complete', 'conceded']
const TO_PLAY = ['outstanding', 'rearranging', '']

/** @param {import('kysely').ExpressionBuilder<any, any>} eb @param {string} f the fixture's alias @param {string[]} statuses */
const statusIn = (eb, f, statuses) => statuses.includes('')
  ? eb.or([eb(`${f}.status`, 'is', null), eb(`${f}.status`, 'in', statuses)])
  : eb(`${f}.status`, 'in', statuses)

/** @param {string} message @param {number} status */
function httpError(message, status) {
  const err = /** @type {Error & { status?: number }} */ (new Error(message))
  err.status = status
  return err
}

// Read-only preview of what withdrawing a team would do. The confirmation page renders
// this; nothing is written. Returns null if there is no such team.
/** @param {number} teamId */
exports.getWithdrawalImpact = async function(teamId) {
  const season = seasonModel.current()

  const team = await kysely.selectFrom('team as t')
    .leftJoin('division as d', 't.division', 'd.id')
    .leftJoin('division as wd', 't.withdrawnDivision', 'wd.id')
    .leftJoin('club as c', 't.club', 'c.id')
    .select(['t.id', 't.name', 't.division', 't.withdrawn', 't.withdrawnDivision', 't.withdrawnReason',
      'd.name as divisionName', 'wd.name as withdrawnDivisionName', 'c.name as clubName', 'c.id as clubId'])
    .where('t.id', '=', teamId)
    .executeTakeFirst()
  if (!team) return null

  // LEFT JOIN to fixture, not a comma join, so a team with no fixtures at all still
  // returns zeroes instead of losing the whole preview — the same trap as gotcha 1c.
  const counts = await kysely.selectFrom('season as s')
    .leftJoin('fixture as f', join => join
      .on(eb => eb.or([eb('f.homeTeam', '=', teamId), eb('f.awayTeam', '=', teamId)]))
      .onRef('f.date', '>', 's.startDate')
      .onRef('f.date', '<', 's.endDate'))
    .select(eb => [
      eb.fn.count('f.id').filterWhere(statusIn(eb, 'f', TO_PLAY)).as('outstanding'),
      eb.fn.count('f.id').filterWhere(statusIn(eb, 'f', RESULTS)).as('recorded'),
    ])
    .where('s.name', '=', season)
    .executeTakeFirst()

  const players = await kysely.selectFrom('player').select(eb => eb.fn.countAll().as('players'))
    .where('team', '=', teamId).executeTakeFirst()

  // Where the squad could go instead: the club's other teams that still play. Roster.moveSquad
  // applies the same rules, so this list is a convenience, not the guard.
  const otherTeams = team.clubId == null ? [] : await kysely.selectFrom('team')
    .leftJoin('division', 'division.id', 'team.division')
    .select(['team.id', 'team.name', 'division.name as divisionName'])
    .where('team.club', '=', team.clubId)
    .where('team.id', '!=', teamId)
    .where('team.id', '!=', config.NO_TEAM_ID)
    .where('team.withdrawn', 'is', null)
    .orderBy('team.name')
    .execute()

  return {
    team,
    season: season,
    outstandingFixtures: Number((counts && counts.outstanding) || 0),
    recordedFixtures: Number((counts && counts.recorded) || 0),
    players: Number((players && players.players) || 0),
    otherTeams: otherTeams.map(t => ({ ...t, id: Number(t.id) })),
  }
}

// Ids of the players still attached to a team, in list order. Only used by the opt-in
// "release the players too" step of a withdrawal; the release itself goes through
// Roster.releasePlayer so the rank renumbering stays in the one place that owns it.
/** @param {number} teamId */
exports.getTeamPlayerIds = async function(teamId) {
  const rows = await kysely.selectFrom('player').select('id').where('team', '=', teamId)
    .orderBy('rank', ob => ob.asc().nullsLast()).orderBy('id').execute()
  return rows.map(r => Number(r.id))
}

// Teams currently withdrawn, newest first — the "Withdrawn" section of /admin/teams.
exports.getWithdrawnTeams = async function() {
  return kysely.selectFrom('team as t')
    .leftJoin('division as d', 't.withdrawnDivision', 'd.id')
    .leftJoin('club as c', 't.club', 'c.id')
    .select(['t.id', 't.name', 't.withdrawn', 't.withdrawnReason', 't.withdrawnDivision', 't.withdrawnFixtures',
      'd.name as withdrawnDivisionName', 'c.name as clubName'])
    .where('t.withdrawn', 'is not', null)
    .orderBy('t.withdrawn', 'desc').orderBy('t.name')
    .execute()
}

/** @param {string} message */
function conflict(message) {
  return httpError(message, 409)
}

// Withdraw a team. One transaction: void this season's outstanding fixtures, then clear
// the division and stamp the withdrawal, recording enough to undo it. Players are left
// alone — releasing them onto the No Club / No Team sentinels is a separate, opt-in step
// in the controller, because it is the one part that cannot be reversed.
/** @param {number} teamId @param {{ reason?: string }} [options] */
exports.withdrawTeam = async function(teamId, options) {
  const opts = options || {}
  const season = seasonModel.current()
  const reason = (opts.reason || '').trim() || null

  return db.withTransaction(async (conn, trx) => {
    const team = await trx.selectFrom('team').select(['id', 'name', 'division', 'withdrawn'])
      .where('id', '=', teamId).forUpdate().executeTakeFirst()
    if (!team) throw httpError('No such team', 404)
    // Refuses to run twice. Checked here so the message can name the team, and
    // repeated in the UPDATE below so a concurrent withdrawal cannot slip between.
    if (team.withdrawn) {
      throw conflict(team.name + ' was already withdrawn on '
        + new Date(team.withdrawn).toISOString().slice(0, 10) + '.')
    }

    const inSeason = (/** @type {import('kysely').ExpressionBuilder<any, any>} */ eb) =>
      eb.exists(eb.selectFrom('season as s').select(eb.lit(1).as('one'))
        .where('s.name', '=', season).whereRef('f.date', '>', 's.startDate').whereRef('f.date', '<', 's.endDate'))
    const notVoidable = (/** @type {import('kysely').ExpressionBuilder<any, any>} */ eb) =>
      eb.or([eb('f.status', 'is', null), eb('f.status', 'not in', NOT_VOIDABLE)])

    // What each one was, read under lock so a scorecard filed meanwhile waits for us.
    const before = await trx.selectFrom('fixture as f').select(['f.id', 'f.status'])
      .where(eb => eb.and([
        eb.or([eb('f.homeTeam', '=', teamId), eb('f.awayTeam', '=', teamId)]),
        inSeason(eb), notVoidable(eb),
      ]))
      .forUpdate().execute()
    const ids = before.map(r => Number(r.id))
    const voided = ids.length ? await trx.updateTable('fixture as f').set({ status: 'void' })
      .where('f.id', 'in', ids).where(notVoidable)
      .returning('f.id').execute() : []
    const voidedIds = voided.map(r => Number(r.id))
    /** @type {Record<string, string>} */
    const previous = {}
    for (const r of before) if (voidedIds.includes(Number(r.id))) previous[r.id] = r.status || 'outstanding'

    const updated = await trx.updateTable('team')
      .set(eb => ({
        withdrawn: eb.fn('now'),
        withdrawnDivision: eb.ref('division'),
        withdrawnReason: reason,
        withdrawnFixtures: voidedIds,
        withdrawnFixtureStatus: JSON.stringify(previous),
        division: null,
      }))
      .where('id', '=', teamId).where('withdrawn', 'is', null)
      .returning('id')
      .executeTakeFirst()
    if (!updated) throw conflict(team.name + ' is already withdrawn.')

    return {
      teamId: Number(teamId),
      name: team.name,
      division: team.division,
      voidedFixtures: voidedIds,
      season: season
    }
  })
}

// The inverse. Puts the team back in the division it left and un-voids exactly the
// fixtures this withdrawal voided — which is why the ids are stored rather than
// re-derived: 114 unrelated fixtures were voided during HARD-09, and a broad "un-void
// everything for this team" would resurrect those too.
//
// A restored fixture comes back as 'outstanding' rather than whatever it held before
// (NULL, '' and 'outstanding' were all in use); all three count the same way in the
// league table, and 'outstanding' is the only one that says so out loud.
/** @param {number} teamId */
exports.reinstateTeam = async function(teamId) {
  return db.withTransaction(async (conn, trx) => {
    const team = await trx.selectFrom('team')
      .select(['id', 'name', 'withdrawn', 'division', 'withdrawnDivision', 'withdrawnFixtures', 'withdrawnFixtureStatus'])
      .where('id', '=', teamId).forUpdate().executeTakeFirst()
    if (!team) throw httpError('No such team', 404)
    if (!team.withdrawn) throw conflict(team.name + ' is not withdrawn.')
    if (team.withdrawnDivision == null) {
      throw conflict(team.name + ' has no division recorded to return to — set one on '
        + 'the edit form instead.')
    }
    const division = team.withdrawnDivision

    const rank = await trx.selectFrom('team')
      .select(eb => eb(eb.fn.coalesce(eb.fn.max('divRank'), eb.lit(0)), '+', eb.lit(1)).as('next'))
      .where('division', '=', division)
      .executeTakeFirst()

    const fixtureIds = (team.withdrawnFixtures || []).map(Number)
    // Status to restore, per fixture. No map: a withdrawal from before 041, which only
    // voided unplayed fixtures.
    const map = /** @type {Record<string, string> | null} */ (team.withdrawnFixtureStatus)
    /** @type {Map<string, number[]>} */
    const byStatus = new Map()
    for (const id of fixtureIds) {
      const status = (map && map[id]) || 'outstanding'
      byStatus.set(status, [...(byStatus.get(status) || []), id])
    }
    /** @type {number[]} */
    const restored = []
    for (const [status, ids] of byStatus) {
      // Only a fixture still void: one voided again for another reason, or given a result
      // since, is left as it is. A pre-041 one must also still have no score.
      let q = trx.updateTable('fixture as f').set({ status })
        .where('f.id', 'in', ids).where('f.status', '=', 'void')
      if (!map) q = q.where('f.homeScore', 'is', null).where('f.awayScore', 'is', null)
      const rows = await q.returning('f.id').execute()
      restored.push(...rows.map(r => Number(r.id)))
    }
    restored.sort((x, y) => x - y)

    const updated = await trx.updateTable('team')
      .set(eb => ({
        division: eb.ref('withdrawnDivision'),
        divRank: (rank && rank.next) || 1,
        withdrawn: null,
        withdrawnDivision: null,
        withdrawnReason: null,
        withdrawnFixtures: null,
        withdrawnFixtureStatus: null,
      }))
      .where('id', '=', teamId).where('withdrawn', 'is not', null)
      .returning('id')
      .executeTakeFirst()
    if (!updated) throw conflict(team.name + ' is not withdrawn.')

    return {
      teamId: Number(teamId),
      name: team.name,
      division: division,
      restoredFixtures: restored
    }
  })
}
