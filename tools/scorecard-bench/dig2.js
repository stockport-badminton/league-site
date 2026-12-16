const E = require('./eval.js');
const { recs, v0, ransac, learnTemplate, cd } = E;
const { extractScorecardData } = require('../../controllers/scorecardExtraction');
(async () => {
  const usable = recs.filter(x => x.r.textBlocks);
  usable.forEach(x => x.v0 = v0(x.r));
  const acc = usable.filter(x => x.v0.ok);
  const fold = x => (typeof x.t.id === 'number' ? x.t.id : 1) % 2;
  const tpl = [0, 1].map(f => learnTemplate(acc.filter(x => fold(x) !== f).map(x => x.v0)));
  const tally = (set, pick) => { let right = 0, wrong = 0, blank = 0;
    return (async () => { for (const x of set) { if (x.t.failed) continue; const r = pick(x); if (!r.ok) continue;
      const ex = await extractScorecardData(r.out); const pp = ex.pointsPairs.slice(0, 18);
      x.t.games.forEach(([h, a], i) => { for (const [v, w] of [[pp[i]?.homePoints, h], [pp[i]?.awayPoints, a]]) { if (v == null) blank++; else if (+v === w) right++; else wrong++; } }); }
      return { right, wrong, blank }; })(); };
  const R = x => ransac(x.r, tpl[fold(x)], { minInliers: 20 });
  const nonforeign = usable.filter(x => !x.v0.card);
  console.log('prod-accepted, prod geometry  ', await tally(acc, x => x.v0));
  console.log('prod-accepted, ransac geometry', await tally(acc, R));
  console.log('newly accepted by ransac      ', await tally(nonforeign.filter(x => !x.v0.ok), R));
  // big corner disagreements
  for (const x of acc) { const r = R(x); if (!r.ok) continue; const w = cd.destDimensions(x.v0.corners).width;
    const d = Math.max(...x.v0.corners.map((c, i) => Math.hypot(c.x - r.corners[i].x, c.y - r.corners[i].y))) / w;
    if (d > 0.06) console.log('disagree', x.t.id, d.toFixed(3), 'inliers', r.inliers, 'prod W/H', x.v0.out.imageWidth, x.v0.out.imageHeight, 'ransac W/H', r.out.imageWidth, r.out.imageHeight, 'img', x.r.imgW, x.r.imgH); }
  for (const id of [1941, 1942, 2266]) { const x = usable.find(y => y.t.id === id); const r = ransac(x.r, tpl[fold(x)], { minInliers: 8 });
    console.log(id, 'inliers', r.inliers, r.words && r.words.join(','), '| sample text:', x.r.textBlocks.slice(0, 25).map(b => b.text).join(' ')); }
  process.exit(0);
})();
