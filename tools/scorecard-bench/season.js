const E = require('./eval.js');
const { recs, v0, ransac, learnTemplate } = E;
const usable = recs.filter(x => x.r.textBlocks); usable.forEach(x => x.v0 = v0(x.r));
const acc = usable.filter(x => x.v0.ok);
const fold = x => (typeof x.t.id === 'number' ? x.t.id : 1) % 2;
const tpl = [0, 1].map(f => learnTemplate(acc.filter(x => fold(x) !== f).map(x => x.v0)));
const s = {};
for (const x of usable) {
  const k = x.t.failed ? 'failed-13Dec' : x.t.date >= '2026-08' ? '26/27' : x.t.date >= '2025-08' ? '25/26' : '24/25';
  const o = s[k] = s[k] || { ocrd: 0, foreign: 0, prod: 0, ransac: 0 };
  o.ocrd++; if (x.v0.card) { o.foreign++; continue; }
  if (x.v0.ok) o.prod++; if (ransac(x.r, tpl[fold(x)], { minInliers: 20 }).ok) o.ransac++;
}
console.log(s); process.exit(0);
