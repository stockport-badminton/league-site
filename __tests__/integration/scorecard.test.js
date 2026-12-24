const request = require('supertest');

// Auth bypass — injects a fake authenticated user so secured() calls next()
jest.mock('../../middleware/secured', () => (req, res, next) => {
  req.user = { id: 'auth0|test', name: 'Test User', email: 'test@test.com' };
  next();
});

// `POST /scorecard-beta` is NOT `secured` — it takes either a superadmin session or a
// valid draft token (HARD-24) — so the mock above does not reach it and every publish
// here would be a 403. `req.user` on that path comes from the global `passport.session()`
// in app.js, so that is what supplies it. This file is about what publishing DOES;
// __tests__/integration/scorecard-publish-authority.test.js is about who may do it, and
// it exercises anonymous, captain and token against this same route.
jest.mock('passport', () => {
  const actual = jest.requireActual('passport');
  actual.session = () => (req, res, next) => {
    req.user = {
      id: 'auth0|boss',
      role: 'superadmin',
      club: null,
    };
    req.isAuthenticated = () => true;
    next();
  };
  return actual;
});

// Model mocks
jest.mock('../../models/division');
jest.mock('../../models/teams');
jest.mock('../../models/players');
jest.mock('../../models/fixture');
jest.mock('../../models/game');
jest.mock('../../models/threadsResultPost');
jest.mock('../../models/socialResultPost');
// The real module, with the two calls that reach Meta replaced: the acceptance test for
// HARD-47 below makes Meta hang.
jest.mock('../../utils/metaPublisher', () => ({
  ...jest.requireActual('../../utils/metaPublisher'),
  targets: jest.fn(),
  publishEverywhere: jest.fn(),
}));
// Opens its own transaction; utils/eloChain has its own tests.
jest.mock('../../utils/eloChain');
jest.mock('../../utils/push', () => ({ notifyResult: jest.fn().mockResolvedValue({ skipped: 'no VAPID key' }) }));
jest.mock('../../models/auth.js');
jest.mock('axios');

// EJS renderFile mock (email template) — preserves __express so res.render() still works
jest.mock('ejs', () => {
  const actual = jest.requireActual('ejs');
  return { ...actual, renderFile: jest.fn().mockResolvedValue('<html>email</html>') };
});

// AWS SES mock
jest.mock('../../utils/ses', () => ({
  sendEmail: jest.fn().mockResolvedValue({})
}));

// The database. withTransaction is the point of these tests, so the fake records the
// connection it hands out and whether the body threw — that is how a test can assert
// both writes joined the same transaction, and that a failing one rolls back rather
// than leaving a result with no games behind it.
jest.mock('../../db_connect', () => {
  const state = {
    __lastTransactionConn: null,
    __lastTransactionTrx: null,
    __rolledBack: false,
    connect: jest.fn(),
    sessionPool: () => ({ query: () => Promise.resolve({ rows: [] }) }),
    otherConnect: jest.fn(() => Promise.resolve({
      query: jest.fn(() => Promise.resolve([[]]))
    })),
    isObject: obj => obj === Object(obj),
    withTransaction: jest.fn(async fn => {
      const conn = { query: jest.fn(() => Promise.resolve([[]])) };
      // The query builder over the same connection (db_connect's bridge). A converted model
      // takes this one; an unconverted one takes conn.
      const trx = { transactionOf: conn };
      state.__lastTransactionConn = conn;
      state.__lastTransactionTrx = trx;
      try {
        const out = await fn(conn, trx);
        state.__rolledBack = false;
        return out;
      } catch (err) {
        state.__rolledBack = true;
        throw err;
      }
    })
  };
  return state;
});

const Division = require('../../models/division');
const Team = require('../../models/teams');
const Player = require('../../models/players');
const Fixture = require('../../models/fixture');
const Game = require('../../models/game');
const Auth = require('../../models/auth.js');
const axios = require('axios');
const ses = require('../../utils/ses');
const db = require('../../db_connect');
const eloChain = require('../../utils/eloChain');
const app = require('../../app');

// ── Fixtures (test data) ──────────────────────────────────────────────────────

const mockDivisions = [{ id: 1, name: 'Division 1' }];

const mockPlayerRows = [
  { id: 1, name: 'Player One', selected: 0 },
  { id: 2, name: 'Player Two', selected: 0 },
];

// Build a valid POST body with 18 games (home wins 21–15) and 12 distinct players.
// Also includes the game-type-specific player selectors that the form populates via JS.
function validScorecard(overrides = {}) {
  const games = {};
  for (let i = 1; i <= 18; i++) {
    games[`Game${i}homeScore`] = 21;
    games[`Game${i}awayScore`] = 15;
  }
  return {
    division: '1',
    homeTeam: '10',
    awayTeam: '20',
    date: '2026-01-15',
    // The rubber-stamped match totals. The form posts these and the handler writes
    // them straight onto the fixture; this fixture omitted them entirely, so every
    // test here was exercising a body the real form never sends. Home wins all 18.
    homeScore: '18',
    awayScore: '0',
    // Standard player selectors (12 distinct IDs)
    homeMan1: '1', homeMan2: '2', homeMan3: '3',
    homeLady1: '4', homeLady2: '5', homeLady3: '6',
    awayMan1: '7', awayMan2: '8', awayMan3: '9',
    awayLady1: '10', awayLady2: '11', awayLady3: '12',
    // Game-type specific selectors (populated by JS in the form; needed by full_fixture_post)
    FirstMenshomeMan1: '1', FirstMenshomeMan2: '2', FirstMensawayMan1: '7', FirstMensawayMan2: '8',
    FirstLadieshomeLady1: '4', FirstLadieshomeLady2: '5', FirstLadiesawayLady1: '10', FirstLadiesawayLady2: '11',
    SecondMenshomeMan1: '1', SecondMenshomeMan3: '3', SecondMensawayMan1: '7', SecondMensawayMan3: '9',
    SecondLadieshomeLady1: '4', SecondLadieshomeLady3: '6', SecondLadiesawayLady1: '10', SecondLadiesawayLady3: '12',
    ThirdMenshomeMan2: '2', ThirdMenshomeMan3: '3', ThirdMensawayMan2: '8', ThirdMensawayMan3: '9',
    ThirdLadieshomeLady2: '5', ThirdLadieshomeLady3: '6', ThirdLadiesawayLady2: '11', ThirdLadiesawayLady3: '12',
    FirstMixedhomeMan1: '1', FirstMixedhomeLady1: '4', FirstMixedawayMan1: '7', FirstMixedawayLady1: '10',
    SecondMixedhomeMan2: '2', SecondMixedhomeLady2: '5', SecondMixedawayMan2: '8', SecondMixedawayLady2: '11',
    ThirdMixedhomeMan3: '3', ThirdMixedhomeLady3: '6', ThirdMixedawayMan3: '9', ThirdMixedawayLady3: '12',
    'scoresheet-url': '',
    email: 'secretary@example.com',
    ...games,
    ...overrides,
  };
}

// Standard mocks for the full_fixture_post success path
function setupFullFixtureMocks() {
  const fixtureRow = [{ id: 99, rank: 1, name: 'Division 1' }];
  const fixtureDetails = [{ homeTeam: 'Mellor A', awayTeam: 'Canute A', homeScore: 9, awayScore: 9 }];

  // prevScores needs entries for all 12 player IDs used in validScorecard()
  const mockPrevScores = {};
  for (let i = 1; i <= 12; i++) {
    mockPrevScores[String(i)] = { rating: 1500, date: '2026-01-01' };
  }

  // One open fixture for the pairing. The controller now resolves which fixture a
  // result belongs to from every row for those two teams, so the mock returns rows
  // with a status rather than a pre-filtered id.
  Fixture.getFixturesForTeams.mockResolvedValue([
    { id: 99, status: 'outstanding', date: '2026-01-15', rank: 1, name: 'Division 1' }
  ]);
  // resolveFixtureForResult is pure, so use the real one — mocking it would leave the
  // choosing logic, which is the part that was broken, untested.
  Fixture.resolveFixtureForResult.mockImplementation(
    jest.requireActual('../../models/fixture').resolveFixtureForResult
  );
  Fixture.updateById.mockResolvedValue({});
  Fixture.getFixtureDetailsById.mockResolvedValue(fixtureDetails);
  Fixture.sendResultZap.mockResolvedValue({});
  Fixture.getMatchPlayerOrderDetails.mockResolvedValue([]);
  Player.getPrevRating.mockResolvedValue(mockPrevScores);
  Player.getNominatedPlayers.mockResolvedValue([]);
  // The shape the model REALLY returns: one flat array of row objects. It was mocked as
  // `[[], []]` — a mysql2 multi-statement shape this model has never produced — which is
  // what let the results email lose its stats table behind a green suite. The controller
  // read `matchStats[1]`, the mock made that an empty array with a `.length`, and the
  // template's `if (matchStats && matchStats.length)` guard quietly said no. Against the
  // real thing (fixture 7327) it returns 12 rows and `[1]` is a single player.
  //
  // Same lesson as `{ insertId: 42 }` in CLAUDE.md: a mock that invents its subject's
  // return shape can only test itself.
  Player.getMatchStats.mockResolvedValue([
    { name: 'Darren Corner', teamName: 'Mellor B', gamesWon: 3, avgPtsFor: '20.2', avgPtsAgainst: '14.2' },
    { name: 'Chris Jarvis',  teamName: 'Mellor B', gamesWon: 2, avgPtsFor: '19.0', avgPtsAgainst: '16.0' },
    { name: 'Sam Whittaker', teamName: 'Tatton A', gamesWon: 1, avgPtsFor: '17.5', avgPtsAgainst: '19.5' },
  ]);
  Game.calculateRating.mockReturnValue({
    updateObj: {
      homePlayer1Start: 1500, homePlayer2Start: 1500,
      awayPlayer1Start: 1500, awayPlayer2Start: 1500,
      homePlayer1End: 1510, homePlayer2End: 1510,
      awayPlayer1End: 1490, awayPlayer2End: 1490,
    }
  });
  Game.createBatch.mockResolvedValue({});
  Division.getAllByLeague.mockResolvedValue(mockDivisions);
}

