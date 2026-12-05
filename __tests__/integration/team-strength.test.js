// /admin/team-strength: the page shows the latest nightly run; POST …/run makes one.
const request = require('supertest');
const { captureLog } = require('../helpers/captureLog');

let mockCurrentUser = null;
jest.mock('../../middleware/secured', () => (req, res, next) => {
  if (mockCurrentUser) req.user = mockCurrentUser;
  next();
});
// The run route is a cron gate, not `secured`: a superadmin is recognised from the session
// user every request carries, which userInViews puts there.
jest.mock('../../models/userInViews', () => () => (req, res, next) => {
  if (mockCurrentUser) req.user = mockCurrentUser;
  next();
});
jest.mock('../../models/teamStrength');
jest.mock('../../models/league');
jest.mock('../../models/externalGame');
// The network is never touched: Manchester's page is a fake, Tameside is unconfigured in tests.
jest.mock('../../utils/externalLeagues', () => ({
  ...jest.requireActual('../../utils/externalLeagues'),
  fetchMcrblSeason: jest.fn(),
}));

const TeamStrength = require('../../models/teamStrength');
const League = require('../../models/league');
const ExternalGame = require('../../models/externalGame');
const externalLeagues = require('../../utils/externalLeagues');
const app = require('../../app');

const SUPERADMIN = { id: 'a', displayName: 'Results Secretary', _json: { 'https://my-app.example.com/role': 'superadmin', 'https://my-app.example.com/club': 'All' } };
const CLUB_ADMIN = { id: 'b', displayName: 'Club Admin', _json: { 'https://my-app.example.com/role': 'admin', 'https://my-app.example.com/club': 'Dome' } };

// A two-team division: Strong A's three men and three ladies beat Weak B's most games.
const SEASON = require('../../models/season').current();
const people = [];
const games = [];
const HOME = 501, AWAY = 502;
let pid = 9000;
const squad = team => ['Male', 'Female'].flatMap(g => [1, 2, 3].map(rank => {
  const p = { id: ++pid, first_name: `${team === HOME ? 'Strong' : 'Weak'}${g[0]}`, family_name: String(rank), gender: g, team, rank };
  people.push(p);
  return p;
}));
const home = squad(HOME), away = squad(AWAY);
// Strong A's reserve, who has turned out more than any nominated man: the predictions field him.
const regular = { id: ++pid, first_name: 'Regular', family_name: 'Reserve', gender: 'Male', team: HOME, rank: 99 };
people.push(regular);
const game = (i, h1, h2, a1, a2) => games.push({ id: i, fixture: i, gameType: 'FirstMens',
  homePlayer1: h1.id, homePlayer2: h2.id, awayPlayer1: a1.id, awayPlayer2: a2.id, homeTeam: HOME, awayTeam: AWAY,
  homeScore: 21, awayScore: 12, date: new Date(Date.now() - (i % 100 + 1) * 86400000), season: SEASON });
for (let i = 0; i < 40; i++) game(i, home[i % 3], home[(i + 1) % 3], away[i % 3], away[(i + 1) % 3]);
for (let i = 100; i < 160; i++) game(i, home[0], regular, away[0], away[1]);

