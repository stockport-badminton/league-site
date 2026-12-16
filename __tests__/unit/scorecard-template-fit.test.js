// HARD-53: the scorecard is located from every printed word Vision reads, not seven.
//
// The reader used to build the card's corners from seven named words (DATE, Signature,
// Stockport, League, WON BY, "(Rule 18)", Please) and refuse the photo if any ONE was
// missing. Each is read on 96–99% of cards, all seven on 86%, so a single misread lost
// the card: "Rufe 18" on 25 Nov 2026, "Rule 13" on 13 Dec, `Eignature`, a player's name
// written over WON BY, a title strip folded off. Now a homography is fitted to the
// card's printed words against a template of 58 of them, and a misread is an outlier.
//
// Synthetic cards only, built from the template's own positions: no Vision call, no
// photograph, and no real card's words, which carry players' names.

const {
  locateCard, fitTemplate, recogniseCard, normWord, TEMPLATE, FIT, CORRECTED_WIDTH,
} = require('../../controllers/cornerDetection');

// A photo of a card: template position (u, v), fractions of the card -> photo pixels.
// `H` is a 3x3 projective map, row-major; the default is a straight, 1200 px wide card.
const ASPECT = 1.11;   // the corrected card's height over its width, median of 447 cards
const straight = (w = 1200, ox = 150, oy = 100) => [w, 0, ox, 0, w * ASPECT, oy, 0, 0, 1];
const project = (H, u, v) => {
  const d = H[6] * u + H[7] * v + H[8];
  return { x: (H[0] * u + H[1] * v + H[2]) / d, y: (H[3] * u + H[4] * v + H[5]) / d };
};

function word(text, H, u, v, w = 0.04, h = 0.012) {
  const c = [[u - w / 2, v - h / 2], [u + w / 2, v - h / 2], [u + w / 2, v + h / 2], [u - w / 2, v + h / 2]]
    .map(([a, b]) => project(H, a, b));
  const xs = c.map(p => p.x), ys = c.map(p => p.y);
  return {
    text, bounds: c, confidence: 0.9,
    centerX: (Math.min(...xs) + Math.max(...xs)) / 2, centerY: (Math.min(...ys) + Math.max(...ys)) / 2,
    width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys),
  };
}

// Every printed word, as Vision reads it on a good photo. The template holds normalised
// words (`WWWSTOCKPORTBADMINTONCOUK`); a card prints them in mixed case with punctuation,
// so print them that way and let the reader normalise.
const PRINTED = { SIGNATURE: 'Signature', STOCKPORT: 'Stockport', LEAGUE: 'League', PLEASE: 'Please', RULE: '(Rule' };
function card(H = straight(), { drop = [], swap = {}, extra = [] } = {}) {
  const blocks = [];
  TEMPLATE.forEach((p, i) => {
    if (drop.includes(p.w)) return;
    const text = swap[p.w] !== undefined ? swap[p.w] : (PRINTED[p.w] || p.w);
    if (text === null) return;
    blocks.push(word(text, H, p.u, p.v));
  });
  return blocks.concat(extra.map(([t, u, v]) => word(t, H, u, v)));
}

// Where the template words landed in the corrected frame, against where they belong.
function worstMisplacement(result) {
  let worst = 0;
  for (const b of result.textBlocks) {
    const w = normWord(b.text);
    const homes = TEMPLATE.filter(p => p.w === w);
    if (!homes.length) continue;
    const u = b.centerX / result.imageWidth, v = b.centerY / result.imageHeight;
    worst = Math.max(worst, Math.min(...homes.map(p => Math.hypot(p.u - u, p.v - v))));
  }
  return worst;
}

const refusal = blocks => {
  try { locateCard(blocks); } catch (err) { return err; }
  throw new Error('expected the card to be refused');
};

describe('a card where everything is where it should be', () => {
  it('fits every template word and puts each back where it belongs', () => {
    const fit = fitTemplate(card());
    expect(fit.ok).toBe(true);
    expect(fit.inliers).toBe(TEMPLATE.length);
    const out = locateCard(card());
    expect(out.imageWidth).toBe(CORRECTED_WIDTH);
    expect(worstMisplacement(out)).toBeLessThan(0.003);
  });

  it('undoes a photo taken at an angle', () => {
    // A keystoned, rotated, off-centre card: the top edge narrower than the bottom.
    const H = [1100, -120, 300, 90, 1150, 200, 0.00, -0.25, 1];
    const out = locateCard(card(H));
    expect(worstMisplacement(out)).toBeLessThan(0.003);
  });

  it('gives the same answer for the same photo, every time', () => {
    const blocks = card(straight(), { drop: ['DATE', 'STOCKPORT'], extra: [['HOME', 0.5, 0.5], ['LADIES', 0.2, 0.9]] });
    expect(fitTemplate(blocks)).toEqual(fitTemplate(blocks));
  });
});

