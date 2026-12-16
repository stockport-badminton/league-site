// HARD-54: a printed label the OCR did not read is put at its printed position.
//
// The extractor finds its labels (DATE, HOME, AWAY, COUPLES, POINTS, WON BY, TOTALS…) by
// text, and a label not read used to mean its region was not built. No WON BY meant no
// points column and no scores at all: seven filed cards read 0 of 36 that way, each with
// a player's name written over WON BY, while their players and teams read fine. Since
// HARD-53 the frame is fixed by up to 58 printed words, so the label's position is known.
//
// A synthetic card in the corrected frame, words only: no real card's text.

const { extractScorecardData } = require('../../controllers/scorecardExtraction');

const W = 1500, H = 1665;   // the corrected frame (HARD-52): 1500 wide, a typical card's height

function word(text, u, v, w = 0.05) {
  const x = u * W, y = v * H, pw = w * W, ph = 0.012 * H;
  return {
    text,
    bounds: [{ x: x - pw / 2, y: y - ph / 2 }, { x: x + pw / 2, y: y - ph / 2 },
             { x: x + pw / 2, y: y + ph / 2 }, { x: x - pw / 2, y: y + ph / 2 }],
    centerX: x, centerY: y, width: pw, height: ph,
  };
}

const SCORES = Array.from({ length: 18 }, (_, i) => ({
  v: 0.30 + i * (0.86 - 0.30) / 17, home: String(21 - (i % 5)), away: String(5 + i),
}));

function card({ drop = [], header = null } = {}) {
  const labels = [
    ['DATE', 0.04, 0.15], ['1/12/26', 0.20, 0.15], ['DIVISION', 0.60, 0.15], ['2', 0.75, 0.15],
    ...(header || [['HOME', 0.05, 0.21], ['Alpha', 0.25, 0.21], ['A', 0.32, 0.21],
                   ['AWAY', 0.58, 0.21], ['Beta', 0.75, 0.21], ['B', 0.82, 0.21]]),
    ['HOME', 0.13, 0.27], ['TEAM', 0.20, 0.27],
    ['COUPLES', 0.44, 0.27], ['POINTS', 0.65, 0.27], ['WON', 0.86, 0.27], ['BY', 0.92, 0.27],
    ['AWAY', 0.13, 0.60], ['TEAM', 0.20, 0.60],
    ['TOTALS', 0.40, 0.90],
  ].filter(([t, u, v]) => !drop.some(([dt, dv]) => dt === t && Math.abs(dv - v) < 0.005));
  return {
    imageWidth: W, imageHeight: H,
    textBlocks: [
      ...labels.map(([t, u, v]) => word(t, u, v)),
      ...SCORES.flatMap(s => [word(s.home, 0.60, s.v, 0.015), word(s.away, 0.70, s.v, 0.015)]),
    ],
  };
}

const EXPECTED = SCORES.map(s => ({ homePoints: s.home, awayPoints: s.away }));

describe('a printed label that was not read (HARD-54)', () => {
  it('reads the card in full when every label is there', async () => {
    const out = await extractScorecardData(card());
    expect(out.pointsPairs).toEqual(EXPECTED);
    expect(out.metadata).toMatchObject({ homeTeam: 'Alpha A', awayTeam: 'Beta B' });
  });

  it('still reads the scores with WON BY written over', async () => {
    const out = await extractScorecardData(card({ drop: [['WON', 0.27], ['BY', 0.27]] }));
    expect(out.pointsPairs).toEqual(EXPECTED);
  });

  it('still reads the scores with no TOTALS, and the teams with no DATE', async () => {
    const out = await extractScorecardData(card({ drop: [['TOTALS', 0.90], ['DATE', 0.15]] }));
    expect(out.pointsPairs).toEqual(EXPECTED);
    expect(out.metadata).toMatchObject({ homeTeam: 'Alpha A', awayTeam: 'Beta B' });
  });

  // Vision often reads "V AWAY" as one word and takes the team letter with it. The split
  // on VAWAY must still win over the placed AWAY label, or the "E" is lost.
  it('still splits a header read as "COLLEGE GREEN EVAWAY"', async () => {
    const header = [['HOME', 0.05, 0.21], ['COLLEGE', 0.20, 0.21], ['GREEN', 0.32, 0.21],
                    ['EVAWAY', 0.55, 0.21], ['Beta', 0.75, 0.21], ['B', 0.82, 0.21]];
    const out = await extractScorecardData(card({ header }));
    expect(out.metadata).toMatchObject({ homeTeam: 'COLLEGE GREEN E', awayTeam: 'Beta B' });
  });
});