// Four nights on which Strong A's men 1 and 2 both played: man 2 with man 3 wins, man 1 with
// man 3 loses. The case for man 2 above man 1.
const [m1, m2, m3] = home;
const pairRows = [];
for (let f = 900; f < 904; f++) {
  const row = (h1, h2, a1, a2, hs, as) => pairRows.push({ id: pairRows.length, fixture: f, gameType: 'FirstMens',
    homePlayer1: h1.id, homePlayer2: h2.id, awayPlayer1: a1.id, awayPlayer2: a2.id, homeScore: hs, awayScore: as,
    date: new Date('2026-10-01'), homeTeam: HOME, awayTeam: AWAY, season: SEASON, homeTeamName: 'Strong A', awayTeamName: 'Weak B',
    homeDivision: 'Division 1', awayDivision: 'Division 1', homeDivRank: 2, awayDivRank: 2 });
  row(m2, m3, away[0], away[1], 21, 10);
  row(m1, m3, away[0], away[2], 14, 21);
  row(m1, m2, away[1], away[2], 21, 19);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCurrentUser = SUPERADMIN;
  TeamStrength.games.mockResolvedValue(games);
  TeamStrength.registrations.mockResolvedValue(people.map(p => ({ season: SEASON, id: p.id, gender: p.gender, divRank: 2 })));
  TeamStrength.squads.mockResolvedValue({
    teams: [
      { id: HOME, name: 'Strong A', rank: 1, divRank: 1, clubId: 1, clubName: 'Strong', divisionId: 8, divisionName: 'Division 1', divisionRank: 2 },
      { id: AWAY, name: 'Weak B', rank: 1, divRank: 2, clubId: 2, clubName: 'Weak', divisionId: 8, divisionName: 'Division 1', divisionRank: 2 },
    ],
    players: people,
  });
  TeamStrength.remainingFixtures.mockResolvedValue([
    { id: 76, homeTeam: AWAY, awayTeam: HOME, date: new Date(), dayLabel: 'Thu 29 Oct', thisWeek: true, overdue: true },
    { id: 77, homeTeam: HOME, awayTeam: AWAY, date: new Date(), dayLabel: 'Tue 3 Nov', thisWeek: true, overdue: false },
    { id: 78, homeTeam: AWAY, awayTeam: HOME, date: new Date(), dayLabel: 'Tue 1 Dec', thisWeek: false },
  ]);
  League.getRunIn.mockResolvedValue([
    { division: 8, divisionName: 'Division 1', divisionRank: 2, id: HOME, name: 'Strong A', divRank: 1, played: 2, remaining: 2, gamesWon: 30, gamesLost: 6 },
    { division: 8, divisionName: 'Division 1', divisionRank: 2, id: AWAY, name: 'Weak B', divRank: 2, played: 2, remaining: 2, gamesWon: 6, gamesLost: 30 },
  ]);
  TeamStrength.save.mockResolvedValue(1);
  TeamStrength.registrations.mockResolvedValue(people.map(p => ({ season: SEASON, id: p.id, gender: p.gender,
    first_name: p.first_name, family_name: p.family_name, divRank: 2 })));
  // One Tameside game: Strong A's man 1 plays there too, with three Tameside players.
  ExternalGame.all.mockResolvedValue([{ league: 'tameside', played_on: '2026-09-15', game_type: 'FirstMens', mixed: false,
    home1: 'StrongM 1', home2: 'Tam One', away1: 'Tam Two', away2: 'Tam Three',
    home1_gender: 'Male', home2_gender: 'Male', away1_gender: 'Male', away2_gender: 'Male', home_score: 21, away_score: 16 }]);
  ExternalGame.add.mockImplementation(async rows => rows.length);
  TeamStrength.pairGames.mockResolvedValue(pairRows);
  ExternalGame.summary.mockResolvedValue([{ league: 'mcrbl', games: '2', latest: '2026-10-28' }]);
  TeamStrength.weeks.mockResolvedValue([]);
  TeamStrength.saveWeek.mockResolvedValue();
  TeamStrength.playerWeeks.mockResolvedValue([]);
});

// Runs the job for real (against the mocked reads) and hands the page what it stored.
async function runAndStore() {
  await request(app).post('/admin/team-strength/run');
  const saved = TeamStrength.save.mock.calls[0][0];
  TeamStrength.latest.mockResolvedValue({ id: 1, ran_at: new Date(), season: SEASON, caller: saved.caller,
    games: saved.games, took_ms: saved.tookMs, payload: JSON.parse(JSON.stringify(saved.payload)) });
  return saved;
}

it('is superadmin-only', async () => {
  mockCurrentUser = CLUB_ADMIN;
  expect((await request(app).get('/admin/team-strength')).status).toBe(403);
});

it('refuses a run from anyone without the token or a superadmin session', async () => {
  mockCurrentUser = null;
  expect((await request(app).post('/admin/team-strength/run')).status).toBe(403);
  mockCurrentUser = CLUB_ADMIN;
  expect((await request(app).post('/admin/team-strength/run')).status).toBe(403);
  expect(TeamStrength.save).not.toHaveBeenCalled();
});

