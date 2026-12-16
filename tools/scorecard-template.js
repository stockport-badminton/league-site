// Rebuild controllers/scorecardTemplate.json: the scorecard's printed words and where
// each sits on the card, as fractions of the corrected frame (HARD-53).
//
//   node tools/scorecard-template.js [--blocks <dir>] [--write]
//
// Reads the word positions the reader's own OCR step produced for filed cards (the bench
// harness's tools/scorecard-bench/generated/blocks/, written by its fetch.js), locates
// each card with the CURRENT template, and learns from the cards it accepts: a word goes
// in if it is read at one place on at least 60% of cards, at its median position.
// Without --write it reports what would change. No database, no Vision call.
//
// When you would run it, and the catch:
//
// - Nothing calls for a rebuild while the printed card is unchanged. The template was
//   learned from 447 cards in Dec 2026 and its words sit within 0.2–0.5% of the frame.
// - The blocks cache holds player names and is deleted once HARD-52–54 are done, so a
//   rebuild means re-running the harness's fetch.js first (about 1,200 Vision calls,
//   $1–2). See tools/scorecard-bench/README.md.
// - For a NEW print the loop is circular: it learns from cards the current template
//   accepts, and a new layout may be accepted by none. Then seed it by hand: write a
//   template of a dozen words you can see on the new card at their rough positions
//   (fractions of the card), run this to refine it on real cards, and check the result
//   holds printed words only — no names, digits or handwriting.

const fs = require('fs');
const path = require('path');
const { locateCard, normWord } = require('../controllers/cornerDetection');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'controllers', 'scorecardTemplate.json');
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const BLOCKS = path.resolve(arg('--blocks') || path.join(__dirname, 'scorecard-bench', 'generated', 'blocks'));

const MIN_PRESENCE = 0.6;   // share of cards a word must be read on, at one place
const CLUSTER = 0.03;       // readings of one word within this distance are one place

function learnTemplate(cards) {
  const byWord = new Map();
  for (const out of cards) {
    for (const b of out.textBlocks) {
      const w = normWord(b.text);
      if (w.length < 2 || /^\d+$/.test(w)) continue;
      const u = b.centerX / out.imageWidth, v = b.centerY / out.imageHeight;
      if (u < -0.2 || u > 1.2 || v < -0.2 || v > 1.2) continue;
      if (!byWord.has(w)) byWord.set(w, []);
      byWord.get(w).push({ u, v });
    }
  }
  const median = a => [...a].sort((x, y) => x - y)[a.length >> 1];
  const round = x => Math.round(x * 1e4) / 1e4;
  const template = [];
  for (const [w, ps] of byWord) {
    if (ps.length < cards.length * MIN_PRESENCE) continue;
    const clusters = [];
    for (const p of ps) {
      const c = clusters.find(k => Math.hypot(k.u - p.u, k.v - p.v) < CLUSTER);
      if (c) {
        c.m.push(p);
        c.u = c.m.reduce((s, q) => s + q.u, 0) / c.m.length;
        c.v = c.m.reduce((s, q) => s + q.v, 0) / c.m.length;
      } else clusters.push({ u: p.u, v: p.v, m: [p] });
    }
    for (const c of clusters) {
      if (c.m.length < cards.length * MIN_PRESENCE) continue;
      template.push({ w, u: round(median(c.m.map(q => q.u))), v: round(median(c.m.map(q => q.v))) });
    }
  }
  return template;
}

if (require.main === module) {
  if (!fs.existsSync(BLOCKS)) {
    process.stderr.write(`No cached blocks at ${BLOCKS}. Run tools/scorecard-bench/fetch.js --prod first.\n`);
    process.exit(1);
  }
  const accepted = [];
  let refused = 0;
  for (const f of fs.readdirSync(BLOCKS).filter(n => n.endsWith('.json'))) {
    const { textBlocks } = JSON.parse(fs.readFileSync(path.join(BLOCKS, f), 'utf8'));
    if (!Array.isArray(textBlocks)) continue;
    try { accepted.push(locateCard(textBlocks)); } catch (err) { if (err.status !== 422) throw err; refused++; }
  }
  const next = learnTemplate(accepted);
  const now = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  const key = p => `${p.w}@${p.u.toFixed(2)},${p.v.toFixed(2)}`;
  const gone = now.filter(p => !next.some(q => q.w === p.w && Math.hypot(q.u - p.u, q.v - p.v) < CLUSTER));
  const added = next.filter(p => !now.some(q => q.w === p.w && Math.hypot(q.u - p.u, q.v - p.v) < CLUSTER));
  const moved = Math.max(0, ...next.map(p => Math.min(Infinity, ...now.filter(q => q.w === p.w).map(q => Math.hypot(q.u - p.u, q.v - p.v)))).filter(Number.isFinite));
  process.stdout.write(`cards accepted ${accepted.length}, refused ${refused}\n`);
  process.stdout.write(`template words: now ${now.length}, learned ${next.length}; largest move of a kept word ${moved.toFixed(4)}\n`);
  if (gone.length) process.stdout.write(`would drop: ${gone.map(key).join(' ')}\n`);
  if (added.length) process.stdout.write(`would add:  ${added.map(key).join(' ')}   <- check these are printed words\n`);
  if (process.argv.includes('--write')) {
    fs.writeFileSync(OUT, '[\n' + next.map(p => '  ' + JSON.stringify(p)).join(',\n') + '\n]\n');
    process.stdout.write(`wrote ${path.relative(ROOT, OUT)}\n`);
  }
}

module.exports = { learnTemplate };
