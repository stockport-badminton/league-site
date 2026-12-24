// Development mode middleware - injects mock user locally
// SAFE: Only works if NODE_ENV is NOT production
const config = require('../config');
module.exports = function devMode(req, res, next) {
  const isDevMode = config.DEV_MODE && config.NODE_ENV !== 'production';

  if (isDevMode) {
    // Inject mock user for dev mode (LOCAL TESTING ONLY)
    // The shape the login strategy builds (utils/sessionUser.js) for a superadmin who is
    // also a Messer admin. A superadmin's club is null, as the real one's is.
    req.user = req.user || {
      id: 'dev|local',
      email: 'dev@local.test',
      name: 'Dev User',
      emailVerified: true,
      role: 'superadmin',
      club: null,
      messerAdmin: true,
      secretary: false,
      playerId: null
    };
  }
  next();
};