it('says there is no run yet before the first', async () => {
  TeamStrength.latest.mockResolvedValue(null);
  const res = await request(app).get('/admin/team-strength');
  expect(res.status).toBe(200);
  expect(res.text).toContain('No run yet.');
  expect(res.text).toContain('action="/admin/team-strength/run"');
});

it('a superadmin\'s run stores the result and comes back to the page', async () => {
  const res = await request(app).post('/admin/team-strength/run');
  expect(res.status).toBe(303);
  expect(res.headers.location).toBe('/admin/team-strength');
  expect(TeamStrength.save).toHaveBeenCalledTimes(1);
  expect(TeamStrength.save.mock.calls[0][0]).toMatchObject({ caller: 'superadmin', games: 101, season: SEASON });
});

it('shows this week\'s fixture with the stronger home side favoured', async () => {
  await runAndStore();
  const res = await request(app).get('/admin/team-strength');
  expect(res.status).toBe(200);
  const block = res.text.match(/<div class="ts-fixture" data-fixture="77">([\s\S]*?)<div class="collapse"/)[1];
  expect(block).toContain('<strong>Strong A</strong> v <strong>Weak B</strong>');
  expect(block).toContain('Tue 3 Nov · Division 1');
  const [, h, a] = block.match(/<strong class="ts-likely">(\d+)–(\d+)<\/strong>/);
  expect(Number(h)).toBeGreaterThan(Number(a));
  expect(block).not.toContain('Awaiting result');
  expect(res.text).not.toContain('data-fixture="78"');
});

it('keeps a fixture whose date has passed without a result on this week\'s list, marked', async () => {
  await runAndStore();
  const res = await request(app).get('/admin/team-strength');
  const block = res.text.match(/<div class="ts-fixture" data-fixture="76">([\s\S]*?)<div class="collapse"/)[1];
  expect(block).toContain('<span class="badge badge-warning text-bg-warning ts-overdue">Awaiting result</span> Thu 29 Oct');
});

it('fields the players who have been turning out, not only the nominated ones', async () => {
  await runAndStore();
  const res = await request(app).get('/admin/team-strength');
  const rubbers = res.text.match(/<div class="collapse" id="rubbers-77">([\s\S]*?)<\/table>/)[1];
  expect(rubbers).toContain('Regular Reserve');
  // the nominated man 2 or 3 has made way: only three men are fielded
  const men = new Set([...rubbers.matchAll(/(StrongM \d|Regular Reserve)/g)].map(m => m[1]));
  expect(men.size).toBe(3);
});

it('shows the projected table with each team\'s games won now and at the end', async () => {
  await runAndStore();
  const res = await request(app).get('/admin/team-strength');
  const rows = [...res.text.matchAll(/<tr data-team="([^"]+)">\s*<td>[^<]*<\/td>\s*<td class="ts-num">(\d+) /g)].map(m => [m[1], Number(m[2])]);
  expect(rows).toEqual([['Strong A', 30], ['Weak B', 6]]);
});

it('lists the players linked from another league, and counts its games in', async () => {
  const saved = await runAndStore();
  expect(saved.payload.sources).toEqual({ stockport: 100, tameside: 1, mcrbl: 0 });
  expect(saved.games).toBe(101);
  const res = await request(app).get('/admin/team-strength');
  const tameside = res.text.match(/<div class="col-lg-6" data-league="tameside">([\s\S]*?)<\/table>/)[1];
  expect(tameside).toContain('<td>StrongM 1</td><td>Strong A</td><td class="ts-num">1</td>');
  expect(tameside).not.toContain('Tam One');
});

