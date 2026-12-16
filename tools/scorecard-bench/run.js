const E = require('./eval.js');
const fs = require('fs');
const { recs, v0, v1, ransac, learnTemplate, grade, cd, normWord, lev } = E;

(async () => {
  const usable = recs.filter(x => x.r.textBlocks);
  const errors = recs.filter(x => !x.r.textBlocks);
  console.log(`cards ${recs.length}, OCR'd ${usable.length}, unreadable ${errors.length}`);
  const errKinds = {}; errors.forEach(x => { const k = x.r.error.replace(/[\d.]+/g, '#').slice(0, 60); errKinds[k] = (errKinds[k] || 0) + 1; });
  console.log(errKinds);

  for (const x of usable) { x.v0 = v0(x.r); x.v1 = v1(x.r); }

  // ── per-anchor report (production) ──
  console.log('\n== production anchors ==');
  const acc0 = usable.filter(x => x.v0.ok);
  console.log(`accepted ${acc0.length}/${usable.length}`);
  const foreign = usable.filter(x => !x.v0.ok && x.v0.card);
  const fk = {}; foreign.forEach(x => fk[x.v0.card] = (fk[x.v0.card] || 0) + 1);
  console.log('refused + recognised as foreign:', fk);
  const genuine = usable.filter(x => !x.v0.ok && !x.v0.card);
  console.log(`refused, not recognised: ${genuine.length}`);
  const missCount = {}; const missSets = {};
  genuine.forEach(x => { const s = x.v0.missing.join('+'); missSets[s] = (missSets[s] || 0) + 1; x.v0.missing.forEach(m => missCount[m] = (missCount[m] || 0) + 1); });
  console.log('missing per anchor (unrecognised refusals):', missCount);
  console.log('missing sets:', Object.entries(missSets).sort((a, b) => b[1] - a[1]));
  // diagnostics
  const diag = {};
  genuine.forEach(x => Object.entries(x.v0.diagnostics).forEach(([n, d]) => { (diag[n] = diag[n] || { 'outside-search-area': 0, 'no-text-matched': 0 })[d.reason]++; }));
  console.log('why:', diag);

  // what Vision read where an anchor was missing: nearest fuzzy tokens
  const WORDS = { DATE: 'DATE', SIGNATURE: 'SIGNATURE', STOCKPORT: 'STOCKPORT', LEAGUE: 'LEAGUE', WON_BY: 'WON', RULE18: 'RULE', PLEASE: 'PLEASE' };
  const misreads = {};
  genuine.forEach(x => x.v0.missing.forEach(m => {
    const w = WORDS[m];
    const near = x.r.textBlocks.map(b => ({ t: b.text, d: lev(normWord(b.text), w) })).filter(o => o.d <= 2 && normWord(o.t).length >= 2).sort((a, b) => a.d - b.d).slice(0, 3);
    let extra = '';
    if (m === 'RULE18') {
      const rb = x.r.textBlocks.findIndex(b => lev(normWord(b.text), 'RULE') <= 1);
      if (rb >= 0) extra = ' ctx=' + x.r.textBlocks.slice(rb, rb + 3).map(b => b.text).join(' ');
      else extra = ' day-rule=' + x.r.textBlocks.some(b => /^rule$/i.test(b.text));
    }
    (misreads[m] = misreads[m] || []).push(`${x.t.id}: ${near.map(o => o.t).join('|') || '-'}${extra}`);
  }));
  for (const [m, l] of Object.entries(misreads)) console.log(`  ${m}:`, l.join('; '));

  // per-anchor presence over ALL usable non-foreign cards
  console.log('\nper printed word, all non-foreign OCR\'d cards (exact pattern / in area):');
  const nf = usable.filter(x => !x.v0.card || x.v0.ok);
  for (const [name, a] of Object.entries(cd.CORNER_ANCHORS)) {
    let inArea = 0, any = 0;
    nf.forEach(x => {
      const ia = x.r.textBlocks.filter(b => cd.inSearchArea(b, a.searchArea, x.r.imgW, x.r.imgH));
      if (cd.matchIn(ia, a)) inArea++;
      if (cd.matchIn(x.r.textBlocks, a)) any++;
    });
    console.log(`  ${name.padEnd(10)} anywhere ${any}/${nf.length}  in-area ${inArea}/${nf.length}`);
  }

  console.log(`\n== V1 fuzzy anchors == accepted ${usable.filter(x => x.v1.ok).length}/${usable.length}, of which foreign-recognised ${usable.filter(x => x.v1.ok && x.v0.card).length}`);

  // ── template, 2-fold ──
  const fold = x => (typeof x.t.id === 'number' ? x.t.id : 1) % 2;
  const tplFor = [0, 1].map(f => learnTemplate(acc0.filter(x => fold(x) !== f).map(x => x.v0)));
  const tplAll = learnTemplate(acc0.map(x => x.v0));
  fs.writeFileSync(__dirname + '/generated/template.json', JSON.stringify(tplAll, null, 1));
  console.log(`\ntemplate points: ${tplAll.length}  (fold sizes ${tplFor.map(t => t.length)})`);
  console.log(tplAll.sort((a, b) => a.v - b.v).map(p => `${p.w}@${p.u.toFixed(2)},${p.v.toFixed(2)} p${p.presence.toFixed(2)} s${p.spread.toFixed(3)}`).join('  '));

  const variants = {};
  for (const fuzzy of [false, true]) for (const mi of [8, 12, 16, 20]) {
    const name = `ransac${fuzzy ? '+fuzzy' : ''}≥${mi}`;
    variants[name] = x => ransac(x.r, tplFor[fold(x)], { fuzzy, minInliers: mi });
  }
  const results = { prod: x => x.v0, fuzzy7: x => x.v1, ...variants };
  console.log('\n== acceptance and accuracy (filed drafts only) ==');
  console.log('variant              accepted  foreign-accepted  scores        players       teams     | on cards prod accepts: scores / players / teams');
  const base = {};
  for (const [name, fn] of Object.entries(results)) {
    let acc = 0, facc = 0, S = 0, Sn = 0, P = 0, Pn = 0, T = 0, Tn = 0, bs = 0, bp = 0, bt = 0;
    const per = {};
    for (const x of usable) {
      const res = fn(x); x[name] = res;
      if (!res.ok) continue;
      acc++; if (x.v0.card) facc++;
      if (x.t.failed || x.v0.card) continue;
      const g = await grade(x.t, res.out); if (!g) continue;
      per[x.t.id] = g;
      S += g.scores; Sn += 36; P += g.players; Pn += g.playerSlots; T += g.teams; Tn += 2;
      if (x.v0.ok) { bs += g.scores; bp += g.players; bt += g.teams; }
    }
    base[name] = per;
    const pct = (a, b) => `${a}/${b} ${(100 * a / (b || 1)).toFixed(1)}%`;
    console.log(`${name.padEnd(20)} ${String(acc).padStart(4)}      ${String(facc).padStart(3)}            ${pct(S, Sn).padEnd(14)}${pct(P, Pn).padEnd(14)}${pct(T, Tn).padEnd(10)}| ${bs} / ${bp} / ${bt}`);
  }

  // paired comparison on cards both accept, and what the newly accepted cards look like
  const cmp = (a, b) => {
    let worse = 0, better = 0, same = 0, ds = 0, dp = 0;
    for (const id of Object.keys(base[a])) if (base[b][id]) {
      const d = base[b][id].scores - base[a][id].scores + base[b][id].players - base[a][id].players;
      ds += base[b][id].scores - base[a][id].scores; dp += base[b][id].players - base[a][id].players;
      if (d > 0) better++; else if (d < 0) worse++; else same++;
    }
    return { better, worse, same, scoreDelta: ds, playerDelta: dp };
  };
  for (const n of Object.keys(variants)) console.log(`paired prod -> ${n}:`, JSON.stringify(cmp('prod', n)));
  for (const n of ['ransac+fuzzy≥12']) {
    const fresh = usable.filter(x => x[n].ok && !x.v0.ok && !x.v0.card);
    console.log(`\nnewly accepted by ${n}: ${fresh.length}`);
    for (const x of fresh) {
      const g = x.t.failed ? null : base[n][x.t.id];
      console.log(`  ${x.t.id} missing=${x.v0.missing.join(',')} inliers=${x[n].inliers} ` + (g ? `scores ${g.scores}/36 players ${g.players}/${g.playerSlots} teams ${g.teams}/2` : '(failed upload, no draft)'));
    }
    const still = usable.filter(x => !x[n].ok && !x.v0.card);
    console.log(`still refused by ${n} (not foreign): ${still.length}`, still.map(x => `${x.t.id}[${x[n].inliers}]`).join(' '));
  }

  // leave-one-anchor-out on cards prod accepts
  console.log('\n== knock out one production anchor word, cards prod accepts ==');
  const KO = { DATE: ['DATE'], SIGNATURE: ['SIGNATURE'], STOCKPORT: ['STOCKPORT'], LEAGUE: ['LEAGUE'], WON_BY: ['WON', 'BY'], RULE18: ['RULE'], PLEASE: ['PLEASE'] };
  for (const [n, ex] of Object.entries(KO)) {
    let ok = 0, S = 0, S0 = 0;
    for (const x of acc0) {
      const res = ransac(x.r, tplFor[fold(x)], { fuzzy: true, minInliers: 12, exclude: ex });
      if (!res.ok) continue; ok++;
      if (x.t.failed) continue;
      const g = await grade(x.t, res.out); S += g.scores; S0 += base.prod[x.t.id] ? base.prod[x.t.id].scores : 0;
    }
    console.log(`  without ${n.padEnd(10)} accepted ${ok}/${acc0.length}  scores ${S} (prod on same cards ${S0})`);
  }

  // corner agreement where both accept
  const dev = [];
  for (const x of acc0) { const r2 = x['ransac+fuzzy≥12']; if (!r2.ok) continue;
    const w = cd.destDimensions(x.v0.corners).width;
    dev.push(Math.max(...x.v0.corners.map((c, i) => Math.hypot(c.x - r2.corners[i].x, c.y - r2.corners[i].y))) / w); }
  dev.sort((a, b) => a - b);
  console.log(`\nworst-corner disagreement prod vs ransac (fraction of card width): median ${dev[dev.length >> 1].toFixed(3)} p90 ${dev[Math.floor(dev.length * 0.9)].toFixed(3)} max ${dev[dev.length - 1].toFixed(3)}`);
  const inl = usable.filter(x => x['ransac+fuzzy≥8'].ok).map(x => x['ransac+fuzzy≥8'].inliers).sort((a, b) => a - b);
  console.log('inliers distribution (fuzzy, accepted at 8): min', inl[0], 'p10', inl[Math.floor(inl.length * .1)], 'median', inl[inl.length >> 1]);
  const fi = usable.filter(x => x.v0.card).map(x => `${x.v0.card}:${x['ransac+fuzzy≥8'].inliers}`);
  console.log('foreign cards inliers:', fi.join(' '));
  const t0 = Date.now(); usable.forEach(x => ransac(x.r, tplAll, { fuzzy: true, minInliers: 12 }));
  console.log(`ransac time per card: ${((Date.now() - t0) / usable.length).toFixed(1)} ms`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
