const requireClubAccess = require('../../middleware/requireClubAccess');
const { assertClubAccess, requireSuperAdmin, isSuperAdmin, ownClub } = requireClubAccess;

// The hole this closes: every roster write used to sit behind `secured` alone,
// which only proves someone is logged in. A captain at one club could rewrite any
// other club's players — or any table at all, via /player/batch-update.
function userWith(fields) {
  return { name: 'Test User', role: null, club: null, ...(fields || {}) };
}

describe('requireClubAccess', () => {
  let req, res, next;

  beforeEach(() => {
    req = { params: {}, user: undefined };
    res = {};
    next = jest.fn();
  });

  describe('assertClubAccess', () => {
    it('lets a club admin through for their own club', () => {
      req.user = userWith({ club: 'Shell' });
      expect(() => assertClubAccess(req, 'Shell')).not.toThrow();
    });

    it('blocks a club admin from another club', () => {
      req.user = userWith({ club: 'Shell' });
      expect(() => assertClubAccess(req, 'College Green')).toThrow(/access to College Green/);
    });

    it('attaches a 403 status so the error handler does not render a 500', () => {
      req.user = userWith({ club: 'Shell' });
      let caught;
      try { assertClubAccess(req, 'College Green'); } catch (err) { caught = err; }
      expect(caught.status).toBe(403);
    });

    // Until Dec 2026 a superadmin's club was the string 'All', and that string alone
    // opened every club. Only the role does now; a superadmin's club is null.
    it("no longer treats a club called 'All' as every club", () => {
      req.user = userWith({ role: 'admin', club: 'All' });
      expect(() => assertClubAccess(req, 'Anything')).toThrow();
    });

    it('lets a superadmin through even with no club claim', () => {
      req.user = userWith({ role: 'superadmin' });
      expect(() => assertClubAccess(req, 'College Green')).not.toThrow();
    });

    it('blocks a user with no role and no club', () => {
      req.user = userWith({});
      expect(() => assertClubAccess(req, 'Shell')).toThrow();
    });

    it('blocks an unauthenticated request', () => {
      expect(() => assertClubAccess(req, 'Shell')).toThrow();
    });

    // Guards against a club-less URL being read as "any club".
    it('blocks when the club is missing from the URL', () => {
      req.user = userWith({ club: 'Shell' });
      expect(() => assertClubAccess(req, undefined)).toThrow();
    });

    it('is case- and whitespace-sensitive rather than fuzzy', () => {
      req.user = userWith({ club: 'Shell' });
      expect(() => assertClubAccess(req, 'shell')).toThrow();
      expect(() => assertClubAccess(req, 'Shell ')).toThrow();
    });
  });

  describe('as route middleware', () => {
    it('calls next with no argument when allowed', () => {
      req.user = userWith({ club: 'Shell' });
      req.params.club = 'Shell';
      requireClubAccess(req, res, next);
      expect(next).toHaveBeenCalledWith();
    });

    it('calls next with a 403 error when denied', () => {
      req.user = userWith({ club: 'Shell' });
      req.params.club = 'College Green';
      requireClubAccess(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
      expect(next.mock.calls[0][0].status).toBe(403);
    });
  });

  describe('requireSuperAdmin', () => {
    it('allows a superadmin', () => {
      req.user = userWith({ role: 'superadmin' });
      requireSuperAdmin(req, res, next);
      expect(next).toHaveBeenCalledWith();
    });

    // A club admin managing their own roster is not enough for the site-wide
    // endpoints (creating players outside the roster flow, cross-club transfers).
    it('rejects a club admin', () => {
      req.user = userWith({ role: 'admin', club: 'Shell' });
      requireSuperAdmin(req, res, next);
      expect(next.mock.calls[0][0].status).toBe(403);
    });

    it('rejects an anonymous request', () => {
      requireSuperAdmin(req, res, next);
      expect(next.mock.calls[0][0].status).toBe(403);
    });
  });

  // Takes the request, not the user.
  describe('isSuperAdmin', () => {
    it('is true only for the superadmin role', () => {
      expect(isSuperAdmin({ user: userWith({ role: 'superadmin' }) })).toBe(true);
      expect(isSuperAdmin({ user: userWith({ role: 'admin' }) })).toBe(false);
      expect(isSuperAdmin({ user: userWith({}) })).toBe(false);
      expect(isSuperAdmin({})).toBe(false);
    });
  });

  describe('ownClub', () => {
    it("is an admin's club, and null for everyone else", () => {
      expect(ownClub({ user: userWith({ role: 'admin', club: 'Shell' }) })).toBe('Shell');
      expect(ownClub({ user: userWith({ role: 'superadmin' }) })).toBeNull();
      expect(ownClub({})).toBeNull();
    });
  });
});