// Sentry is already a no-op in tests (instrument.js only enables it in production), so
// spy rather than jest.mock the module: instrument.js calls Sentry.init() at import, and
// a hand-written mock has to keep up with whatever else it reaches for. The draft handler
// reports a rejected scoresheet-url through captureMessage, and what that carries is the
// only record of what a captain tried to upload — worth asserting on.
const Sentry = require('@sentry/node');
jest.spyOn(Sentry, 'captureMessage').mockImplementation(() => {});
jest.spyOn(Sentry, 'captureException').mockImplementation(() => {});

beforeEach(() => {
  jest.clearAllMocks();
});

// ── GET /scorecard-beta ───────────────────────────────────────────────────────

// The whole emailed body — HTML and plain text together.
//
// This suite mocks `ejs` (see the top of the file), so once these emails moved to
// compiled MJML templates the HTML part here is the mock's stub and the URLs live in the
// plain-text part utils/mailer.js builds directly. These tests are about what got
// emailed, not which MIME part it landed in, so they read both. The rendered HTML is
// asserted for real in __tests__/integration/emails.test.js, which does not mock ejs.
function emailBodyOf(call) {
  const body = call.Message.Body;
  return [body.Html && body.Html.Data, body.Text && body.Text.Data].filter(Boolean).join('\n');
}

describe('GET /scorecard-beta', () => {
  it('returns 200 and renders the scorecard form', async () => {
    Division.getAllByLeague.mockResolvedValue(mockDivisions);
    const res = await request(app).get('/scorecard-beta');
    expect(res.status).toBe(200);
  });

  it('passes divisions to the view', async () => {
    Division.getAllByLeague.mockResolvedValue(mockDivisions);
    const res = await request(app).get('/scorecard-beta');
    expect(res.text).toContain('Division 1');
  });

  // The wizard still has inline script until REARCH-07 step 4, so its page keeps
  // 'unsafe-inline' in script-src when every other page has lost it (utils/securityHeaders.js,
  // INLINE_SCRIPT_VIEWS). Without it the browser blocks the wizard. The tests run report-only
  // (CSP_ENFORCE unset), so it is the report-only header's script-src that carries it here.
  it("keeps 'unsafe-inline' in script-src for the wizard, and only in script-src", async () => {
    Division.getAllByLeague.mockResolvedValue(mockDivisions);
    const res = await request(app).get('/scorecard-beta');
    const policy = res.headers['content-security-policy-report-only'];
    const directives = policy.split(';').map(d => d.trim());
    const scriptSrc = directives.find(d => d.startsWith('script-src '));
    expect(scriptSrc).toContain("'unsafe-inline'");
    expect(scriptSrc).toContain('https://eu-assets.i.posthog.com');
    expect(directives.find(d => d.startsWith('default-src '))).toBe("default-src 'self'");
    expect(policy).not.toContain('policy=inline');
  });

  it('returns 500 when Division.getAllByLeague rejects', async () => {
    Division.getAllByLeague.mockRejectedValue(new Error('DB error'));
    const res = await request(app).get('/scorecard-beta');
    expect(res.status).toBe(500);
  });
});

// ── GET /email-scorecard ──────────────────────────────────────────────────────

describe('GET /email-scorecard', () => {
  beforeEach(() => {
    Division.getAllByLeague.mockResolvedValue(mockDivisions);
    Auth.getManagementAPIKey.mockResolvedValue('mock-token');
    axios.get.mockResolvedValue({ data: [{ email: 'test@test.com', app_metadata: {} }] });
    Fixture.getMissingScorecardPhotos.mockResolvedValue([]);
  });

  it('returns 200', async () => {
    const res = await request(app).get('/email-scorecard');
    expect(res.status).toBe(200);
  });

  it('calls getMissingScorecardPhotos with the authenticated user email', async () => {
    await request(app).get('/email-scorecard');
    expect(Fixture.getMissingScorecardPhotos).toHaveBeenCalledWith('test@test.com');
  });

  // These two used to be a single test asserting 500, and the expectation was changed
  // deliberately in Sep 2026 rather than the code being bent to keep it.
  //
  // The Auth0 lookup exists only to build the "fixtures still missing a photo" list, a
  // convenience above the form. Failing the request over it meant an Auth0 blip, a slow
  // token call, or a lookup that simply matched nobody took away the page captains file
  // their results from — and there is nothing they can do about any of those. It also
  // made the page unrenderable under DEV_MODE, where the mock user is not a real Auth0
  // identity, which is why no browser test had ever covered the captain's entry point;
  // e2e/form-contract.spec.js covers it now.
  it('still renders the form when the Auth0 lookup fails, without the photo list', async () => {
    Auth.getManagementAPIKey.mockResolvedValue('mock-token');
    axios.get.mockRejectedValue(new Error('Auth0 unreachable'));

    const res = await request(app).get('/email-scorecard');

    expect(res.status).toBe(200);
    expect(Fixture.getMissingScorecardPhotos).not.toHaveBeenCalled();
  });

  // The specific crash: `user[0].email` on an empty array. This is what DEV_MODE hits
  // every time, and what production hits for any user Auth0 does not return.
  it('renders the form when Auth0 matches no user, rather than throwing on user[0]', async () => {
    Auth.getManagementAPIKey.mockResolvedValue('mock-token');
    axios.get.mockResolvedValue({ data: [] });

    const res = await request(app).get('/email-scorecard');

    expect(res.status).toBe(200);
    expect(Fixture.getMissingScorecardPhotos).not.toHaveBeenCalled();
  });
});

// ── POST /email-scorecard ─────────────────────────────────────────────────────