it('lists the registered players who have hardly played, and says who plays elsewhere instead', async () => {
  // StrongF 1 plays four nights in Tameside; the other ladies play nowhere; every man plays here.
  ExternalGame.all.mockResolvedValue(['2026-09-15', '2026-09-22', '2026-09-29', '2026-10-06'].map(day => ({
    league: 'tameside', played_on: day, game_type: 'FirstLadies', mixed: false,
    home1: 'StrongF 1', home2: 'Tam One', away1: 'Tam Two', away2: 'Tam Three',
    home1_gender: 'Female', home2_gender: 'Female', away1_gender: 'Female', away2_gender: 'Female', home_score: 21, away_score: 16 })));
  await runAndStore();
  const res = await request(app).get('/admin/team-strength');
  expect(res.text).toContain('href="#quiet" role="tab">Rarely playing (5)</a>');
  const nowhere = res.text.match(/data-quiet="nowhere">([\s\S]*?)<\/table>/)[1];
  const elsewhere = res.text.match(/data-quiet="elsewhere">([\s\S]*?)<\/table>/)[1];
  expect(nowhere).toContain('<td>StrongF 2 <span class="badge badge-info text-bg-info">New</span></td>');
  expect(nowhere).toContain('<td>Weak B <span class="text-muted">(');
  expect(nowhere).not.toContain('StrongF 1');
  expect(nowhere).not.toMatch(/Strong[M] |Weak[M] |Regular/);
  const row = elsewhere.match(/<tr data-player="\d+">([\s\S]*?)<\/tr>/)[1].replace(/\s+/g, ' ');
  expect(row).toContain('<td>StrongF 1 <span class="badge badge-info text-bg-info">New</span></td> <td>Nominated, no. 1</td>');
  expect(row).toContain('<td class="ts-num">4</td><td class="ts-num"></td>'); // Tameside 4, Manchester none
});

describe('POST /admin/team-strength/import', () => {
  it('refuses anyone without the token or a superadmin session', async () => {
    mockCurrentUser = null;
    expect((await request(app).post('/admin/team-strength/import')).status).toBe(403);
    expect(ExternalGame.add).not.toHaveBeenCalled();
  });

  it('imports this season\'s Manchester page, and skips Tameside when it is not configured', async () => {
    externalLeagues.fetchMcrblSeason.mockResolvedValue('<table></table>');
    const res = await request(app).post('/admin/team-strength/import');
    expect(res.status).toBe(200);
    expect(externalLeagues.fetchMcrblSeason).toHaveBeenCalledTimes(1);
    expect(externalLeagues.fetchMcrblSeason).toHaveBeenCalledWith(externalLeagues.mcrblSeason());
    expect(res.body).toMatchObject({ ok: true, tameside: { skipped: 'TAMESIDE_DATABASE_URL is not set' },
      mcrbl: [{ season: externalLeagues.mcrblSeason(), cards: 0, games: 0, added: 0 }] });
  });

  it('says so when Manchester\'s page cannot be fetched', async () => {
    externalLeagues.fetchMcrblSeason.mockRejectedValue(new Error('mcrbl.org.uk answered 503 for 2026-27'));
    const res = await request(app).post('/admin/team-strength/import');
    expect(res.status).toBe(502);
    expect(res.body.mcrbl[0].error).toBe('mcrbl.org.uk answered 503 for 2026-27');
  });
});

it('shows where each player has played on the card for their own team, from the level games only', async () => {
  // Four nights on which Strong A play their men in reverse: man 3 at the top, man 1 at the bottom.
  const [s1, s2, s3] = home, [w1, w2, w3] = away;
  const rows = [];
  const row = (fixture, gameType, h1, h2, a1, a2, homeTeam = HOME) => rows.push({ id: rows.length, fixture, gameType,
    homePlayer1: h1.id, homePlayer2: h2.id, awayPlayer1: a1.id, awayPlayer2: a2.id, homeTeam, awayTeam: AWAY,
    homeScore: 21, awayScore: 15, date: new Date(Date.now() - 86400000), season: SEASON });
  for (let f = 700; f < 704; f++) {
    row(f, 'FirstMens', s3, s2, w1, w2);
    row(f, 'SecondMens', s3, s1, w1, w3);
    row(f, 'ThirdMens', s2, s1, w2, w3);
    row(f, 'FirstMixed', s1, home[3], w1, away[3]); // the mixed order is the club's own: ignored
  }
  // Weak B's man 1 playing up for Strong A, as their man 2: not his own team, so not counted.
  row(704, 'FirstMens', s3, w1, w2, w3, HOME);
  TeamStrength.games.mockResolvedValue(rows);
  await runAndStore();
  const res = await request(app).get('/admin/team-strength');
  const playedAt = name => res.text.match(new RegExp(`<td>${name}</td>[\\s\\S]*?<td class="ts-num ts-played-at([^"]*)"[^>]*>([^<]*)`)).slice(1);
  expect(playedAt('StrongM 1')).toEqual([' text-danger font-weight-bold fw-bold', '3.0 ']);
  expect(playedAt('StrongM 2')).toEqual(['', '2.0 ']);
  expect(playedAt('StrongM 3')).toEqual([' text-danger font-weight-bold fw-bold', '1.0 ']);
  expect(playedAt('WeakM 1')).toEqual(['', '1.0 ']);
  expect(res.text).toMatch(/<td>WeakM 1<\/td>[\s\S]*?ts-played-at[^>]*>1\.0 <span class="text-muted font-weight-normal fw-normal">\(4\)<\/span>/);
});

