// HARD-53 before/after: the frozen seven-anchor reader (v0, with HARD-52's frame) against
// today's controllers/cornerDetection.js, on the cached words. Offline.
// node after53.js --prod
const E = require('./eval.js');
const { extractScorecardData } = require('../../controllers/scorecardExtraction');

(async () => {
  const usable = E.recs.filter(x => x.r.textBlocks);
  for (const x of usable) { x.v0 = E.v0(x.r); x.a = E.after(x.r); x.foreign = E.real.recogniseCard(x.r.textBlocks); }
  const genuine = usable.filter(x => !x.foreign);
  const foreign = usable.filter(x => x.foreign);
  const fk = {}; foreign.forEach(x => { fk[x.foreign] = (fk[x.foreign] || 0) + 1; });
  console.log(`cards ${usable.length}: genuine ${genuine.length}, foreign ${JSON.stringify(fk)}`);
  console.log(`foreign refused as foreign by after: ${foreign.filter(x => !x.a.ok && x.a.card).length}/${foreign.length}`);

  // right / wrong / blank scores, players and teams right, over graded (filed) cards
  const tally = async (set, pick) => {
    const t = { accepted: 0, scores: 0, wrong: 0, blank: 0, players: 0, teams: 0 };
    for (const x of set) {
      const res = pick(x); if (!res.ok) continue; t.accepted++;
      if (x.t.failed) continue;
      const g = await E.grade(x.t, res.out); t.scores += g.scores; t.players += g.players; t.teams += g.teams;
      const pp = (await extractScorecardData(res.out)).pointsPairs.slice(0, 18);
      x.t.games.forEach(([h, a], i) => {
        for (const [v, w] of [[pp[i]?.homePoints, h], [pp[i]?.awayPoints, a]]) {
          if (v == null) t.blank++; else if (+v !== w) t.wrong++;
        }
      });
    }
    return t;
  };
  const row = (n, t) => console.log(`${n.padEnd(34)} accepted ${String(t.accepted).padStart(3)}  scores right ${t.scores}  wrong ${t.wrong}  blank ${t.blank}  players ${t.players}  teams ${t.teams}`);
  row('before (7 anchors, 1500 px)', await tally(genuine, x => x.v0));
  row('after (template fit, 1500 px)', await tally(genuine, x => x.a));
  const both = genuine.filter(x => x.v0.ok);
  row('  on cards before accepts: before', await tally(both, x => x.v0));
  row('  on cards before accepts: after', await tally(both, x => x.a));
  row('  newly accepted', await tally(genuine.filter(x => !x.v0.ok), x => x.a));
  console.log(`lost (before accepts, after refuses): ${both.filter(x => !x.a.ok).map(x => x.t.id).join(' ') || 'none'}`);
  console.log(`still refused: ${genuine.filter(x => !x.a.ok).map(x => `${x.t.id} [${x.a.detail}]`).join('\n  ') || 'none'}`);

  // any one old anchor word gone: still accepted?
  const KO = { DATE: /^date/i, SIGNATURE: /signature/i, STOCKPORT: /^stockport$/i, LEAGUE: /^league$/i, WON_BY: /^(won|by)$/i, RULE18: /^r[uv][lf1iI|t]e$/i, PLEASE: /^please$/i };
  for (const [n, re] of Object.entries(KO)) {
    const ok = both.filter(x => E.after({ textBlocks: x.r.textBlocks.filter(b => !re.test(b.text)) }).ok).length;
    console.log(`  without ${n.padEnd(10)} accepted ${ok}/${both.length}`);
  }

  // determinism and cost
  const same = genuine.every(x => JSON.stringify(E.real.fitTemplate(x.r.textBlocks)) === JSON.stringify(E.real.fitTemplate(x.r.textBlocks)));
  const t0 = Date.now(); usable.forEach(x => E.real.fitTemplate(x.r.textBlocks));
  console.log(`deterministic: ${same}; fit ${((Date.now() - t0) / usable.length).toFixed(1)} ms a card`);
  const inl = genuine.filter(x => x.a.ok).map(x => E.real.fitTemplate(x.r.textBlocks).inliers).sort((a, b) => a - b);
  console.log(`inliers on accepted genuine cards: min ${inl[0]} p10 ${inl[Math.floor(inl.length * 0.1)]} median ${inl[inl.length >> 1]}`);
  const fi = foreign.map(x => `${x.foreign}:${E.real.fitTemplate(x.r.textBlocks).inliers}`);
  console.log('foreign cards, inliers if they were fitted:', fi.join(' '));
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
