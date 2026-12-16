// A club that also plays in the Tameside league: the link to its page there.
//
// Nine clubs (Dec 2026) enter teams in both leagues, and Tameside built a page per club on
// 16 Dec 2026 (tameside-site `b6e781b`). Two near-identical pages for one club means Google
// shows one and hides the other, so Tameside's is about the club in ITS league (teams,
// fixtures, results) and each site links to the other's page, so a visitor finds both
// whichever one Google picks. Tameside's copy of this list is its utils/siblingLeague.js.
//
// A list, not a lookup: fetching Tameside's sitemap at render time would make this page
// depend on their site being up. Slugs are the same on both sites (Tameside's clubSlug is a
// port of utils/canonical.js's), so an entry is just the slug. A club joining or leaving
// the other league means editing this list.

const SITE = 'https://tameside-badminton.co.uk';
const NAME = 'Tameside Badminton League';

const SLUGS = new Set([
  'aerospace', 'alderley-park', 'college-green', 'disley', 'ghap',
  'manor', 'mellor', 'shell', 'syddal-park',
]);

// { name, url } for the club's page in the other league, or null.
function siblingClubPage(slug) {
  return SLUGS.has(slug) ? { name: NAME, url: SITE + '/clubs/' + slug } : null;
}

module.exports = { siblingClubPage, SIBLING_SLUGS: SLUGS, SIBLING_SITE: SITE };
