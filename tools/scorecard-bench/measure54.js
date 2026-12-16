// HARD-54 before/after: the extractor finding its labels by text only (frozen in
// ex_before.js) against today's, which puts an unread label at its printed position.
// Both run on the cards today's reader accepts. The label boxes are learned two-fold
// (even draft ids -> odd, and the reverse), so no card is graded with boxes it taught.
// Prints the boxes learned from every card, for LABEL_BOXES in scorecardExtraction.js.
// node measure54.js --prod
const E = require('./eval.js');
const before = require('./ex_before.js');
const now = require('../../controllers/scorecardExtraction');

const learn = set => {
  const acc = {};
  for (const x of set) {
    const { imageWidth: W, imageHeight: H, textBlocks } = x.a.out;
    const found = new before.ScorecardTemplate(W, H).findAnchors(textBlocks);
    for (const [k, b] of Object.entries(found)) {
      (acc[k] = acc[k] || []).push({ u0: b.bounds[0].x / W, v0: b.bounds[0].y / H, u1: b.bounds[2].x / W, v1: b.bounds[2].y / H });
    }
  }
  const med = v => { const s = [...v].sort((p, q) => p - q); return Math.round(s[s.length >> 1] * 1e4) / 1e4; };
  const out = {};
  for (const [k, l] of Object.entries(acc)) out[k] = { u0: med(l.map(q => q.u0)), v0: med(l.map(q => q.v0)), u1: med(l.map(q => q.u1)), v1: med(l.map(q => q.v1)) };
  return out;
};

(async () => {
  const cards = E.recs.filter(x => x.r.textBlocks && !E.real.recogniseCard(x.r.textBlocks));
  for (const x of cards) x.a = E.after(x.r);
  const acc = cards.filter(x => x.a.ok);
  const fold = x => (typeof x.t.id === 'number' ? x.t.id : 1) % 2;
  const boxes = [0, 1].map(f => learn(acc.filter(x => fold(x) !== f)));
  const shipped = { ...now.LABEL_BOXES };

  const tally = async (set, extract) => {
    const t = { cards: 0, scores: 0, wrong: 0, blank: 0, players: 0, teams: 0 };
    for (const x of set) {
      if (x.t.failed) continue;
      const g = await E.grade(x.t, x.a.out, extract); t.cards++;
      t.scores += g.scores; t.players += g.players; t.teams += g.teams;
      const pp = (await extract(x.a.out)).pointsPairs.slice(0, 18);
      x.t.games.forEach(([h, a], i) => {
        for (const [v, w] of [[pp[i]?.homePoints, h], [pp[i]?.awayPoints, a]]) { if (v == null) t.blank++; else if (+v !== w) t.wrong++; }
      });
    }
    return t;
  };
  // today's extractor with each card's out-of-fold boxes
  const afterFold = async out => {
    const x = acc.find(y => y.a.out === out);
    Object.assign(now.LABEL_BOXES, boxes[fold(x)]);
    return now.extractScorecardData(out);
  };
  const missingAny = acc.filter(x => {
    const { imageWidth: W, imageHeight: H, textBlocks } = x.a.out;
    const t = new before.ScorecardTemplate(W, H); const f = t.findAnchors(textBlocks);
    return Object.keys(t.anchors).some(k => !f[k]);
  });

  const row = (n, t) => console.log(`${n.padEnd(42)} cards ${String(t.cards).padStart(3)}  scores right ${t.scores}  wrong ${t.wrong}  blank ${t.blank}  players ${t.players}  teams ${t.teams}`);
  row('all accepted: before (labels by text only)', await tally(acc, before.extractScorecardData));
  row('all accepted: after (unread labels placed)', await tally(acc, afterFold));
  row('  cards missing a label: before', await tally(missingAny, before.extractScorecardData));
  row('  cards missing a label: after', await tally(missingAny, afterFold));
  for (const id of [2204, 2205, 2266, 1882, 1883, 1889, 1924]) {
    const x = acc.find(y => y.t.id === id); if (!x) { console.log(`  ${id}: not accepted`); continue; }
    const b = await E.grade(x.t, x.a.out, before.extractScorecardData), a = await E.grade(x.t, x.a.out, afterFold);
    console.log(`  ${id}: scores ${b.scores} -> ${a.scores}/36, players ${b.players} -> ${a.players}, teams ${b.teams} -> ${a.teams}`);
  }
  Object.assign(now.LABEL_BOXES, shipped);
  console.log('\nboxes learned from every accepted card:\n' + JSON.stringify(learn(acc)).replace(/},/g, '},\n'));
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