describe('POST /email-scorecard', () => {
  describe('with invalid scores', () => {
    it('returns 200 and re-renders the form with errors', async () => {
      const mockPlayerResult = [[{ id: 1, name: 'P1', selected: 1 }]];
      Division.getAllAndSelectedById.mockResolvedValue([{ id: 1, name: 'Division 1', selected: 1 }]);
      Team.getAllAndSelectedById.mockResolvedValue([{ id: 10, name: 'Mellor A', selected: 1 }]);
      Player.getEligiblePlayersAndSelectedById.mockResolvedValue(mockPlayerResult);

      const res = await request(app)
        .post('/email-scorecard')
        .send({ ...validScorecard(), Game1homeScore: '0', Game1awayScore: '0' });

      expect(res.status).toBe(200);
    });

    it('does not call Fixture.createScorecard on validation failure', async () => {
      Division.getAllAndSelectedById.mockResolvedValue([]);
      Team.getAllAndSelectedById.mockResolvedValue([]);
      Player.getEligiblePlayersAndSelectedById.mockResolvedValue([]);

      await request(app)
        .post('/email-scorecard')
        .send({ ...validScorecard(), Game1homeScore: '0', Game1awayScore: '0' });

      expect(Fixture.createScorecard).not.toHaveBeenCalled();
    });
  });

  // 14 Oct, 500 [85FE5E]: nothing validated the date, so a blank one reached the INSERT
  // and Postgres refused "" as a timestamp — a 500 page and the whole card lost.
  describe('with no date', () => {
    it('re-renders the form saying so, and writes nothing', async () => {
      Division.getAllAndSelectedById.mockResolvedValue([{ id: 1, name: 'Division 1', selected: 1 }]);
      Team.getAllAndSelectedById.mockResolvedValue([{ id: 10, name: 'Mellor A', selected: 1 }]);
      Player.getEligiblePlayersAndSelectedById.mockResolvedValue([[{ id: 1, name: 'P1', selected: 1 }]]);

      const res = await request(app)
        .post('/email-scorecard')
        .send(validScorecard({ date: '' }));

      expect(res.status).toBe(200);
      expect(res.text).toContain('Please enter the date the match was played.');
      expect(Fixture.createScorecard).not.toHaveBeenCalled();
    });
  });

  // 24 Nov 2026: two cards were filed as 2016 (drafts 2502/2503), a date the form took
  // because it was a date. It must be in the season, and not in the future.
  describe('with a date outside the season', () => {
    const Season = require('../../models/season');
    const DAY = 24 * 60 * 60 * 1000;
    const iso = ms => { const d = new Date(ms); return `${d.getFullYear()}-${('0' + (d.getMonth() + 1)).slice(-2)}-${('0' + d.getDate()).slice(-2)}`; };

    beforeEach(() => {
      Division.getAllAndSelectedById.mockResolvedValue([{ id: 1, name: 'Division 1', selected: 1 }]);
      Team.getAllAndSelectedById.mockResolvedValue([{ id: 10, name: 'Mellor A', selected: 1 }]);
      Player.getEligiblePlayersAndSelectedById.mockResolvedValue([[{ id: 1, name: 'P1', selected: 1 }]]);
      Fixture.createScorecard.mockResolvedValue([{ id: 42 }]);
      window = jest.spyOn(Season, 'matchDateWindow').mockReturnValue({ from: iso(Date.now() - 100 * DAY), to: iso(Date.now() + 200 * DAY) });
    });
    let window;
    afterEach(() => window.mockRestore());

    it('refuses a misread year, saying which season, and writes nothing', async () => {
      const res = await request(app).post('/email-scorecard').send(validScorecard({ date: '2016-11-24' }));
      expect(res.status).toBe(200);
      expect(res.text).toContain('The match date must be in this season (');
      expect(res.text).toContain('Please check the year.');
      expect(Fixture.createScorecard).not.toHaveBeenCalled();
    });

    it('refuses a date in the future', async () => {
      const res = await request(app).post('/email-scorecard').send(validScorecard({ date: iso(Date.now() + 3 * DAY) }));
      expect(res.text).toContain("The match date can&#39;t be in the future.");
      expect(Fixture.createScorecard).not.toHaveBeenCalled();
    });

    it('takes a date in the season', async () => {
      const res = await request(app).post('/email-scorecard').send(validScorecard({ date: iso(Date.now() - 2 * DAY) }));
      expect(res.status).toBe(302);
      expect(Fixture.createScorecard).toHaveBeenCalled();
    });
  });

  describe('with valid data', () => {
    beforeEach(() => {
      // The shape Fixture.createScorecard really resolves to: the db wrapper returns
      // a rows array, and the INSERT carries RETURNING id.
      //
      // This used to be mocked as `{ insertId: 42 }` — a mysql2 shape that this model
      // never produced — and the assertion below passed against it while production
      // redirected every captain to /populated-scorecard-beta/undefined and emailed
      // the results secretary the same dead link. A mock that invents its subject's
      // return shape can only test itself.
      Fixture.createScorecard.mockResolvedValue([{ id: 42 }]);
    });

    it('redirects to the new draft, using the id the INSERT returned', async () => {
      const res = await request(app)
        .post('/email-scorecard')
        .send(validScorecard());

      expect(res.status).toBe(302);
      // The token is asserted separately, below; the id is what this test is about.
      expect(res.headers.location).toMatch(/^\/populated-scorecard-beta\/42(\?|$)/);
      expect(res.headers.location).not.toContain('undefined');
    });

    it('saves the scorecard draft before redirecting', async () => {
      await request(app)
        .post('/email-scorecard')
        .send(validScorecard());

      expect(Fixture.createScorecard).toHaveBeenCalledTimes(1);
      const callArg = Fixture.createScorecard.mock.calls[0][0];
      expect(callArg.homeTeam).toBe('10');
      expect(callArg.awayTeam).toBe('20');
    });

    // The wizard's step 13 has two states — "upload one here" and "already uploaded at
    // step 1" — and each used to carry its own hidden `scoresheet-url`. `display:none`
    // does not stop a hidden input submitting, so both posted and this arrived as an
    // ARRAY. isPhotoUrl() rejects an array, so EVERY photo attached during submission was
    // silently dropped and the draft saved without one. It went unnoticed for months
    // because the emailed "add a photo" link is a different path and works.
    //
    // The markup now carries one field, but the handler coalesces too: a captain's photo
    // must not be lost to a form-markup mistake.
    it('keeps the photo when the form posts the field more than once', async () => {
      const url = `https://${BUCKET}.s3.eu-west-1.amazonaws.com/scorecards/20262027/a-photo.jpg`;

      await request(app)
        .post('/email-scorecard')
        .send(validScorecard({ 'scoresheet-url': [url, url] }));

      const callArg = Fixture.createScorecard.mock.calls[0][0];
      expect(callArg['scoresheet-url']).toBe(url);
    });

    it('takes the usable value when a blank is posted alongside a real one', async () => {
      const url = `https://${BUCKET}.s3.eu-west-1.amazonaws.com/scorecards/20262027/b-photo.jpg`;

      await request(app)
        .post('/email-scorecard')
        .send(validScorecard({ 'scoresheet-url': ['', url] }));

      expect(Fixture.createScorecard.mock.calls[0][0]['scoresheet-url']).toBe(url);
    });

    // An array of empty strings is truthy, so the old test `if (submittedPhoto && ...)`
    // reported a rejection for every submission that carried no photo at all. Two of the
    // first three Sentry events under this message were that, which is noise on a warning
    // whose whole job is to mean something.
    it('says nothing when no photo was offered at all', async () => {
      await request(app)
        .post('/email-scorecard')
        .send(validScorecard({ 'scoresheet-url': ['', ''] }));

      expect(Fixture.createScorecard.mock.calls[0][0]['scoresheet-url']).toBe('');
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    // A URL that is not one of our own bucket objects is still refused — the draft is
    // saved without it rather than lost, and the rejection now records WHAT was refused,
    // which the first version did not.
    it('still refuses a foreign url, and records what it was', async () => {
      await request(app)
        .post('/email-scorecard')
        .send(validScorecard({ 'scoresheet-url': 'https://evil.example.com/not-ours.jpg' }));

      expect(Fixture.createScorecard.mock.calls[0][0]['scoresheet-url']).toBe('');
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        expect.stringContaining('rejected scoresheet-url'),
        expect.objectContaining({
          extra: expect.objectContaining({ rejected: ['https://evil.example.com/not-ours.jpg'] }),
        })
      );
    });

    it('does not re-render the form (prevents duplicate submission on refresh)', async () => {
      const res = await request(app)
        .post('/email-scorecard')
        .send(validScorecard());

      // A redirect, not a 200 render
      expect(res.status).not.toBe(200);
    });

    // The half of the bug a redirect assertion can't see: the results secretary is
    // emailed a link to the draft, and for a long time that link ended in
    // "undefined". This asserts on the mail body itself.
    it('emails the results secretary a link containing the real id', async () => {
      await request(app)
        .post('/email-scorecard')
        .send(validScorecard());

      expect(ses.sendEmail).toHaveBeenCalledTimes(1);
      const html = emailBodyOf(ses.sendEmail.mock.calls[0][0]);
      expect(html).toContain('/populated-scorecard-beta/42');
      expect(html).not.toContain('undefined');
    });
  });

  describe('when DB write fails', () => {
    it('returns 500', async () => {
      Fixture.createScorecard.mockRejectedValue(new Error('DB connection lost'));
      const res = await request(app)
        .post('/email-scorecard')
        .send(validScorecard());
      expect(res.status).toBe(500);
    });
  });

  // A draft is written BEFORE the results secretary is emailed, so a failed send is not a
  // failed submission — the row is in `scorecardstore` either way. It used to be awaited
  // bare inside the try, so an SES outage sent the captain to the 500 page, whose whole
  // message is "nothing was recorded". What a captain does about that is file the card
  // again: one match, two drafts, and the results secretary left to work out which is
  // real. The publish path has been safe since HARD-01; this is the path captains
  // actually use, and it was not. Found by HARD-28's browser submission test, where the
  // dev server's deliberately dead SES credentials made every submission a 500.
  describe('when the results-secretary email cannot be sent', () => {
    beforeEach(() => {
      Fixture.createScorecard.mockResolvedValue([{ id: 42 }]);
      ses.sendEmail.mockRejectedValue(new Error('SES is having a moment'));
    });

    it('still lands the captain on the draft they just filed', async () => {
      const res = await request(app)
        .post('/email-scorecard')
        .send(validScorecard());

      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/^\/populated-scorecard-beta\/42(\?|$)/);
    });

    it('does not lose the draft', async () => {
      await request(app).post('/email-scorecard').send(validScorecard());
      expect(Fixture.createScorecard).toHaveBeenCalledTimes(1);
    });

    // The other half of it: "filed, and the results secretary knows" and "filed, and
    // nobody has been told" are different situations, and only one of them needs the
    // captain to do anything. The confirmation page reads this off the query string.
    it('tells the confirmation page the email did not go', async () => {
      const res = await request(app)
        .post('/email-scorecard')
        .send(validScorecard());

      expect(res.headers.location).toMatch(/[?&]notified=0(&|$)/);
    });

    it('reports the failure as handled rather than losing it', async () => {
      await request(app).post('/email-scorecard').send(validScorecard());

      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          tags: expect.objectContaining({ stage: 'scorecard-post-commit' }),
        })
      );
    });

    // And a send that works must not raise the warning — the flag has to mean something.
    it('says nothing when the email did go', async () => {
      ses.sendEmail.mockResolvedValue({});
      const res = await request(app)
        .post('/email-scorecard')
        .send(validScorecard());

      expect(res.headers.location).not.toContain('notified=0');
    });

    // The captain lands on the read-only view either way — see GET ?filed=1 below.
    it('lands the captain on the read-only view whether or not the email went', async () => {
      const failed = await request(app).post('/email-scorecard').send(validScorecard());
      expect(failed.headers.location).toMatch(/[?&]filed=1(&|$)/);

      ses.sendEmail.mockResolvedValue({});
      const sent = await request(app).post('/email-scorecard').send(validScorecard());
      expect(sent.headers.location).toMatch(/[?&]filed=1(&|$)/);
    });
  });

  // If RETURNING is ever dropped from the INSERT again, this is what it looks like:
  // the write may have landed but there is no way to tell anyone where. Fail
  // visibly rather than send another dead link.
  describe('when the insert returns no id', () => {
    it('500s instead of building a link ending in undefined', async () => {
      Fixture.createScorecard.mockResolvedValue([]);
      const res = await request(app)
        .post('/email-scorecard')
        .send(validScorecard());
      expect(res.status).toBe(500);
      expect(ses.sendEmail).not.toHaveBeenCalled();
    });
  });
});

// ── GET /populated-scorecard-beta/:id ────────────────────────────────────────

