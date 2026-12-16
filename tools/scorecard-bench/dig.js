const E = require('./eval.js');
const { recs, v0, ransac, learnTemplate, grade } = E;
const { extractScorecardData } = require('../../controllers/scorecardExtraction');
(async () => {
  const usable = recs.filter(x => x.r.textBlocks);
  usable.forEach(x => x.v0 = v0(x.r));
  const acc = usable.filter(x => x.v0.ok);
  const tpl = learnTemplate(acc.map(x => x.v0));
  const hist = {};
  for (const x of acc) { if (x.t.failed) continue; const g = await grade(x.t, x.v0.out); const b = Math.floor(g.scores / 6) * 6; hist[b] = (hist[b] || 0) + 1; }
  console.log('prod-accepted per-card score histogram (bucket of 6):', hist);
  for (const id of process.argv.slice(3).map(Number)) {
    const x = usable.find(y => y.t.id === id);
    const res = ransac(x.r, tpl, { fuzzy: true, minInliers: 8 });
    const ex = await extractScorecardData(res.out);
    const sig = x.r.textBlocks.find(b => /ignature/i.test(b.text));
    console.log(id, 'img', x.r.imgW, x.r.imgH, 'sig@', sig && (sig.centerY / x.r.imgH).toFixed(2), 'meta', JSON.stringify(ex.metadata));
    console.log('  read ', ex.pointsPairs.map(p => `${p.homePoints}-${p.awayPoints}`).join(' '));
    console.log('  filed', x.t.games.map(g => g.join('-')).join(' '));
  }
  process.exit(0);
})();