it('lists each club with its team sheet ratings', async () => {
  await runAndStore();
  const res = await request(app).get('/admin/team-strength');
  expect(res.text).toContain('data-club="Strong"');
  expect(res.text).toContain('<td>StrongM 1</td>');
});

describe('compare', () => {
  it('is superadmin-only', async () => {
    mockCurrentUser = CLUB_ADMIN;
    expect((await request(app).get(`/admin/team-strength/compare?a=${m2.id}&b=${m1.id}`)).status).toBe(403);
  });

  it('offers a picker of this season\'s players before two are chosen', async () => {
    const res = await request(app).get('/admin/team-strength/compare');
    expect(res.status).toBe(200);
    expect(res.text).toContain(`<optgroup label="Strong A">`);
    expect(res.text).toContain(`<option value="${m2.id}">StrongM 2</option>`);
    expect(res.text).not.toContain('What the results say');
    expect(TeamStrength.pairGames).not.toHaveBeenCalled();
  });

  it('sets out the results for one player above another, with their ratings from the latest run', async () => {
    await runAndStore();
    const res = await request(app).get(`/admin/team-strength/compare?a=${m2.id}&b=${m1.id}&seasons=1`);
    expect(res.status).toBe(200);
    expect(TeamStrength.pairGames).toHaveBeenCalledWith([m2.id, m1.id], [SEASON]);
    expect(res.text).toContain('StrongM 2 above StrongM 1');
    expect(res.text).toMatch(/<p class="mb-0" data-rating>\s*Ratings: <strong>StrongM 2 \d{4}<\/strong>/);
    expect(res.text).toContain('<li class="mb-2" data-finding="nights" data-favours="a">');
    expect(res.text).toContain('On the 4 nights both played for Strong A, StrongM 2 won 4 of 4 games (68% of points) and StrongM 1 won 0 of 4 games (40% of points)');
    expect(res.text).toMatch(/<textarea[^>]*id="case-text"[^>]*>StrongM 2 above StrongM 1: the results \(this season, level doubles\)/);
    expect(res.text).toContain(`<a href="/scorecard/fixture/903">2026-10-01</a>`);
  });

  it('refuses a man against a lady', async () => {
    const res = await request(app).get(`/admin/team-strength/compare?a=${m1.id}&b=${home[3].id}`);
    expect(res.text).toContain('Pick two men or two ladies');
    expect(TeamStrength.pairGames).not.toHaveBeenCalled();
  });

  it('stores player ids in the run, so each order flag links to its case', async () => {
    const saved = await runAndStore();
    const strongA = saved.payload.checks.find(c => c.name === 'Strong').teams[0];
    expect(strongA.men.nominated.map(p => p.id)).toEqual([m1.id, m2.id, m3.id]);
  });

  it('links an order flag to the case for it', async () => {
    const saved = await runAndStore();
    const payload = JSON.parse(JSON.stringify(saved.payload));
    payload.checks[0].flags.push({ kind: 'order', gender: 'men', team: 'Strong A', text: 'StrongM 2 (man 2) looks stronger than StrongM 1 (man 1)',
      p: 0.9, stronger: 1600, weaker: 1500, strongerId: m2.id, weakerId: m1.id });
    TeamStrength.latest.mockResolvedValue({ ...(await TeamStrength.latest()), payload });
    const res = await request(app).get('/admin/team-strength');
    expect(res.text).toContain(`<a class="small ts-case" href="/admin/team-strength/compare?a=${m2.id}&amp;b=${m1.id}">The results</a>`);
  });
});

