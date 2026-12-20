// Builds the gap-finder page's data: both leagues' teams and fixtures in one calendar,
// with clubs reconciled by name. The rules that judge a date live in
// static/beta/js/gap-finder-core.js, which the page runs.
const GapFinder = require('../models/gapFinder')
const season = require('../models/season')
const core = require('../static/beta/js/gap-finder-core')
const { parseMcrblFixtures, fetchMcrblFixtures } = require('./externalLeagues')
const log = require('./log')

const LEAGUES = [
  { key: 'stockport', tag: 'S', label: 'Stockport' },
  { key: 'tameside', tag: 'T', label: 'Tameside' },
]

// Club ids differ between the two Supabase projects; names agree once case and
// punctuation are dropped ("G.H.A.P" / "GHAP").
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')

/** Today in the UK, as YYYY-MM-DD. */
function ukToday(now = new Date()) {
  return now.toLocaleDateString('en-CA', { timeZone: 'Europe/London' })
}

// A Manchester team's club is its name without the team suffix: "Manchester Edgeley OA",
// "GHAP 1", "Lightning Smashers B", "ACE O". A one-team club ("Carrington") has none.
const mcrblClub = name => String(name).replace(/\s+(\d+|[A-H]|O[A-H]?)$/, '')

/**
 * Manchester's teams and fixtures, watch-only: they never join one of our clubs (a club
 * of the same name there is a different club), never pick the season's months, and are
 * never offered as a club to plan for. Keys are prefixed M so they cannot meet ours.
 * @param {{ fixtures: { date: string, home: string, away: string, played: boolean }[] }} mcrbl
 */
function manchester(mcrbl) {
  const teams = new Map(), clubs = new Map()
  const teamKey = name => {
    const key = `M:${name}`
    if (!teams.has(key)) {
      const club = mcrblClub(name), ck = `m:${norm(club)}`
      teams.set(key, { key, league: 'mcrbl', leagueLabel: 'Manchester', name, club, clubKey: ck, division: null, homeNight: null })
      const c = clubs.get(ck) || { key: ck, name: club, leagues: ['mcrbl'], teamKeys: [] }
      c.teamKeys.push(key)
      clubs.set(ck, c)
    }
    return key
  }
  const fixtures = mcrbl.fixtures.map((f, i) => {
    const homeKey = teamKey(f.home), awayKey = teamKey(f.away)
    return { uid: `M-${i + 1}`, id: i + 1, league: 'mcrbl', date: f.date, dow: core.dowOf(f.date), homeKey, awayKey,
      status: f.played ? 'complete' : 'outstanding',
      homeClubKey: teams.get(homeKey).clubKey, awayClubKey: teams.get(awayKey).clubKey }
  })
  return {
    teams: [...teams.values()],
    clubs: [...clubs.values()].sort((a, b) => a.name.localeCompare(b.name)),
    fixtures,
  }
}

/**
 * @param {{ stockport: {teams: any[], fixtures: any[]}, tameside: {teams: any[], fixtures: any[]} | null, mcrbl?: { fixtures: any[] } | null }} reads
 * @param {{ today: string, window: { start: string, end: string } }} opts
 */
