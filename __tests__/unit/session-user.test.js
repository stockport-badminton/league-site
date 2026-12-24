// req.user is our own SessionUser (utils/sessionUser.js), built at login — REARCH-09 A,
// 24 Dec 2026.
//
// Before that it was the raw passport-auth0 `Profile`, with our roles written into Auth0's
// claim namespace (`_json['https://my-app.example.com/role']`) and read back by that key in
// nineteen places. A `Profile` has no `email`, so `req.user.email` was undefined on every
// request and two features silently never worked (gotcha 1a, found 17 Sep 2026). These
// tests pin the new shape against the real dependency, the upgrade of sessions stored in
// the old shape, and a guard against the old reads coming back.

process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');
const { fromLogin, upgrade, userEmail, userDisplayName, userLabel, isMesserAdmin } = require('../../utils/sessionUser');

// Built with passport-auth0's own constructor, not a hand-written object: a test against my
// description of the shape proves only that I described it consistently.
const Profile = require('passport-auth0/lib/Profile');
function profileOf(info) { return new Profile(info, JSON.stringify(info)); }
const JANE = { sub: 'auth0|abc123', name: 'Jane Captain', email: 'jane.captain@example.com', email_verified: true };

describe('fromLogin, against the real Profile', () => {
  it('the Profile itself still has no `email` — the reason for our own shape', () => {
    expect(profileOf(JANE).email).toBeUndefined();
  });

  it('builds a club admin', () => {
    const user = fromLogin(profileOf(JANE), {
      authRow: { id: 42, role: 'admin', messerAdmin: 0, clubName: 'Tatton' }, secretary: true,
    });
    expect(user).toEqual({
      id: 'auth0|abc123', email: 'jane.captain@example.com', name: 'Jane Captain', emailVerified: true,
      role: 'admin', club: 'Tatton', messerAdmin: false, secretary: true, playerId: 42,
    });
  });

  // A superadmin has no one club. It used to be the string 'All', which built
  // /manage-players/club-All links (Sentry NODE-S).
  it('gives a superadmin no club', () => {
    const user = fromLogin(profileOf(JANE), { authRow: { id: 1, role: 'superadmin', messerAdmin: 1, clubName: 'Dome' } });
    expect(user.role).toBe('superadmin');
    expect(user.club).toBeNull();
    expect(user.messerAdmin).toBe(true);
  });

  // A club is what assertClubAccess grants on, so only the admin role carries one —
  // as the old claim did. A messer admin with no role is not thereby a club admin.
  it('gives a member, or a messer admin with no role, no club and no role', () => {
    const messer = fromLogin(profileOf(JANE), { authRow: { id: 7, role: null, messerAdmin: 1, clubName: 'Dome' } });
    expect(messer).toMatchObject({ role: null, club: null, messerAdmin: true, playerId: 7 });
    const nobody = fromLogin(profileOf(JANE), { authRow: null });
    expect(nobody).toMatchObject({ role: null, club: null, messerAdmin: false, secretary: false, playerId: null });
  });

  it('ignores a role it does not know', () => {
    expect(fromLogin(profileOf(JANE), { authRow: { role: 'captain', clubName: 'Dome' } }).role).toBeNull();
  });

  it('records an unverified address', () => {
    expect(fromLogin(profileOf({ ...JANE, email_verified: false }), {}).emailVerified).toBe(false);
  });

  it('is plain data, so the session store can keep it', () => {
    const user = fromLogin(profileOf(JANE), { authRow: { role: 'admin', clubName: 'Tatton' } });
    expect(JSON.parse(JSON.stringify(user))).toEqual(user);
  });
});