// Each of these was a refused card under the seven-anchor reader.
describe('a misread that used to lose the card', () => {
  it.each([
    ['"Signature" read as "Eignature"', { swap: { SIGNATURE: 'Eignature' } }],
    ['the title strip folded off (no Stockport, no League)', { drop: ['STOCKPORT', 'DISTRICT', 'BADMINTON', 'LEAGUE'] }],
    ['"(Rule 18)" read as "Rufe" (25 Nov 2026)', { swap: { RULE: 'Rufe' } }],
    ['"(Rule 18)" read as "Rule 13" (13 Dec 2026)', { swap: { RULE: 'Rule 13' } }],
    ['DATE read as "ATE"', { swap: { DATE: 'ATE' } }],
    ['a player\'s name written over WON BY', { swap: { WON: 'Wood', BY: 'BEN' } }],
  ])('%s: still read', (_, change) => {
    const out = locateCard(card(straight(), change));
    expect(worstMisplacement(out)).toBeLessThan(0.003);
  });

  it('is not moved by printed words in the wrong place', () => {
    // Labels repeated in handwriting, or read twice: outliers, not anchors.
    const extra = [['HOME', 0.9, 0.5], ['LADIES', 0.7, 0.1], ['TOTALS', 0.1, 0.5], ['DATE', 0.8, 0.8]];
    const out = locateCard(card(straight(), { extra }));
    const fit = fitTemplate(card(straight(), { extra }));
    expect(fit.inliers).toBe(TEMPLATE.length);
    expect(worstMisplacement({ ...out, textBlocks: out.textBlocks.slice(0, TEMPLATE.length) })).toBeLessThan(0.003);
  });
});

describe('a card the reader cannot line up', () => {
  it(`is refused below ${FIT.minInliers} template words, and the log says how close it came`, () => {
    // A partial shot: the header and nothing below it.
    const keep = TEMPLATE.filter(p => p.v < 0.22).map(p => p.w);
    const err = refusal(card(straight(), { drop: TEMPLATE.map(p => p.w).filter(w => !keep.includes(w)) }));
    expect(err.status).toBe(422);
    expect(err.card).toBeNull();
    expect(err.message).toMatch(/could not line up this scorecard/);
    expect(err.inliers).toBeLessThan(FIT.minInliers);
    expect(err.detail).toMatch(new RegExp(`^Template fit: \\d+/${TEMPLATE.length} inliers \\(need ${FIT.minInliers}\\); words: `));
    expect(err.detail).toMatch(/STOCKPORT/);
  });

  it('is refused when there is no text to speak of', () => {
    const err = refusal([word('hello', straight(), 0.5, 0.5)]);
    expect(err.status).toBe(422);
    expect(err.detail).toBe(`Template fit: 0/${TEMPLATE.length} inliers (need ${FIT.minInliers}); words: none`);
  });
});

// Measured Sep–Oct 2026: Tatton and Manor sent the old Monkhouse Intersport print, and
// an Aerospace captain uploaded a Tameside card. Checked against those real images with
// Vision: both Monkhouse photos, the 8 Sep Tatton scan and the Tameside card are each
// recognised, and a current card that reads fine is untouched.
describe('recognising a card the reader cannot do', () => {
  it('knows the old Monkhouse Intersport print', () => {
    expect(recogniseCard([word('MONKHOUSE', straight(), 0.3, 0.1), word('DATE', straight(), 0.1, 0.3)])).toBe('monkhouse');
    // Vision sometimes runs the URL together as one word.
    expect(recogniseCard([word('www.monkhouseintersport.com', straight(), 0.5, 0.15)])).toBe('monkhouse');
  });

  it('knows a Tameside card', () => {
    expect(recogniseCard([word('Tameside', straight(), 0.3, 0.05), word('League', straight(), 0.7, 0.05)])).toBe('tameside');
  });

  // Racketeers A v B, 1 Oct: the old Excel sheet, printed. Words as printed on that photo.
  it('knows the old spreadsheet scoresheet', () => {
    const H = straight();
    expect(recogniseCard([
      word('Welcome', H, 0.7, 0.10), word('to', H, 0.75, 0.10), word('your', H, 0.8, 0.10),
      word('new', H, 0.85, 0.10), word('scoresheet,', H, 0.9, 0.10),
      word('XD', H, 0.3, 0.16), word('pos.', H, 0.33, 0.16), word('rubbers', H, 0.55, 0.36),
    ])).toBe('spreadsheet');
  });

  // One of those words on its own could be a captain's scribble; the sheet prints all five.
  it('does not call a card the spreadsheet on one word', () => {
    expect(recogniseCard(card(straight(), { drop: ['STOCKPORT'], extra: [['rubbers', 0.5, 0.95]] }))).toBeNull();
  });

  it('says nothing about an ordinary card', () => {
    expect(recogniseCard(card())).toBeNull();
  });

  // The Monkhouse print shares the grid: it fits 19–38 template words, so it would be
  // read if recogniseCard ran only after a failed fit. It runs first.
  it('refuses a Monkhouse card that fits the template, with the Monkhouse message', () => {
    const blocks = card(straight(), { drop: ['STOCKPORT', 'DISTRICT', 'BADMINTON', 'LEAGUE', 'RULE'],
      extra: [['www.monkhouseintersport.com', 0.5, 0.05]] });
    expect(fitTemplate(blocks).ok).toBe(true);
    const err = refusal(blocks);
    expect(err.status).toBe(422);
    expect(err.card).toBe('monkhouse');
    expect(err.message).toMatch(/Monkhouse Intersport/);
    expect(err.detail).toBe('Recognised card=monkhouse');
  });

  // ...which is new exposure for a genuine card. A card that reads STOCKPORT is ours.
  it.each([
    ['a player called Monkhouse', [['Jo', 0.15, 0.33], ['Monkhouse', 0.22, 0.33]]],
    ['a team from Tameside named on the card', [['Tameside', 0.30, 0.21]]],
  ])('reads a Stockport card with %s', (_, extra) => {
    const blocks = card(straight(), { extra });
    expect(recogniseCard(blocks)).toBeNull();
    expect(() => locateCard(blocks)).not.toThrow();
  });
});