describe('weekly snapshots of the rating', () => {
  const model = require('../../utils/teamStrength');
  const TOKEN = 'strength-test-token';
  const CRON = { 'x-audit-token': TOKEN };
  let savedToken;
  beforeEach(() => { savedToken = process.env.AUDIT_CRON_TOKEN; process.env.AUDIT_CRON_TOKEN = TOKEN; mockCurrentUser = null; });
  afterEach(() => { if (savedToken === undefined) delete process.env.AUDIT_CRON_TOKEN; else process.env.AUDIT_CRON_TOKEN = savedToken; });
  // The last four Mondays, newest last: the test games fall on every one of the last 100 days.
  const lastFour = () => {
    const out = [model.mondayOf(Date.now())];
    while (out.length < 4) out.unshift(new Date(out[0]).setDate(new Date(out[0]).getDate() - 7));
    return out.map(model.isoDay);
  };

  it('stores each of the last four weeks, with our players only, after the run', async () => {
    const res = await request(app).post('/admin/team-strength/run').set(CRON);
    expect(res.status).toBe(200);
    expect(res.body.weeks).toEqual(lastFour());
    expect(TeamStrength.saveWeek.mock.calls.map(c => c[0].asOf)).toEqual(lastFour());
    const week = TeamStrength.saveWeek.mock.calls[3][0];
    expect(week.caller).toBe('scheduler');
    expect(week.rows.length).toBeGreaterThan(0);
    expect(week.rows.every(r => typeof r.player === 'number' && people.some(p => p.id === r.player))).toBe(true);
    // Strong A's men beat Weak B's: on the display scale, around 1500.
    const rating = id => week.rows.find(r => r.player === id).rating;
    expect(rating(home[0].id)).toBeGreaterThan(rating(away[0].id));
  });

  it('leaves a week alone when its fit would see the games it saw, and refits one that has changed', async () => {
    await request(app).post('/admin/team-strength/run').set(CRON);
    const held = TeamStrength.saveWeek.mock.calls.map(c => ({ asOf: c[0].asOf, games: c[0].games }));
    TeamStrength.saveWeek.mockClear();
    held[1] = { ...held[1], games: held[1].games - 1 }; // a late result since
    TeamStrength.weeks.mockResolvedValue(held);
    const res = await request(app).post('/admin/team-strength/run').set(CRON);
    expect(res.body.weeks).toEqual([held[1].asOf]);
    expect(TeamStrength.saveWeek).toHaveBeenCalledTimes(1);
  });

  it('keeps the run when the snapshot fails, and says so', async () => {
    const spy = captureLog(['error']);
    TeamStrength.saveWeek.mockRejectedValue(new Error('disk full'));
    const res = await request(app).post('/admin/team-strength/run').set(CRON);
    expect(res.status).toBe(200);
    expect(TeamStrength.save).toHaveBeenCalledTimes(1);
    expect(res.body.weeks).toEqual({ error: 'disk full' });
    expect(spy.text()).toContain('weekly snapshot failed');
    spy.restore();
  });
});

describe('GET /api/player-strength', () => {
  it('is superadmin-only', async () => {
    mockCurrentUser = CLUB_ADMIN;
    expect((await request(app).get('/api/player-strength?players=1')).status).toBe(403);
    expect(TeamStrength.playerWeeks).not.toHaveBeenCalled();
  });

  it('gives each player\'s weekly ratings as a chart series, uncached', async () => {
    TeamStrength.playerWeeks.mockResolvedValue([
      { player: 7, asOf: '2026-11-09', rating: 1590, se: 40 }, { player: 7, asOf: '2026-11-16', rating: 1610, se: 39 },
      { player: 9, asOf: '2026-11-16', rating: 1400, se: 60 }]);
    const res = await request(app).get('/api/player-strength?players=7,9,x');
    expect(TeamStrength.playerWeeks).toHaveBeenCalledWith([7, 9]);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body).toEqual([
      { id: 7, data: [{ x: '2026-11-09', y: 1590, se: 40 }, { x: '2026-11-16', y: 1610, se: 39 }] },
      { id: 9, data: [{ x: '2026-11-16', y: 1400, se: 60 }] }]);
  });
});