// Sessions stored before the deploy hold the enriched Profile. They last ~24h; remove the
// old-shape branch of upgrade(), and these tests, after 1 Jan 2027.
describe('upgrade, for sessions stored in the old shape', () => {
  const C = 'https://my-app.example.com/';
  function oldShape(claims, info = JANE) {
    const profile = JSON.parse(JSON.stringify(profileOf(info)));   // as the store returns it
    Object.assign(profile._json, claims);
    return profile;
  }

  it('upgrades a club admin', () => {
    expect(upgrade(oldShape({ [C + 'role']: 'admin', [C + 'club']: 'Tatton', [C + 'messeradmin']: false, [C + 'secretary']: true })))
      .toEqual({
        id: 'auth0|abc123', email: 'jane.captain@example.com', name: 'Jane Captain', emailVerified: true,
        role: 'admin', club: 'Tatton', messerAdmin: false, secretary: true, playerId: null,
      });
  });

  it("turns a superadmin's 'All' into no club", () => {
    expect(upgrade(oldShape({ [C + 'role']: 'superadmin', [C + 'club']: 'All', [C + 'messeradmin']: true })))
      .toMatchObject({ role: 'superadmin', club: null, messerAdmin: true });
  });

  it('upgrades a member with no claims at all', () => {
    expect(upgrade(oldShape({}))).toMatchObject({ role: null, club: null, messerAdmin: false, secretary: false });
  });

  it('carries an unverified address across', () => {
    expect(upgrade(oldShape({}, { ...JANE, email_verified: false })).emailVerified).toBe(false);
  });

  it('leaves a new-shaped session alone', () => {
    const user = fromLogin(profileOf(JANE), { authRow: { role: 'admin', clubName: 'Tatton' } });
    expect(upgrade(user)).toBe(user);
  });

  it('gives nothing for nothing', () => {
    expect(upgrade(undefined)).toBeNull();
    expect(upgrade(null)).toBeNull();
  });
});

describe('the readers', () => {
  // Never undefined: callers put these straight into a mail header or a template.
  it.each([undefined, null, {}])('return strings, never undefined: %p', user => {
    expect(userEmail(user)).toBe('');
    expect(userDisplayName(user)).toBe('');
    expect(userLabel(user)).toBe('');
  });

  it('trim, and combine name and address', () => {
    expect(userEmail({ email: '  a@x.com ' })).toBe('a@x.com');
    expect(userLabel({ email: 'a@x.com', name: 'Jane' })).toBe('Jane (a@x.com)');
    expect(userLabel({ email: 'a@x.com' })).toBe('a@x.com');
    expect(userLabel({ name: 'Jane' })).toBe('Jane');
  });

  it('isMesserAdmin: a superadmin, or the flag', () => {
    expect(isMesserAdmin({ role: 'superadmin', messerAdmin: false })).toBe(true);
    expect(isMesserAdmin({ role: 'admin', messerAdmin: true })).toBe(true);
    expect(isMesserAdmin({ role: 'admin', messerAdmin: false })).toBe(false);
    expect(isMesserAdmin(undefined)).toBe(false);
  });
});

// The guard. Same lesson as __tests__/unit/mail-sends-use-mailer.test.js: count CODE, not
// mentions — comments explain the old shape.
describe('no app code reads the old Profile shape', () => {
  const ROOT = path.join(__dirname, '..', '..');
  const JS_ROOTS = ['controllers', 'models', 'utils', 'routes', 'middleware'];
  // The builder is the one place that reads the Profile (app.js hands it over as
  // `profile`, which the patterns below do not match).
  const ALLOWED = new Set(['utils/sessionUser.js']);

  function stripComments(src) {
    return src
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
      .replace(/<%#[\s\S]*?%>/g, ' ');
  }

  it('self-test: the stripper removes comments but keeps code', () => {
    const sample = [
      "// req.user._json['https://my-app.example.com/role']",
      '/* user._json */',
      '<%# user._json %>',
      "const real = req.user._json['https://my-app.example.com/role'];",
    ].join('\n');
    const stripped = stripComments(sample);
    expect((stripped.match(/my-app\.example\.com/g) || []).length).toBe(1);
    expect((stripped.match(/user\s*(\.|\[['"])_json/g) || []).length).toBe(1);
  });

  const files = [path.join(ROOT, 'app.js')];
  function walk(dir, ext) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, ext);
      else if (entry.name.endsWith(ext)) files.push(full);
    }
  }
  for (const root of JS_ROOTS) walk(path.join(ROOT, root), '.js');
  walk(path.join(ROOT, 'views'), '.ejs');

  it('found files to scan', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it.each(files.map(f => [path.relative(ROOT, f), f]).filter(([rel]) => !ALLOWED.has(rel)))(
    '%s', (rel, full) => {
      const code = stripComments(fs.readFileSync(full, 'utf8'));
      // Read req.user.role / .club / .messerAdmin / .secretary / .email / .name instead.
      expect(code.match(/my-app\.example\.com/g) || []).toEqual([]);
      // In JS only `req.user` / `locals.user`: the login cull calls Auth0 accounts `user`,
      // and those do have `user_id`. A view's `user` is always the session user.
      const owner = full.endsWith('.ejs') ? '\\buser' : '\\.user';
      const old = new RegExp(owner + '\\s*(\\.|\\[[\'"])(_json|emails|displayName|nickname|user_id)\\b', 'g');
      expect(code.match(old) || []).toEqual([]);
    });
});
