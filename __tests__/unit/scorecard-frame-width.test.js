// HARD-52: the corrected scorecard frame is a fixed width, whatever the photo.
//
// The extractor's tolerances are pixel counts: score rows merge within 25 px. The frame
// used to be however many pixels the card occupied in the photo, so on a 480 px WhatsApp
// image the 18 score rows fell ~18 px apart and merged in pairs. Drafts 2441, 2437 and
// 2419 read 5–7 of 36 scores for that reason alone.
//
// Synthetic words only, placed at the printed positions the anchor review measured
// (docs/scorecard-anchor-review-2026-12.md), never a real card's blocks: those carry
// player names and handwriting.

const { rectify, CORRECTED_WIDTH } = require('../../controllers/cornerDetection');
const { extractScorecardData } = require('../../controllers/scorecardExtraction');

// The corrected card's height over its width: median 1.11 over 447 filed cards.
const ASPECT = 1.11;

// u, v are fractions of the card; text height is a fraction of the card's height.
const LABELS = [
  ['DATE', 0.04, 0.15], ['1/12/26', 0.20, 0.15], ['DIVISION', 0.60, 0.15], ['2', 0.75, 0.15],
  ['HOME', 0.05, 0.21], ['Alpha', 0.25, 0.21], ['A', 0.32, 0.21],
  ['AWAY', 0.58, 0.21], ['Beta', 0.75, 0.21], ['B', 0.82, 0.21],
  ['HOME', 0.13, 0.27], ['TEAM', 0.20, 0.27],
  ['COUPLES', 0.44, 0.27], ['POINTS', 0.65, 0.27], ['WON', 0.86, 0.27], ['BY', 0.92, 0.27],
  ['AWAY', 0.13, 0.60], ['TEAM', 0.20, 0.60],
  ['TOTALS', 0.40, 0.90],
];

// 18 game rows between POINTS and TOTALS, home score left of the POINTS label, away right.
const SCORES = Array.from({ length: 18 }, (_, i) => ({
  v: 0.30 + i * (0.86 - 0.30) / 17,
  home: String(21 - (i % 5)),
  away: String(5 + i),
}));

// The card, axis-aligned in a photo: its top-left at (ox, oy), `cw` pixels wide.
function card(cw, ox, oy) {
  const ch = cw * ASPECT;
  const word = (text, u, v, w = 0.05) => {
    const x = ox + u * cw, y = oy + v * ch, pw = w * cw, ph = 0.012 * ch;
    return {
      text,
      bounds: [
        { x: x - pw / 2, y: y - ph / 2 }, { x: x + pw / 2, y: y - ph / 2 },
        { x: x + pw / 2, y: y + ph / 2 }, { x: x - pw / 2, y: y + ph / 2 },
      ],
      centerX: x, centerY: y, width: pw, height: ph,
    };
  };
  const blocks = [
    ...LABELS.map(([t, u, v]) => word(t, u, v)),
    ...SCORES.flatMap(s => [word(s.home, 0.60, s.v, 0.015), word(s.away, 0.70, s.v, 0.015)]),
  ];
  const corners = [
    { x: ox, y: oy }, { x: ox + cw, y: oy }, { x: ox + cw, y: oy + ch }, { x: ox, y: oy + ch },
  ];
  return { blocks, corners };
}

const read = ({ blocks, corners }) => extractScorecardData(rectify(blocks, corners));

describe('the corrected scorecard frame (HARD-52)', () => {
  it('is the same size for the same card photographed small and large', () => {
    const small = card(480, 20, 40);
    const large = card(2000, 300, 200);
    const a = rectify(small.blocks, small.corners);
    const b = rectify(large.blocks, large.corners);
    expect(a.imageWidth).toBe(CORRECTED_WIDTH);
    expect([a.imageWidth, a.imageHeight]).toEqual([b.imageWidth, b.imageHeight]);
  });

  it('reads all 18 score rows from a 480 px photo, where they sit ~18 px apart', async () => {
    const { pointsPairs } = await read(card(480, 20, 40));
    expect(pointsPairs).toHaveLength(18);
    expect(pointsPairs).toEqual(SCORES.map(s => ({ homePoints: s.home, awayPoints: s.away })));
  });

  it('reads the small photo exactly as it reads the large one', async () => {
    const small = await read(card(480, 20, 40));
    const large = await read(card(2000, 300, 200));
    expect(small).toEqual(large);
    expect(large.metadata).toMatchObject({ homeTeam: 'Alpha A', awayTeam: 'Beta B' });
  });
});
