const E = require('./eval.js');
const { recs, v0, ransac, learnTemplate, grade, CANON } = E;
(async () => {
  const usable = recs.filter(x => x.r.textBlocks && !x.t.failed);
  usable.forEach(x => x.v0 = v0(x.r));
  const acc = usable.filter(x => x.v0.ok);
  const fold = x => x.t.id % 2;
  const tpl = [0, 1].map(f => learnTemplate(acc.filter(x => fold(x) !== f).map(x => x.v0)));
  const sizes = usable.filter(x=>x.v0.ok).map(x => x.v0.out.imageWidth).sort((a,b)=>a-b);
  console.log('prod corrected width: min', sizes[0], 'p10', sizes[Math.floor(sizes.length*.1)], 'median', sizes[sizes.length>>1], 'p90', sizes[Math.floor(sizes.length*.9)], 'max', sizes.at(-1));
  for (const w of [0, 1000, 1500, 2000, 2500, 3000]) {
    CANON.w = w;
    const line = [];
    for (const [name, fn] of [['prod', x => v0(x.r)], ['ransac+fuzzy≥10', x => ransac(x.r, tpl[fold(x)], { fuzzy: true, minInliers: 10 })]]) {
      let n = 0, S = 0, P = 0, Pn = 0, T = 0, low = 0;
      for (const x of usable) { if (x.v0.card) continue; const r = fn(x); if (!r.ok) continue; const g = await grade(x.t, r.out); n++; S += g.scores; P += g.players; Pn += g.playerSlots; T += g.teams; if (g.scores < 12) low++; }
      line.push(`${name}: n=${n} scores ${S}/${n*36} (${(100*S/n/36).toFixed(1)}%) players ${P}/${Pn} (${(100*P/Pn).toFixed(1)}%) teams ${T}/${2*n} (${(50*T/n).toFixed(1)}%) cards<12 ${low}`);
    }
    console.log(`width ${w || 'native'}\n  ` + line.join('\n  '));
  }
  process.exit(0);
})();
