const E = require('./eval.js');
const { recs, v0, ransac, learnTemplate, grade } = E;
(async () => {
  const usable = recs.filter(x => x.r.textBlocks); usable.forEach(x => x.v0 = v0(x.r));
  const tpl = learnTemplate(usable.filter(x => x.v0.ok).map(x => x.v0));
  for (const id of [2236, 2264, 2461]) { const x = usable.find(y => y.t.id === id);
    console.log(id, 'prod', JSON.stringify(await grade(x.t, x.v0.out)), 'ransac', JSON.stringify(await grade(x.t, ransac(x.r, tpl, { minInliers: 20 }).out)), 'prod anchors', Object.entries(x.v0.found).map(([k, v]) => k + '=' + v.text).join(' ')); }
  process.exit(0);
})();