describe('GET /populated-scorecard-beta/:id', () => {
  const mockScorecardRow = [{
    division: 1, homeTeam: 10, awayTeam: 20,
    homeMan1: 1, homeMan2: 2, homeMan3: 3,
    homeLady1: 4, homeLady2: 5, homeLady3: 6,
    awayMan1: 7, awayMan2: 8, awayMan3: 9,
    awayLady1: 10, awayLady2: 11, awayLady3: 12,
  }];

  beforeEach(() => {
    Fixture.getScorecardById.mockResolvedValue(mockScorecardRow);
    Division.getAllAndSelectedById.mockResolvedValue([{ id: 1, name: 'Division 1', selected: 1 }]);
    Team.getAllAndSelectedById.mockResolvedValue([{ id: 10, name: 'Mellor A', selected: 1 }]);
    Player.getEligiblePlayersAndSelectedById.mockResolvedValue([{ id: 1, name: 'Player One', selected: 1 }]);
  });

  it('returns 200', async () => {
    const res = await request(app).get('/populated-scorecard-beta/42');
    expect(res.status).toBe(200);
  });

  it('fetches the scorecard by the ID in the URL', async () => {
    await request(app).get('/populated-scorecard-beta/42');
    expect(Fixture.getScorecardById).toHaveBeenCalledWith('42');
  });

  // Reached with ?notified=0 when POST /email-scorecard could not email the results
  // secretary. Rendering nothing would leave a captain whose draft nobody has been told
  // about believing it had been announced.
  it('warns the captain when the draft was filed but not announced', async () => {
    const res = await request(app).get('/populated-scorecard-beta/42?notified=0');

    expect(res.status).toBe(200);
    expect(res.text).toMatch(/couldn't email the results secretary/i);
    expect(res.text).toMatch(/scorecard is saved/i);
  });

  // The publish gate (HARD-24) accepts a superadmin session OR a valid draft token, and
  // the token has to reach it somehow: the results secretary following the emailed link
  // may have no session at all. These two assertions are the other half of that gate —
  // without the hidden fields it would be superadmin-only in practice, and the secretary
  // would discover that mid-validation with a POST body already lost to a /login redirect.
  //
  // Asserted on the rendered HTML rather than on the render locals, for the reason
  // CLAUDE.md gives: the older tests in this repo mocked `res.render` and checked only
  // which view was chosen, which is how a blank form stayed green.
  it('carries the draft id and token into the publish form as hidden fields', async () => {
    Fixture.getScorecardById.mockResolvedValue([
      { ...mockScorecardRow[0], confirmToken: 'c'.repeat(64) },
    ]);

    const res = await request(app).get('/populated-scorecard-beta/42?t=' + 'c'.repeat(64));

    expect(res.status).toBe(200);
    expect(res.text).toMatch(/<input type="hidden" name="draftId" value="42">/);
    expect(res.text).toMatch(new RegExp('<input type="hidden" name="t" value="' + 'c'.repeat(64) + '">'));
  });

  // A draft filed before migration 011 has no token, and 1,557 of them are in that state.
  // It opens for a superadmin (this file's session; REARCH-09), but the page must not hand
  // out a token that would publish it: those are publishable by that session only.
  it('renders an empty token for a tokenless draft, which cannot publish by token', async () => {
    const res = await request(app).get('/populated-scorecard-beta/42');

    expect(res.status).toBe(200);
    expect(res.text).toMatch(/<input type="hidden" name="t" value="">/);
  });

  it('says nothing of the sort on an ordinary visit', async () => {
    const res = await request(app).get('/populated-scorecard-beta/42');
    expect(res.text).not.toMatch(/couldn't email the results secretary/i);
  });

  // Where the captain lands after filing. It used to be the editable wizard the results
  // secretary publishes from, carrying the draft's token — which IS a publish credential —
  // so a captain who walked it through again and pressed Submit published their own
  // result (draft 2449, 23 Sep 2026). After filing there must be nothing to submit.
  describe('straight after filing (?filed=1)', () => {
    const token = 'c'.repeat(64);
    beforeEach(() => {
      const games = {};
      for (let n = 1; n <= 18; n++) {
        games['Game' + n + 'homeScore'] = n <= 7 ? 21 : 15;
        games['Game' + n + 'awayScore'] = n <= 7 ? 12 : 21;
      }
      Fixture.getScorecardById.mockResolvedValue([{ ...mockScorecardRow[0], ...games, confirmToken: token }]);
      Team.getAllAndSelectedById
        .mockResolvedValueOnce([{ id: 9, name: 'Other', selected: false }, { id: 10, name: 'Alderley Park A', selected: true }])
        .mockResolvedValueOnce([{ id: 20, name: 'GHAP A', selected: true }]);
    });

    it('renders no publish form and no way into it', async () => {
      const res = await request(app).get('/populated-scorecard-beta/42?t=' + token + '&filed=1');

      expect(res.status).toBe(200);
      expect(res.text).not.toMatch(/action="\/scorecard-beta"/);
      expect(res.text).not.toMatch(/name="t"/);
      // The page's own Enter Result button; the nav menu has a link of the same name.
      expect(res.text).not.toMatch(/href="#signupModal"/);
      expect(res.text).not.toMatch(/id="signupModal"/);
    });

    it('tells the captain it has been received, and plays the score back', async () => {
      const res = await request(app).get('/populated-scorecard-beta/42?t=' + token + '&filed=1');

      expect(res.text).toMatch(/Scorecard received/);
      expect(res.text).toMatch(/Alderley Park A 7&ndash;11 GHAP A/);
      expect(res.text).toMatch(/<tr data-game="1"><td>1<\/td><td class="home">21<\/td><td class="away">12<\/td><\/tr>/);
      expect(res.text).toMatch(/<tr data-game="18">/);
    });

    it('still warns when the results secretary was not told', async () => {
      const res = await request(app).get('/populated-scorecard-beta/42?t=' + token + '&filed=1&notified=0');
      expect(res.text).toMatch(/couldn't email the results secretary/i);
    });

    // The emailed link carries no `filed`, and it is how the results secretary publishes.
    it('leaves the emailed link editable', async () => {
      const res = await request(app).get('/populated-scorecard-beta/42?t=' + token);
      expect(res.text).toMatch(/action="\/scorecard-beta"/);
      expect(res.text).not.toMatch(/Scorecard received/);
    });
  });

  it('returns 500 when scorecard is not found', async () => {
    Fixture.getScorecardById.mockRejectedValue(new Error('not found'));
    const res = await request(app).get('/populated-scorecard-beta/99');
    expect(res.status).toBe(500);
  });
});

// ── POST /scorecard-beta ──────────────────────────────────────────────────────

describe('POST /scorecard-beta', () => {
  describe('with invalid scores', () => {
    it('returns 200 and re-renders the form with error messages', async () => {
      Division.getAllByLeague.mockResolvedValue(mockDivisions);

      const res = await request(app)
        .post('/scorecard-beta')
        .send({ ...validScorecard(), Game1homeScore: '0', Game1awayScore: '0' });

      expect(res.status).toBe(200);
    });

    it('does not write any games to the database on validation failure', async () => {
      Division.getAllByLeague.mockResolvedValue(mockDivisions);

      await request(app)
        .post('/scorecard-beta')
        .send({ ...validScorecard(), Game1homeScore: '0', Game1awayScore: '0' });

      expect(Game.createBatch).not.toHaveBeenCalled();
    });
  });

  describe('with valid data', () => {
    beforeEach(() => {
      setupFullFixtureMocks();
    });

    it('returns 200 on success', async () => {
      const res = await request(app)
        .post('/scorecard-beta')
        .send(validScorecard());
      expect(res.status).toBe(200);
    });

    it('looks up the fixture by home and away team names', async () => {
      await request(app).post('/scorecard-beta').send(validScorecard());
      expect(Fixture.getFixturesForTeams).toHaveBeenCalledWith(
        expect.objectContaining({ homeTeam: '10', awayTeam: '20' })
      );
    });

    it('creates exactly 18 games', async () => {
      await request(app).post('/scorecard-beta').send(validScorecard());
      const gamesArg = Game.createBatch.mock.calls[0][0];
      expect(gamesArg.data).toHaveLength(18);
    });

    it('triggers the Zapier webhook', async () => {
      await request(app).post('/scorecard-beta').send(validScorecard());
      expect(Fixture.sendResultZap).toHaveBeenCalledTimes(1);
    });

    // Threads is posted later by its own job; publishing only queues the fixture.
    describe('the Threads queue', () => {
      const ThreadsResultPost = require('../../models/threadsResultPost');
      afterEach(() => { delete process.env.SOCIAL_POST_THREADS; });

      it('queues the published fixture when SOCIAL_POST_THREADS is on', async () => {
        process.env.SOCIAL_POST_THREADS = 'true';
        await request(app).post('/scorecard-beta').send(validScorecard());
        expect(ThreadsResultPost.enqueue).toHaveBeenCalledWith(99);
      });

      it('queues nothing when it is unset', async () => {
        await request(app).post('/scorecard-beta').send(validScorecard());
        expect(ThreadsResultPost.enqueue).not.toHaveBeenCalled();
      });

      it('still publishes when the queue cannot be written', async () => {
        process.env.SOCIAL_POST_THREADS = 'true';
        ThreadsResultPost.enqueue.mockRejectedValueOnce(new Error('db down'));
        const res = await request(app).post('/scorecard-beta').send(validScorecard());
        expect(res.status).toBe(200);
        expect(Game.createBatch).toHaveBeenCalled();
      });
    });

    // Push notifications go from the publish request itself (utils/push/), and the page says
    // what happened, because nothing else would tell the person publishing.
    describe('push notifications', () => {
      const push = require('../../utils/push');
      const note = res => (/data-role="push-note">([^<]*)</.exec(res.text) || [])[1];

      it('announces the published fixture and says how many devices it reached', async () => {
        push.notifyResult.mockResolvedValueOnce({ notifications: 1, subscribers: 4, sent: 3, failed: 1, removed: 0 });
        const res = await request(app).post('/scorecard-beta').send(validScorecard());
        expect(push.notifyResult).toHaveBeenCalledWith(99);
        expect(note(res)).toBe('Push notification sent to 3 of 4 devices (1 failed).');
      });

      it('says when a republished result was already announced', async () => {
        push.notifyResult.mockResolvedValueOnce({ skipped: 'already sent' });
        const res = await request(app).post('/scorecard-beta').send(validScorecard());
        expect(note(res)).toBe('Push notifications for this result were already sent.');
      });

      it('still publishes, and says so, when the push step fails', async () => {
        push.notifyResult.mockRejectedValueOnce(new Error('push service down'));
        const res = await request(app).post('/scorecard-beta').send(validScorecard());
        expect(res.status).toBe(200);
        expect(Game.createBatch).toHaveBeenCalled();
        expect(note(res)).toBe('Push notifications could not be sent (the error is logged).');
      });
    });
  });

  // What the results email is actually HANDED. emails.test.js asserts the template
  // renders correctly for given data; nothing asserted what the controller gives it, and
  // both of these bugs lived in exactly that gap.
  describe('the published-result email', () => {
    const ejs = require('ejs');

    async function templateDataFor(name) {
      setupFullFixtureMocks();
      await request(app).post('/scorecard-beta').send(validScorecard());
      const call = ejs.renderFile.mock.calls.find(c => String(c[0]).includes(name));
      return call && call[1];
    }

    it('hands the template every player stat row, not the second one', async () => {
      const data = await templateDataFor('website-updated');

      expect(Array.isArray(data.matchStats)).toBe(true);
      expect(data.matchStats).toHaveLength(3);
      expect(data.matchStats.map(r => r.name)).toContain('Darren Corner');
    });

    // The template guards with `if (matchStats && matchStats.length)`, so anything
    // without a length silently removes the whole table. `matchStats[1]` was a single
    // row object — no length — which is how the stats disappeared from every result
    // email without a single test noticing.
    it('hands it something with a length, so the table is not silently dropped', async () => {
      const data = await templateDataFor('website-updated');
      expect(data.matchStats.length).toBeGreaterThan(0);
    });

    // The card is generated on demand by GET /resultImage/... — the same URL Make.com
    // posts to Facebook. It used to point at a static file under
    // /static/beta/images/generated/ named `HomeTeamAwayTeam.jpg`, spaces to dashes and
    // the two names run together with no separator. Nothing has written that name since
    // May, so the src 404'd in every result email and showed a broken image.
    it('points the social image at the on-demand card, with the segments encoded', async () => {
      const data = await templateDataFor('website-updated');

      expect(data.resultImageUrl).toContain('/resultImage/');
      expect(data.resultImageUrl).not.toContain('/static/beta/images/generated/');
      // Team names contain spaces; a raw one is not a legal URL character and is what
      // Facebook rejected on the webhook side.
      expect(data.resultImageUrl).not.toMatch(/ /);
      expect(data.resultImageUrl).toMatch(/^https:\/\//);
    });
  });

  describe('when fixture lookup fails', () => {
    it('propagates the error', async () => {
      Fixture.getFixturesForTeams.mockRejectedValue(new Error('fixture not found'));
      Division.getAllByLeague.mockResolvedValue(mockDivisions);

      const res = await request(app)
        .post('/scorecard-beta')
        .send(validScorecard());

      expect(res.status).toBe(500);
    });
  });

  // The result and its games must land together or not at all.
  //
  // They were two independent writes with the fixture first, so anything that threw
  // afterwards left a score in the league table with no games behind it — player
  // stats, pair stats and ELO all silently omitting the match. Three fixtures from
  // last season are still in that state (#6117, #6576, #6037), unnoticed for a whole
  // season because a half-applied result renders perfectly.
  describe('atomicity', () => {
    beforeEach(() => {
      setupFullFixtureMocks();
    });

    it('writes the result and the games in one transaction', async () => {
      await request(app).post('/scorecard-beta').send(validScorecard());

      expect(db.withTransaction).toHaveBeenCalledTimes(1);
      // Both writes received the transaction (its connection, or its query builder on that
      // connection), not a fresh one.
      expect(Fixture.updateById).toHaveBeenCalledWith(expect.anything(), 99, db.__lastTransactionConn);
      expect(Game.createBatch).toHaveBeenCalledWith(expect.anything(), db.__lastTransactionTrx);
    });

    it('does not record the result when the games cannot be written', async () => {
      Game.createBatch.mockRejectedValue(new Error('insert exploded'));

      const res = await request(app).post('/scorecard-beta').send(validScorecard());

      // The transaction rolls back, so the request fails honestly rather than leaving
      // a score with nothing behind it.
      expect(res.status).toBe(500);
      expect(db.__rolledBack).toBe(true);
    });
  });

  // The games carried each player's new ELO and player.rating never heard about it:
  // only a backfill wrote that column, so /player-stats showed every new player blank
  // and everyone else as of the last backfill (7 blank, 118 stale, Sep 2026).
  describe('player ratings', () => {
    beforeEach(() => {
      setupFullFixtureMocks();
      Player.refreshRatings.mockResolvedValue();
    });

    it('refreshes the rating of every player in the lineup once the games are saved', async () => {
      await request(app).post('/scorecard-beta').send(validScorecard());

      expect(Player.refreshRatings).toHaveBeenCalledTimes(1);
      const [ids] = Player.refreshRatings.mock.calls[0];
      expect([...ids].sort((a, b) => a - b)).toEqual(
        ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12']
      );
      // After the commit: it reads the new games back, so it has to see them.
      expect(Player.refreshRatings.mock.invocationCallOrder[0])
        .toBeGreaterThan(Game.createBatch.mock.invocationCallOrder[0]);
    });

    it('a failed refresh does not cost the captain the result', async () => {
      Player.refreshRatings.mockRejectedValue(new Error('rating refresh exploded'));

      const res = await request(app).post('/scorecard-beta').send(validScorecard());

      expect(res.status).toBe(200);
      expect(db.__rolledBack).toBe(false);
    });

    // A result published after a later one used to leave that later one rated as if
    // this match had never been played (21 Oct 2026). utils/eloChain re-rates forward.
    it('re-rates forward from this fixture once the games are saved', async () => {
      eloChain.rerateFrom.mockResolvedValue({ fixtures: 1, games: 0, players: 12 });
      await request(app).post('/scorecard-beta').send(validScorecard());

      expect(eloChain.rerateFrom).toHaveBeenCalledWith(99);
      expect(eloChain.rerateFrom.mock.invocationCallOrder[0])
        .toBeGreaterThan(Game.createBatch.mock.invocationCallOrder[0]);
    });

    it('a failed re-rate does not cost the captain the result', async () => {
      eloChain.rerateFrom.mockRejectedValue(new Error('chain exploded'));

      const res = await request(app).post('/scorecard-beta').send(validScorecard());

      expect(res.status).toBe(200);
      expect(db.__rolledBack).toBe(false);
      expect(Player.refreshRatings).toHaveBeenCalledTimes(1);
    });

    it('asks for ranks relative to the fixture\'s own division', async () => {
      await request(app).post('/scorecard-beta').send(validScorecard());
      expect(Player.getPrevRating).toHaveBeenCalledWith(
        '2026-01-15', expect.any(Object), { fallbackRank: 1 }
      );
    });
  });

  // Everything after the commit is notification and presentation. None of it may cost
  // the captain a result that is already saved — which is how a momentary SES outage
  // used to turn into a captain resubmitting and being told "no matching fixtures".
  describe('when a post-commit step fails', () => {
    beforeEach(() => {
      setupFullFixtureMocks();
    });

    it('still succeeds when the results email cannot be sent', async () => {
      ses.sendEmail.mockRejectedValue(new Error('SES is having a moment'));

      const res = await request(app).post('/scorecard-beta').send(validScorecard());

      expect(res.status).toBe(200);
      expect(Game.createBatch).toHaveBeenCalled();
      // And the captain is told the difference between "saved" and "saved and notified".
      expect(res.text).toMatch(/couldn't email the results secretary/i);
    });

    it('still succeeds when the Zapier webhook fails', async () => {
      Fixture.sendResultZap.mockRejectedValue(new Error('zap down'));
      const res = await request(app).post('/scorecard-beta').send(validScorecard());
      expect(res.status).toBe(200);
    });

    it('still succeeds when the confirmation-page data cannot be fetched', async () => {
      Player.getMatchStats.mockRejectedValue(new Error('stats down'));
      const res = await request(app).post('/scorecard-beta').send(validScorecard());
      expect(res.status).toBe(200);
    });
  });

  // A captain resubmitting used to read the literal string "no matching fixtures" on
  // the 500 page, and reasonably conclude nothing had saved.
  describe('when the fixture cannot be matched', () => {
    beforeEach(() => {
      setupFullFixtureMocks();
      Fixture.resolveFixtureForResult.mockImplementation(
        jest.requireActual('../../models/fixture').resolveFixtureForResult
      );
    });

    it('tells a captain the result is already recorded, and writes nothing', async () => {
      Fixture.getFixturesForTeams.mockResolvedValue([
        { id: 99, status: 'complete', date: '2026-01-15', homeScore: 11, awayScore: 7 }
      ]);

      const res = await request(app).post('/scorecard-beta').send(validScorecard());

      expect(res.status).toBe(409);
      expect(res.text).toMatch(/already recorded/i);
      expect(res.text).toContain('11');
      expect(res.text).not.toMatch(/no matching fixtures/i);
      expect(Fixture.updateById).not.toHaveBeenCalled();
      expect(Game.createBatch).not.toHaveBeenCalled();
    });

    it('refuses to guess between two open fixtures for the same pairing', async () => {
      Fixture.getFixturesForTeams.mockResolvedValue([
        { id: 99, status: 'outstanding', date: '2026-01-15' },
        { id: 77, status: 'outstanding', date: '2026-03-02' }
      ]);
      // Submitted date matches neither, so there is nothing to disambiguate on.
      const res = await request(app)
        .post('/scorecard-beta')
        .send(validScorecard({ date: '2026-02-01' }));

      expect(res.status).toBe(409);
      expect(res.text).toMatch(/can't tell which match/i);
      expect(Game.createBatch).not.toHaveBeenCalled();
    });

    it('picks the fixture matching the submitted date when two are open', async () => {
      Fixture.getFixturesForTeams.mockResolvedValue([
        { id: 99, status: 'outstanding', date: '2026-01-15', rank: 1, name: 'Division 1' },
        { id: 77, status: 'outstanding', date: '2026-03-02', rank: 1, name: 'Division 1' }
      ]);

      const res = await request(app)
        .post('/scorecard-beta')
        .send(validScorecard({ date: '2026-03-02' }));

      expect(res.status).toBe(200);
      expect(Fixture.updateById).toHaveBeenCalledWith(expect.anything(), 77, expect.anything());
    });

    it('explains a rearranged fixture instead of failing', async () => {
      Fixture.getFixturesForTeams.mockResolvedValue([
        { id: 99, status: 'rearranged', date: '2026-01-15' }
      ]);
      const res = await request(app).post('/scorecard-beta').send(validScorecard());
      expect(res.status).toBe(409);
      expect(res.text).toMatch(/rearranged/i);
    });

    it('404s when the pairing has no fixture at all', async () => {
      Fixture.getFixturesForTeams.mockResolvedValue([]);
      const res = await request(app).post('/scorecard-beta').send(validScorecard());
      expect(res.status).toBe(404);
      expect(res.text).toMatch(/can't find that fixture/i);
    });
  });

  // Nothing checked that a result was a possible one. Eight fixtures in the live table
  // record something other than 18 games, a 3–3 among them.
  describe('score totals', () => {
    beforeEach(() => {
      setupFullFixtureMocks();
    });

    it('refuses a result that does not total 18 games', async () => {
      const res = await request(app)
        .post('/scorecard-beta')
        .send(validScorecard({ homeScore: '3', awayScore: '3' }));

      expect(res.status).toBe(409);
      expect(res.text).toMatch(/don't add up to a match/i);
      expect(Fixture.updateById).not.toHaveBeenCalled();
      expect(Game.createBatch).not.toHaveBeenCalled();
    });

    it('accepts a result that totals 18', async () => {
      const res = await request(app)
        .post('/scorecard-beta')
        .send(validScorecard({ homeScore: '11', awayScore: '7' }));
      expect(res.status).toBe(200);
    });
  });
});

// ── HARD-03: the photo endpoint and the confirmation link ─────────────────────
//
// POST /add-scorecard-photo/:id was unauthenticated, wrote req.body.imgURL against any
// draft id, and interpolated that value unescaped into an HTML email sent from
// results@stockport-badminton.co.uk — so a crafted value rewrote the message itself and
// arrived as a phishing mail from our own verified domain, at the one inbox that is
// expecting exactly that email.
//
// And /populated-scorecard-beta/:id took only the draft's sequential id, so every
// scorecard ever filed could be walked by counting.

const BUCKET = 'badmintontemp';
const PHOTO_URL = `https://${BUCKET}.s3.eu-west-1.amazonaws.com/scorecards/20262027/photo.jpg`;
// The Host header Firebase actually forwards to Cloud Run. Any link built from it goes
// to a hostname that is not the site.
const CLOUD_RUN_HOST = 'league-site-akvq7tsxuq-nw.a.run.app';

function updateResult(affectedRows) {
  return Object.assign([], { affectedRows });
}

// jest.clearAllMocks() clears calls but keeps implementations, and the post-commit
// describe above leaves ses.sendEmail rejecting. Every describe below sends mail, so it
// has to be put back or they all see an SES outage that no test asked for.
function sesWorks() {
  ses.sendEmail.mockResolvedValue({});
}

describe('POST /add-scorecard-photo/:id', () => {
  beforeEach(() => {
    sesWorks();
    process.env.S3_BUCKET_NAME = BUCKET;
    Fixture.getScorecardById.mockResolvedValue([
      { id: 7, 'scoresheet-url': '', confirmToken: null }
    ]);
    Fixture.updateScorecardPhoto.mockResolvedValue(updateResult(1));
  });

  describe('the imgURL', () => {
    it('is rejected when it points somewhere other than our bucket', async () => {
      const res = await request(app)
        .post('/add-scorecard-photo/7')
        .send({ imgURL: 'https://evil.example.com/scorecard.jpg' });

      expect(res.status).toBe(400);
      expect(Fixture.updateScorecardPhoto).not.toHaveBeenCalled();
      expect(ses.sendEmail).not.toHaveBeenCalled();
    });

    it('is rejected when it carries HTML metacharacters, so nothing is emailed at all', async () => {
      const res = await request(app)
        .post('/add-scorecard-photo/7')
        .send({ imgURL: `${PHOTO_URL}"><a href="https://evil.example.com">Confirm</a>` });

      expect(res.status).toBe(400);
      expect(ses.sendEmail).not.toHaveBeenCalled();
    });

    it('is rejected when it is a javascript: URL', async () => {
      const res = await request(app)
        .post('/add-scorecard-photo/7')
        .send({ imgURL: 'javascript:alert(document.domain)' });

      expect(res.status).toBe(400);
      expect(ses.sendEmail).not.toHaveBeenCalled();
    });

    it('is stored, and emailed, when it really is a photo in our bucket', async () => {
      const res = await request(app)
        .post('/add-scorecard-photo/7')
        .send({ imgURL: PHOTO_URL });

      expect(res.status).toBe(200);
      expect(Fixture.updateScorecardPhoto).toHaveBeenCalledWith('7', PHOTO_URL);
      expect(ses.sendEmail).toHaveBeenCalledTimes(1);
      const html = emailBodyOf(ses.sendEmail.mock.calls[0][0]);
      // The bucket URL is what gets *stored*; what gets *emailed* is the proxy path.
      // This asserted PHOTO_URL until HARD-02b made the objects private — a bucket link
      // in this mail is now an AccessDenied page for the results secretary, and the
      // bucket URL was itself the only authorization the photo had.
      expect(html).toContain('/scorecard-photo/7');
      expect(html).not.toContain(PHOTO_URL);
    });
  });

  describe('the emailed confirmation link', () => {
    it('uses the public origin even when the Host header is the Cloud Run one', async () => {
      await request(app)
        .post('/add-scorecard-photo/7')
        .set('Host', CLOUD_RUN_HOST)
        .send({ imgURL: PHOTO_URL });

      const html = emailBodyOf(ses.sendEmail.mock.calls[0][0]);
      expect(html).toContain('https://stockport-badminton.co.uk/populated-scorecard-beta/7');
      expect(html).not.toContain(CLOUD_RUN_HOST);
    });

    it('carries the draft token when the draft has one', async () => {
      Fixture.getScorecardById.mockResolvedValue([
        { id: 7, 'scoresheet-url': '', confirmToken: 'tok-en-123' }
      ]);

      await request(app)
        .post('/add-scorecard-photo/7')
        .send({ imgURL: PHOTO_URL, token: 'tok-en-123' });

      const html = emailBodyOf(ses.sendEmail.mock.calls[0][0]);
      expect(html).toContain('/populated-scorecard-beta/7?t=tok-en-123');
    });
  });

  describe('the write itself', () => {
    it('404s for a draft that does not exist, rather than writing against the id', async () => {
      Fixture.getScorecardById.mockResolvedValue([]);

      const res = await request(app)
        .post('/add-scorecard-photo/9999')
        .send({ imgURL: PHOTO_URL });

      expect(res.status).toBe(404);
      expect(Fixture.updateScorecardPhoto).not.toHaveBeenCalled();
      expect(ses.sendEmail).not.toHaveBeenCalled();
    });

    it('refuses to replace a photo that is already there', async () => {
      Fixture.getScorecardById.mockResolvedValue([
        { id: 7, 'scoresheet-url': `https://${BUCKET}.s3.eu-west-1.amazonaws.com/original.jpg`, confirmToken: null }
      ]);

      const res = await request(app)
        .post('/add-scorecard-photo/7')
        .send({ imgURL: PHOTO_URL });

      expect(res.status).toBe(409);
      expect(Fixture.updateScorecardPhoto).not.toHaveBeenCalled();
      expect(ses.sendEmail).not.toHaveBeenCalled();
    });

    it('409s when the guarded UPDATE matched nothing, so no email claims a write that did not happen', async () => {
      Fixture.updateScorecardPhoto.mockResolvedValue(updateResult(0));

      const res = await request(app)
        .post('/add-scorecard-photo/7')
        .send({ imgURL: PHOTO_URL });

      expect(res.status).toBe(409);
      expect(ses.sendEmail).not.toHaveBeenCalled();
    });

    it('requires the draft token when the draft has one', async () => {
      Fixture.getScorecardById.mockResolvedValue([
        { id: 7, 'scoresheet-url': '', confirmToken: 'the-real-token' }
      ]);

      const res = await request(app)
        .post('/add-scorecard-photo/7')
        .send({ imgURL: PHOTO_URL, token: 'a-guess' });

      expect(res.status).toBe(403);
      expect(Fixture.updateScorecardPhoto).not.toHaveBeenCalled();
      expect(ses.sendEmail).not.toHaveBeenCalled();
    });

    it('accepts the draft token when it matches', async () => {
      Fixture.getScorecardById.mockResolvedValue([
        { id: 7, 'scoresheet-url': '', confirmToken: 'the-real-token' }
      ]);

      const res = await request(app)
        .post('/add-scorecard-photo/7')
        .send({ imgURL: PHOTO_URL, token: 'the-real-token' });

      expect(res.status).toBe(200);
      expect(Fixture.updateScorecardPhoto).toHaveBeenCalledWith('7', PHOTO_URL);
    });

    // Grandfathered: drafts filed before the token column existed have none.
    it('still accepts a photo for a draft that has no token', async () => {
      const res = await request(app)
        .post('/add-scorecard-photo/7')
        .send({ imgURL: PHOTO_URL });

      expect(res.status).toBe(200);
    });
  });
});

// The escaping is the second line of defence behind the URL check above, and is proved
// directly here because no value that survives validation can exercise it.
//
// This used to exercise `buildPhotoEmailHtml`, which concatenated the HTML and escaped by
// hand. That is gone; the email is now views/emails/scorecard-photo-added.ejs, compiled
// from MJML. So the assertion moved to the template — the property that matters is that a
// hostile URL cannot alter the message's structure, not which function builds it. An EJS
// `<%= %>` tag escapes, which is exactly why the templates retire the hand-rolled rule.
describe('the photo email template', () => {
  const ejs = jest.requireActual('ejs');

  it('cannot have its structure altered by the URL it is given', async () => {
    const hostile = 'https://x/a.jpg"><a href="https://evil.example.com">Confirm</a><!--';
    const html = await ejs.renderFile('views/emails/scorecard-photo-added.ejs', {
      photoUrl: hostile,
      confirmUrl: 'https://stockport-badminton.co.uk/x',
      logoUrl: 'https://stockport-badminton.co.uk/logo.png',
      whyReceiving: 'test',
    });

    // The injected anchor must not exist as markup.
    expect(html).not.toContain('evil.example.com">Confirm');
    expect(html).not.toContain('"><a href="https://evil');

    // It IS present, inert, inside the href — escaped rather than parsed. Asserted by the
    // property, not by the entity spelling: EJS writes `&#34;` where the hand-rolled
    // escaper wrote `&quot;`, and pinning either would be testing the escaper's taste.
    const quoted = html.includes('&#34;') || html.includes('&quot;');
    expect(quoted).toBe(true);
    expect(html).toMatch(/href="https:\/\/x\/a\.jpg&#(34|x22);/);
  });
});

// ── HARD-03: the confirmation link needs the token ───────────────────────────

describe('GET /populated-scorecard-beta/:id with tokens', () => {
  const draft = (overrides = {}) => [{
    id: 42, division: 1, homeTeam: 10, awayTeam: 20,
    homeMan1: 1, homeMan2: 2, homeMan3: 3,
    homeLady1: 4, homeLady2: 5, homeLady3: 6,
    awayMan1: 7, awayMan2: 8, awayMan3: 9,
    awayLady1: 10, awayLady2: 11, awayLady3: 12,
    'scoresheet-url': '', confirmToken: null,
    ...overrides,
  }];

  beforeEach(() => {
    Division.getAllAndSelectedById.mockResolvedValue([{ id: 1, name: 'Division 1', selected: 1 }]);
    Team.getAllAndSelectedById.mockResolvedValue([{ id: 10, name: 'Mellor A', selected: 1 }]);
    // populated-scorecard.ejs prints first_name/family_name, not name — assert on what
    // the template really renders, not on what the mock happens to carry.
    Player.getEligiblePlayersAndSelectedById.mockResolvedValue([
      { id: 1, first_name: 'Player', family_name: 'One', first: 1 }
    ]);
  });

  it('does not render a scorecard when the draft has a token and the URL has none', async () => {
    Fixture.getScorecardById.mockResolvedValue(draft({ confirmToken: 'the-real-token' }));

    const res = await request(app).get('/populated-scorecard-beta/42');

    expect(res.status).toBe(403);
    expect(res.text).not.toContain('Player One');
    expect(res.text).not.toContain('signupForm');
  });

  it('does not render a scorecard for a guessed token', async () => {
    Fixture.getScorecardById.mockResolvedValue(draft({ confirmToken: 'the-real-token' }));

    const res = await request(app).get('/populated-scorecard-beta/42?t=a-guess');

    expect(res.status).toBe(403);
    expect(res.text).not.toContain('Player One');
  });

  it('renders for the token that was emailed', async () => {
    Fixture.getScorecardById.mockResolvedValue(draft({ confirmToken: 'the-real-token' }));

    const res = await request(app).get('/populated-scorecard-beta/42?t=the-real-token');

    expect(res.status).toBe(200);
    expect(res.text).toContain('Player One');
  });

  // This file's session is a superadmin; anyone else is refused a tokenless draft, which
  // scorecard-publish-authority.test.js covers (REARCH-09).
  it('renders a draft that has no token stored for a superadmin', async () => {
    Fixture.getScorecardById.mockResolvedValue(draft());

    const res = await request(app).get('/populated-scorecard-beta/42');

    expect(res.status).toBe(200);
    expect(res.text).toContain('Player One');
  });

  it('404s for a draft that does not exist, instead of crashing on row zero', async () => {
    Fixture.getScorecardById.mockResolvedValue([]);

    const res = await request(app).get('/populated-scorecard-beta/9999');

    expect(res.status).toBe(404);
  });

  // Sentry NODE-1E, 18 Dec 2026: a scraper requested the literal
  // `/populated-scorecard-beta/${req.params.id}`, lifted from old code in the public repo.
  // The string reached Postgres as an integer and came back as a 500 and a Sentry issue.
  // A draft id is digits; anything else is a page that does not exist, and the database
  // is never asked.
  describe.each([
    ['get', '/populated-scorecard-beta/%24%7Breq.params.id%7D'],
    ['get', '/scorecard-photo/abc'],
    ['post', '/add-scorecard-photo/abc'],
    ['post', '/scorecard-photo/abc/replace'],
  ])('%s %s with a non-numeric id', (method, path) => {
    it('404s without querying the database', async () => {
      Fixture.getScorecardById.mockClear();

      const res = await request(app)[method](path);

      expect(res.status).toBe(404);
      expect(Fixture.getScorecardById).not.toHaveBeenCalled();
    });
  });

  it('keeps the token out of the page canonical', async () => {
    Fixture.getScorecardById.mockResolvedValue(draft({ confirmToken: 'the-real-token' }));

    const res = await request(app).get('/populated-scorecard-beta/42?t=the-real-token');

    expect(res.text).toContain('href="https://stockport-badminton.co.uk/populated-scorecard-beta/42"');
    expect(res.text).not.toContain('/populated-scorecard-beta/42?t=');
  });
});

// ── HARD-03: the draft gets a token when it is filed ─────────────────────────

describe('POST /email-scorecard link and token', () => {
  beforeEach(() => {
    sesWorks();
    process.env.S3_BUCKET_NAME = BUCKET;
    Fixture.createScorecard.mockResolvedValue([{ id: 42 }]);
  });

  it('stores a token on the new draft', async () => {
    await request(app).post('/email-scorecard').send(validScorecard());

    const written = Fixture.createScorecard.mock.calls[0][0];
    expect(typeof written.confirmToken).toBe('string');
    expect(written.confirmToken.length).toBeGreaterThanOrEqual(32);
  });

  it('emails a link on the public origin, not the Cloud Run host', async () => {
    await request(app)
      .post('/email-scorecard')
      .set('Host', CLOUD_RUN_HOST)
      .send(validScorecard());

    const html = emailBodyOf(ses.sendEmail.mock.calls[0][0]);
    expect(html).toContain('https://stockport-badminton.co.uk/populated-scorecard-beta/42?t=');
    expect(html).not.toContain(CLOUD_RUN_HOST);
  });

  it('emails a link carrying the same token it stored', async () => {
    await request(app).post('/email-scorecard').send(validScorecard());

    const token = Fixture.createScorecard.mock.calls[0][0].confirmToken;
    const html = emailBodyOf(ses.sendEmail.mock.calls[0][0]);
    expect(html).toContain('/populated-scorecard-beta/42?t=' + token);
    // The emailed link is the one the results secretary publishes from, so it must not
    // open the captain's read-only view.
    expect(html).not.toContain('filed=1');
  });

  it('redirects the captain to a URL that carries the token, so their own draft opens', async () => {
    const res = await request(app).post('/email-scorecard').send(validScorecard());

    const token = Fixture.createScorecard.mock.calls[0][0].confirmToken;
    expect(res.headers.location).toBe('/populated-scorecard-beta/42?t=' + token + '&filed=1');
  });

  // The other end of the same injection: this handler emails req.body['scoresheet-url']
  // as an anchor too. A result must not be lost over it, so the URL is dropped and the
  // draft still saved.
  it('saves the draft but drops an off-bucket scoresheet URL', async () => {
    const res = await request(app)
      .post('/email-scorecard')
      .send(validScorecard({ 'scoresheet-url': 'https://evil.example.com/x.jpg">' }));

    expect(res.status).toBe(302);
    expect(Fixture.createScorecard).toHaveBeenCalledTimes(1);
    expect(Fixture.createScorecard.mock.calls[0][0]['scoresheet-url']).toBe('');
    const html = emailBodyOf(ses.sendEmail.mock.calls[0][0]);
    expect(html).not.toContain('evil.example.com');
  });

  it('keeps a scoresheet URL that really is in our bucket', async () => {
    await request(app)
      .post('/email-scorecard')
      .send(validScorecard({ 'scoresheet-url': PHOTO_URL }));

    expect(Fixture.createScorecard.mock.calls[0][0]['scoresheet-url']).toBe(PHOTO_URL);
    const html = emailBodyOf(ses.sendEmail.mock.calls[0][0]);
    // Stored as the bucket URL, emailed as the proxy path — see HARD-02b, and the
    // same change to the sibling assertion in POST /add-scorecard-photo/:id above.
    expect(html).toContain('/scorecard-photo/');
    expect(html).not.toContain(PHOTO_URL);
  });
});

// ── HARD-03: the photo-upload list has to carry the token ────────────────────

describe('GET /email-scorecard passes each draft token to the page', () => {
  beforeEach(() => {
    Division.getAllByLeague.mockResolvedValue(mockDivisions);
    Auth.getManagementAPIKey.mockResolvedValue('mock-token');
    axios.get.mockResolvedValue({ data: [{ email: 'test@test.com', app_metadata: {} }] });
  });

  it('renders the token alongside the file input, so the POST can prove it', async () => {
    Fixture.getMissingScorecardPhotos.mockResolvedValue([
      { id: 7, homeTeam: 'Mellor A', awayTeam: 'Canute A', confirmToken: 'tok-en-123' }
    ]);

    const res = await request(app).get('/email-scorecard');

    expect(res.status).toBe(200);
    expect(res.text).toContain('tok-en-123');
  });

  it('renders the list for a legacy draft with no token', async () => {
    Fixture.getMissingScorecardPhotos.mockResolvedValue([
      { id: 7, homeTeam: 'Mellor A', awayTeam: 'Canute A', confirmToken: null }
    ]);

    const res = await request(app).get('/email-scorecard');

    expect(res.status).toBe(200);
    expect(res.text).toContain('Mellor A');
  });
});

// ── HARD-02b: the emails link the proxy, never the bucket ─────────────────────
//
// Both emails to the results secretary used to carry the raw S3 URL of the photo. That
// URL *was* the authorization on the photo — public-read, forever, for anyone the mail
// was ever forwarded to — and once the objects are private it is an AccessDenied page
// for the one person who has to look at it. Both now link GET /scorecard-photo/:id,
// which is gated by the draft's own confirmation token.

describe('the results-secretary emails link the photo through the proxy', () => {
  const bucketUrl = `https://${BUCKET}.s3.eu-west-1.amazonaws.com/scorecards/20262027/card.jpg`;

  function htmlOfLastEmail() {
    const call = ses.sendEmail.mock.calls[ses.sendEmail.mock.calls.length - 1][0];
    return emailBodyOf(call);
  }

  beforeEach(() => {
    sesWorks();
    process.env.S3_BUCKET_NAME = BUCKET;
  });

  // The draft-filing path — POST /email-scorecard, which writes the row, mails the
  // results secretary and redirects the captain to the confirmation page.
  it('does it when the draft is filed', async () => {
    Fixture.createScorecard.mockResolvedValue([{ id: 4242 }]);

    const res = await request(app)
      .post('/email-scorecard')
      .send(validScorecard({ 'scoresheet-url': bucketUrl }));

    expect(res.status).toBe(302);
    const html = htmlOfLastEmail();
    expect(html).toContain('/scorecard-photo/4242');
    expect(html).not.toContain(bucketUrl);
    expect(html).not.toContain(`${BUCKET}.s3`);
    // Still the site's own origin, not the Cloud Run hostname — gotcha 1b.
    expect(html).not.toContain('run.app');
  });

  it('does it when a photo is attached afterwards', async () => {
    Fixture.getScorecardById.mockResolvedValue([
      { id: 7, 'scoresheet-url': '', confirmToken: 'tok-en-123' }
    ]);
    Fixture.updateScorecardPhoto.mockResolvedValue(Object.assign([], { affectedRows: 1 }));

    const res = await request(app)
      .post('/add-scorecard-photo/7')
      .send({ imgURL: bucketUrl, token: 'tok-en-123' });

    expect(res.status).toBe(200);
    const html = htmlOfLastEmail();
    // The token travels with the link, or the secretary's own email would 403.
    expect(html).toContain('/scorecard-photo/7?t=tok-en-123');
    expect(html).not.toContain(`${BUCKET}.s3`);
  });

  // What is stored is still the bucket URL. Migrating that column is a one-way door and
  // is left to the owner (HARD-02b); the reader is tolerant of both shapes instead.
  it('still stores the bucket URL, not the proxy path', async () => {
    Fixture.getScorecardById.mockResolvedValue([
      { id: 7, 'scoresheet-url': '', confirmToken: null }
    ]);
    Fixture.updateScorecardPhoto.mockResolvedValue(Object.assign([], { affectedRows: 1 }));

    await request(app).post('/add-scorecard-photo/7').send({ imgURL: bucketUrl });

    expect(Fixture.updateScorecardPhoto).toHaveBeenCalledWith('7', bucketUrl);
  });
});

// ---------------------------------------------------------------------------
// Which draft produced the result — HARD-17, migration 015
// ---------------------------------------------------------------------------
//
// A fixture's `game` rows and the draft they came from were never linked, so everything
// that needed to pair them guessed: team ids plus a date within ±3 days. 140 of 1,373
// matches have more than one draft, so for those the window offers a shortlist, not an
// answer — and every measurement in HARD-17 had to work around that.
//
// The id is in the request already, because HARD-24 put it in the publish form for the
// token gate. This asserts the publish records it.
//
// `sesWorks()` is not decoration: a describe block above leaves ses.sendEmail rejecting,
// and jest.clearAllMocks() resets calls but not implementations, so without it these run
// against a rejecting mailer. The trap is recorded in this file for that reason.

describe('POST /scorecard-beta — recording which draft produced the result', () => {
  beforeEach(() => {
    sesWorks();
    setupFullFixtureMocks();
  });

  it('writes the draft id onto the fixture', async () => {
    await request(app)
      .post('/scorecard-beta')
      .send(validScorecard({ draftId: '42', t: 'a'.repeat(64) }));

    expect(Fixture.updateById).toHaveBeenCalled();
    const [fixtureObj] = Fixture.updateById.mock.calls[0];
    expect(fixtureObj.draftId).toBe(42);
    // As a number, because the column is INTEGER and the form posts strings.
    expect(typeof fixtureObj.draftId).toBe('number');
  });

  it('leaves the column alone when the publish carries no draft id', async () => {
    await request(app).post('/scorecard-beta').send(validScorecard());

    const [fixtureObj] = Fixture.updateById.mock.calls[0];
    // Absent, not null: `updateById` builds its SET clause from the object's keys, so a
    // null would overwrite whatever provenance the row already had with nothing.
    expect('draftId' in fixtureObj).toBe(false);
  });

  it('ignores a draft id that is not a positive integer', async () => {
    for (const bad of ['0', '-3', 'abc', '1.5']) {
      Fixture.updateById.mockClear();
      await request(app).post('/scorecard-beta').send(validScorecard({ draftId: bad }));
      const [fixtureObj] = Fixture.updateById.mock.calls[0];
      expect('draftId' in fixtureObj).toBe(false);
    }
  });

  // The result itself must not change. This package is provenance only — HARD-17's
  // diagnosis is explicit that the divergence needs no data fix.
  it('changes nothing else about the recorded result', async () => {
    await request(app)
      .post('/scorecard-beta')
      .send(validScorecard({ draftId: '42', t: 'a'.repeat(64) }));

    const [fixtureObj] = Fixture.updateById.mock.calls[0];
    expect(fixtureObj.status).toBe('complete');
    expect(fixtureObj.homeScore).toBe('18');
    expect(fixtureObj.awayScore).toBe('0');
    expect(Game.createBatch).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// A later submission replaces an earlier one — HARD-17, migration 016
// ---------------------------------------------------------------------------
//
// 140 of 1,373 matches hold more than one draft. They are not a data error: a captain who
// mistypes a score files the scorecard again, and that is the correction route the site
// has always had. What was missing was any record of which one is current, so both sat
// there looking equally authoritative — and the confirmation link for the stale one still
// published, which meant publishing the older version could undo the correction.
//
// Decided 14 Sep 2026 with the league secretary: the later submission wins.

describe('POST /email-scorecard — superseding an earlier draft', () => {
  beforeEach(() => {
    sesWorks();
    setupFullFixtureMocks();
    Fixture.createScorecard.mockResolvedValue([{ id: 77 }]);
    Fixture.supersedeEarlierDrafts.mockResolvedValue(1);
  });

  it('marks earlier drafts for the same match as replaced by this one', async () => {
    await request(app)
      .post('/email-scorecard')
      .send(validScorecard({ homeTeam: '10', awayTeam: '20', date: '2026-01-15' }));

    expect(Fixture.supersedeEarlierDrafts).toHaveBeenCalledWith(
      77,
      { homeTeam: '10', awayTeam: '20', date: '2026-01-15' }
    );
  });

  // Bookkeeping about other rows must not be able to fail the draft that was just saved.
  // CLAUDE.md's rule: what a captain does about "nothing was recorded" is file it again.
  it('still files the draft when superseding fails', async () => {
    Fixture.supersedeEarlierDrafts.mockRejectedValue(new Error('db went away'));

    const res = await request(app).post('/email-scorecard').send(validScorecard());

    expect(res.status).toBe(302);
    expect(Fixture.createScorecard).toHaveBeenCalled();
  });
});

describe('POST /scorecard-beta — refusing to publish a superseded draft', () => {
  beforeEach(() => {
    sesWorks();
    setupFullFixtureMocks();
  });

  it('answers 409 and writes nothing when the draft has been replaced', async () => {
    Fixture.getDraftSupersession.mockResolvedValue({ id: 42, supersededBy: 77 });

    const res = await request(app)
      .post('/scorecard-beta')
      .send(validScorecard({ draftId: '42', t: 'a'.repeat(64) }));

    expect(res.status).toBe(409);
    expect(res.text).toMatch(/later scorecard replaced this one/i);
    expect(Fixture.updateById).not.toHaveBeenCalled();
    expect(Game.createBatch).not.toHaveBeenCalled();
  });

  // The replacement's confirmation link carries its own token. Putting it on a page that
  // the OLD token opens would hand out access the old token never had.
  it('does not leak the replacement draft’s link', async () => {
    Fixture.getDraftSupersession.mockResolvedValue({ id: 42, supersededBy: 77 });

    const res = await request(app)
      .post('/scorecard-beta')
      .send(validScorecard({ draftId: '42', t: 'a'.repeat(64) }));

    expect(res.text).not.toMatch(/populated-scorecard-beta\/77/);
  });

  it('publishes normally when the draft is still current', async () => {
    Fixture.getDraftSupersession.mockResolvedValue({ id: 42, supersededBy: null });

    const res = await request(app)
      .post('/scorecard-beta')
      .send(validScorecard({ draftId: '42', t: 'a'.repeat(64) }));

    expect(res.status).toBe(200);
    expect(Fixture.updateById).toHaveBeenCalled();
  });

  it('does not ask about supersession when no draft id was posted', async () => {
    await request(app).post('/scorecard-beta').send(validScorecard());

    expect(Fixture.getDraftSupersession).not.toHaveBeenCalled();
    expect(Fixture.updateById).toHaveBeenCalled();
  });
});

// HARD-47's acceptance test. Publishing used to post to every Meta target inside this
// request — up to 52 s, against Firebase Hosting's 60 s cut — so a slow Meta was a slow (or
// failed-looking) publish. With the real sendResultZap and a Meta that never answers, the
// publish must still complete and render, because all it does now is queue the post.
// Without the queue this test hangs and times out.
describe('POST /scorecard-beta when Meta never answers', () => {
  const meta = require('../../utils/metaPublisher');
  const SocialResultPost = require('../../models/socialResultPost');

  beforeEach(() => {
    setupFullFixtureMocks();
    meta.targets.mockReturnValue({
      stockportPage: { id: '101950371354925', token: 'not-real' },
      instagram: { id: '17841409056774880', token: 'not-real' },
      tamesidePage: null,
    });
    meta.publishEverywhere.mockImplementation(() => new Promise(() => {}));
    SocialResultPost.enqueue.mockImplementation(async (id, kinds) => kinds.map((target, i) => ({ id: i + 1, target })));
    Fixture.sendResultZap.mockImplementation(jest.requireActual('../../models/fixture').sendResultZap);
  });
  afterEach(() => {
    Fixture.sendResultZap.mockResolvedValue({});
  });

  it('publishes and renders anyway, having only queued the post for each target', async () => {
    const res = await request(app).post('/scorecard-beta').send(validScorecard()).timeout(5000);

    expect(res.status).toBe(200);
    expect(Game.createBatch).toHaveBeenCalled();
    expect(SocialResultPost.enqueue).toHaveBeenCalledWith(99, ['page', 'instagram']);
    expect(meta.publishEverywhere).not.toHaveBeenCalled();
  });
});
