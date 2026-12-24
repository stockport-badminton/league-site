// @ts-check
// The signed-in user: what `req.user` is, how it is built at login, and the readers.
//
// Until Dec 2026 (REARCH-09 part A) `req.user` was the raw passport-auth0 `Profile`, cached
// whole in the session, with our own roles written into Auth0's claim namespace on it
// (`_json['https://my-app.example.com/role']` and friends) and read back out by that key in
// nineteen places. The shape bred gotcha 1a: a `Profile` has no `email` property (an address
// arrives as `emails: [{ value }]`), so `req.user.email` was `undefined` on every request,
// every caller had a `||` fallback beside it, and two features quietly never worked — a
// transfer email's replyTo and the blocklist's "added by" (found 17 Sep 2026).
//
// Now the login strategy in app.js builds a SessionUser and the session stores that, so
// `req.user.email` is the address and `req.user.role` is the role. `__tests__/unit/
// session-user.test.js` fails on `_json[` or the claim URL anywhere in app code.
//
// Roles are read ONCE, at login, and kept for the session (~24h). A role change in the
// player table takes effect at the next login. Neil's decision, 24 Dec 2026: roles change
// rarely enough that a per-request read is not worth its pooler slot.

/**
 * @typedef {object} SessionUser
 * @property {string} id            Auth0 user id, e.g. 'auth0|abc' (the Management API key)
 * @property {string} email         login address, '' if Auth0 gave none
 * @property {string} name          display name, '' if none
 * @property {boolean} emailVerified false only when Auth0 says the address is unverified
 * @property {'superadmin' | 'admin' | null} role  player.role; null for a plain member
 * @property {string | null} club   the club an admin acts for (a name); null for a
 *                                  superadmin, who has no one club, and for members
 * @property {boolean} messerAdmin  may run the Messer draw (player.messerAdmin)
 * @property {boolean} secretary    a club or match secretary somewhere (offers the nav link
 *                                  only; /club-officers checks again on every request)
 * @property {number | null} playerId the player row the login matched, if any
 */

const ROLES = ['superadmin', 'admin'];

/** @param {unknown} role @returns {'superadmin' | 'admin' | null} */
function asRole(role) {
  return ROLES.includes(/** @type {string} */ (role)) ? /** @type {'superadmin' | 'admin'} */ (role) : null;
}

/** @param {any} profile a passport-auth0 Profile @returns {string} */
function profileEmail(profile) {
  const fromProfile = Array.isArray(profile.emails) && profile.emails[0] && profile.emails[0].value;
  // `_json` is the raw Auth0 userinfo and carries `email` when that scope is granted.
  // Second, not first: `emails` is what the strategy authenticates on.
  const fromClaims = profile._json && profile._json.email;
  return String(fromProfile || fromClaims || '').trim();
}

/**
 * Build the session user at login.
 * @param {any} profile  the passport-auth0 Profile
 * @param {{ authRow?: { id?: number, role?: string | null, messerAdmin?: number | boolean | null, clubName?: string | null } | null,
 *           secretary?: boolean }} found  Player.getAuthRoleByEmail's row, and whether they hold a secretary office
 * @returns {SessionUser}
 */
function fromLogin(profile, found) {
  const authRow = found.authRow || null;
  const role = asRole(authRow && authRow.role);
  return {
    id: String(profile.id || profile.user_id || ''),
    email: profileEmail(profile),
    name: String(profile.displayName || '').trim(),
    emailVerified: !(profile._json && profile._json.email_verified === false),
    role,
    club: role === 'admin' && authRow && authRow.clubName ? authRow.clubName : null,
    messerAdmin: !!(authRow && authRow.messerAdmin),
    secretary: !!found.secretary,
    playerId: authRow && authRow.id != null ? Number(authRow.id) : null,
  };
}

const CLAIM = 'https://my-app.example.com/';

/**
 * The session as stored, in either shape, as a SessionUser. Sessions written before
 * 24 Dec 2026 hold the enriched Profile, and the store is Postgres, so they survive the
 * deploy; this upgrades them so nobody is logged out. Sessions last ~24h, so the old-shape
 * branch can go once a few days have passed (remove it, and the test that pins it, after
 * 1 Jan 2027).
 * @param {any} stored
 * @returns {SessionUser | null}
 */
function upgrade(stored) {
  if (!stored || typeof stored !== 'object') return null;
  if (!stored._json) return /** @type {SessionUser} */ (stored);
  const claims = stored._json;
  const role = asRole(claims[CLAIM + 'role']);
  const club = claims[CLAIM + 'club'];
  return {
    id: String(stored.id || stored.user_id || ''),
    email: profileEmail(stored),
    name: String(stored.displayName || '').trim(),
    emailVerified: claims.email_verified !== false,
    role,
    club: role === 'admin' && club && club !== 'All' ? String(club) : null,
    messerAdmin: !!claims[CLAIM + 'messeradmin'],
    secretary: !!claims[CLAIM + 'secretary'],
    playerId: null,
  };
}

/** @param {SessionUser | null | undefined} user */
function userEmail(user) {
  return String((user && user.email) || '').trim();
}

/** @param {SessionUser | null | undefined} user */
function userDisplayName(user) {
  return String((user && user.name) || '').trim();
}

// Name and address together, for the places that want to say who did something:
// "Jane Captain (jane@example.com)", or just the address, or ''.
/** @param {SessionUser | null | undefined} user */
function userLabel(user) {
  const email = userEmail(user);
  const name = userDisplayName(user);
  if (!email) return name;
  return name ? `${name} (${email})` : email;
}

// A superadmin, or someone carrying the messer admin flag — who may run the Messer
// draw. The flag is its own field rather than a role, so a messer admin is usually a
// captain as well.
/** @param {SessionUser | null | undefined} user */
function isMesserAdmin(user) {
  return !!user && (user.role === 'superadmin' || !!user.messerAdmin);
}

module.exports = { fromLogin, upgrade, profileEmail, userEmail, userDisplayName, userLabel, isMesserAdmin };