function assemble(reads, opts) {
  const teams = [], fixtures = [], clubsByKey = {}
  for (const league of LEAGUES) {
    const r = reads[league.key]
    if (!r) continue
    const teamKeyOf = id => `${league.tag}:${id}`
    for (const t of r.teams) {
      const clubName = t.club || 'No Club'
      const ck = norm(clubName)
      teams.push({ key: teamKeyOf(t.id), league: league.key, leagueLabel: league.label, name: t.name,
        club: clubName, clubKey: ck, division: t.division || null, homeNight: null })
      const c = (clubsByKey[ck] = clubsByKey[ck] || { key: ck, name: clubName, leagues: [], teamKeys: [] })
      if (!c.leagues.includes(league.key)) c.leagues.push(league.key)
      c.teamKeys.push(teamKeyOf(t.id))
    }
    for (const f of r.fixtures) {
      fixtures.push({ uid: `${league.tag}-${f.id}`, id: f.id, league: league.key, date: f.day, dow: core.dowOf(f.day),
        homeKey: teamKeyOf(f.homeTeam), awayKey: teamKeyOf(f.awayTeam), status: f.status })
    }
  }
  const teamByKey = new Map(teams.map(t => [t.key, t]))
  // A fixture against a team the read did not return is dropped rather than half-shown.
  const kept = fixtures.filter(f => teamByKey.has(f.homeKey) && teamByKey.has(f.awayKey))
  kept.forEach(f => {
    f.homeClubKey = teamByKey.get(f.homeKey).clubKey
    f.awayClubKey = teamByKey.get(f.awayKey).clubKey
  })

  // A team's usual night is the commonest weekday of its home fixtures. Stockport's
  // `matchDay` is free text and unreliable, so the fixtures are the evidence.
  const homeDow = {}
  kept.filter(f => core.holdsNight(f.status)).forEach(f => {
    const m = (homeDow[f.homeKey] = homeDow[f.homeKey] || {})
    m[f.dow] = (m[f.dow] || 0) + 1
  })
  teams.forEach(t => {
    const m = homeDow[t.key]
    if (m) t.homeNight = Object.entries(m).sort((a, b) => b[1] - a[1] || core.DOW.indexOf(a[0]) - core.DOW.indexOf(b[0]))[0][0]
  })

  const clubs = Object.values(clubsByKey)
    .filter(c => c.key !== 'noclub')
    .sort((a, b) => a.name.localeCompare(b.name))
  const dates = kept.map(f => f.date).sort()
  const m = reads.mcrbl ? manchester(reads.mcrbl) : { teams: [], clubs: [], fixtures: [] }
  return {
    today: opts.today,
    window: opts.window,
    playWindow: { start: dates[0] || opts.window.start, end: dates[dates.length - 1] || opts.window.end },
    clubs, teams: teams.concat(m.teams), fixtures: kept.concat(m.fixtures),
    // Clubs that can only be watched, not planned for (Manchester's).
    watchClubs: m.clubs,
  }
}

/**
 * Reads both leagues and assembles them. Tameside is optional: without it (unset, or the
 * read failed) the page shows Stockport alone and says so, rather than failing.
 */
async function load(now = new Date()) {
  const name = season.current()
  const window = await GapFinder.seasonWindow(name)
  if (!window) throw new Error(`No season row for ${name}`)
  const stockport = await GapFinder.stockport(window)
  let tameside = null, tamesideStatus = 'unset'
  try {
    tameside = await GapFinder.tameside(window)
    if (tameside) tamesideStatus = 'ok'
  } catch (err) {
    log.error({ err }, '[gap-finder] Tameside read failed; showing Stockport only')
    tamesideStatus = 'failed'
  }
  const { mcrbl, mcrblStatus } = await readManchester(name, now)
  return { ...assemble({ stockport, tameside, mcrbl }, { today: ukToday(now), window }), season: name, tamesideStatus, mcrblStatus }
}

// mcrbl.org.uk's page, kept for an hour: it changes when a result goes in, and the watch
// list does not need it to the minute.
const MCRBL_TTL = 60 * 60 * 1000
let mcrblCache = null

/**
 * Manchester's fixtures for our season, or why not: 'ok', 'failed' (the site did not
 * answer) or 'other-season' (the page shows a different season, as it may in summer).
 * @param {string} name our season, e.g. '20262027'
 */
async function readManchester(name, now = new Date()) {
  const want = `${name.slice(0, 4)}-${name.slice(6)}`
  let page = mcrblCache && now.getTime() - mcrblCache.at < MCRBL_TTL ? mcrblCache.page : null
  if (!page) {
    try {
      page = parseMcrblFixtures(await fetchMcrblFixtures())
      mcrblCache = { at: now.getTime(), page }
    } catch (err) {
      log.error({ err }, '[gap-finder] Manchester fixtures read failed; watch list without them')
      return { mcrbl: null, mcrblStatus: 'failed' }
    }
  }
  if (page.season !== want) return { mcrbl: null, mcrblStatus: 'other-season' }
  return { mcrbl: page, mcrblStatus: 'ok' }
}

module.exports = { assemble, load, ukToday, norm, mcrblClub, readManchester, _resetMcrblCache: () => { mcrblCache = null } }
