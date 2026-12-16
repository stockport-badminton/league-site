// Offline: cached word positions -> anchor variants -> the real extractor -> compare with filed drafts.
// node eval.js --prod
const R = require('path').resolve(__dirname, '../..');
process.chdir(R);
require(R + '/tools/lib/loadEnv').loadEnv({ prodOnly: 'controller config' });
const fs = require('fs'), path = require('path');
const HERE = __dirname;
// The reader as it was before HARD-53 (seven anchors, HARD-52's 1500 px frame), frozen:
// v0 is "production before". `after` below is the real controllers/cornerDetection.js.
const cd = require(HERE + '/cd_before.js');
const real = require(R + '/controllers/cornerDetection');
const { extractScorecardData } = require(R + '/controllers/scorecardExtraction');
const { _matching: M } = require(R + '/controllers/scorecardAnalysisController');
const { distance } = require(R + '/node_modules/fastest-levenshtein');

const { truth, teams } = JSON.parse(fs.readFileSync(path.join(HERE, 'generated', 'truth.json')));
const liveTeams = teams.filter(t => t.division != null);
const recs = truth.map(t => {
  const f = path.join(HERE, 'generated', 'blocks', String(t.id).replace(/[^\w.-]/g, '_') + '.json');
  return fs.existsSync(f) ? { t, r: JSON.parse(fs.readFileSync(f)) } : null;
}).filter(Boolean);

const CANON = { w: +process.env.CANON_W || 0 };
// ── geometry helpers ─────────────────────────────────────────────────────────
function solveLS(src, dst) {
  // least-squares homography (h22 = 1), with Hartley normalisation
  const norm = pts => {
    const mx = pts.reduce((s, p) => s + p.x, 0) / pts.length, my = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    const d = pts.reduce((s, p) => s + Math.hypot(p.x - mx, p.y - my), 0) / pts.length || 1;
    const k = Math.SQRT2 / d;
    return { pts: pts.map(p => ({ x: (p.x - mx) * k, y: (p.y - my) * k })), T: [k, 0, -mx * k, 0, k, -my * k, 0, 0, 1] };
  };
  const a = norm(src), b = norm(dst);
  const AtA = Array.from({ length: 8 }, () => new Array(8).fill(0)), Atb = new Array(8).fill(0);
  a.pts.forEach((p, i) => {
    const q = b.pts[i];
    const rows = [[p.x, p.y, 1, 0, 0, 0, -q.x * p.x, -q.x * p.y, q.x], [0, 0, 0, p.x, p.y, 1, -q.y * p.x, -q.y * p.y, q.y]];
    for (const r of rows) for (let i2 = 0; i2 < 8; i2++) { Atb[i2] += r[i2] * r[8]; for (let j = 0; j < 8; j++) AtA[i2][j] += r[i2] * r[j]; }
  });
  const h = gauss(AtA, Atb); if (!h) return null;
  const Hn = [...h, 1];
  // H = Tb^-1 * Hn * Ta
  const inv = T => { const k = T[0]; return [1 / k, 0, -T[2] / k, 0, 1 / k, -T[5] / k, 0, 0, 1]; };
  const H = mul(inv(b.T), mul(Hn, a.T));
  return H.map(v => v / H[8]);
}
function gauss(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) { const f = M[r][c] / M[c][c]; for (let j = c; j <= n; j++) M[r][j] -= f * M[c][j]; }
  }
  const x = new Array(n);
  for (let i = n - 1; i >= 0; i--) { x[i] = M[i][n]; for (let j = i + 1; j < n; j++) x[i] -= M[i][j] * x[j]; x[i] /= M[i][i]; }
  return x;
}
function mul(A, B) { const C = new Array(9).fill(0); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[i * 3 + j] += A[i * 3 + k] * B[k * 3 + j]; return C; }
function ap(H, x, y) { const d = H[6] * x + H[7] * y + H[8]; return { x: (H[0] * x + H[1] * y + H[2]) / d, y: (H[3] * x + H[4] * y + H[5]) / d }; }

// The reader's own last step: four image-space corners -> rectangle -> transformed blocks.
function finish(blocks, corners) {
  if (corners.some(c => !c || !isFinite(c.x) || !isFinite(c.y))) return null;
  let { width, height } = cd.destDimensions(corners);
  if (!(width > 50 && height > 50)) return null;
  // Since HARD-52 the reader has its own rectify (fixed 1500 px frame): use it, so the
  // harness measures the real code. CANON_W still overrides it, for width sweeps.
  if (cd.rectify && !CANON.w) return cd.rectify(blocks, corners);
  width = Math.round(width); height = Math.round(height);
  if (CANON.w) { height = Math.round(height * CANON.w / width); width = CANON.w; }
  const h = cd.solveHomography(corners, [{ x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height }]);
  return { textBlocks: cd.transformBlocks(blocks, h), imageWidth: width, imageHeight: height };
}

// ── V0: production ───────────────────────────────────────────────────────────
function cornersFromAnchors(a) {
  const sides = [
    { p1: a.DATE.bounds[0], p2: a.SIGNATURE.bounds[0] },
    { p1: a.STOCKPORT.bounds[0], p2: a.LEAGUE.bounds[1] },
    { p1: { x: a.WON_BY.bounds[1].x + a.WON_BY.width / 2, y: a.WON_BY.bounds[1].y },
      p2: { x: a.RULE18.bounds[2].x + a.RULE18.width, y: a.RULE18.bounds[2].y } },
    { p1: a.PLEASE.bounds[3], p2: a.RULE18.bounds[2] },
  ];
  return cd.quadCorners(sides);
}
function v0(r) {
  const { found, diagnostics } = cd.findAnchors(r.textBlocks, r.imgW, r.imgH);
  const missing = cd.REQUIRED_ANCHORS.filter(a => !found[a]);
  if (missing.length) return { ok: false, missing, diagnostics, card: cd.recogniseCard(r.textBlocks) };
  const corners = cornersFromAnchors(found);
  return { ok: true, corners, out: finish(r.textBlocks, corners), found };
}

// ── V1: production anchors, fuzzy text (only the text test changes) ──────────
const lev = (a, b) => distance(a.toUpperCase(), b.toUpperCase());
const FUZZY = {
  DATE: { w: 'DATE' }, SIGNATURE: { w: 'Signature' }, STOCKPORT: { w: 'Stockport' }, LEAGUE: { w: 'League' },
  WON_BY: { multi: ['WON', 'BY'] }, RULE18: { multi: ['Rule', '18'] }, PLEASE: { w: 'Please' },
};
const allowed = w => w.length >= 8 ? 2 : w.length >= 4 ? 1 : 0;
function fuzzyIs(text, w) { const t = text.replace(/[^\w]/g, ''); return t && lev(t, w) <= allowed(w); }
function v1(r) {
  const anchors = JSON.parse(JSON.stringify(cd.CORNER_ANCHORS), (k, v) => v);
  const found = {};
  for (const [name, a] of Object.entries(cd.CORNER_ANCHORS)) {
    const f = FUZZY[name];
    const inArea = r.textBlocks.filter(b => cd.inSearchArea(b, a.searchArea, r.imgW, r.imgH));
    let m;
    if (f.w) m = inArea.find(b => b.text.length <= 20 && fuzzyIs(b.text, f.w));
    else {
      // two words on one line, second within 3 heights to the right; "18" must be 1x
      for (const b1 of inArea.filter(b => fuzzyIs(b.text, f.multi[0]))) {
        const h = Math.max(b1.height, 1);
        const b2 = inArea.find(c => c !== b1 && (f.multi[1] === '18' ? /^\(?1\w\)?$/.test(c.text) : fuzzyIs(c.text, f.multi[1]))
          && Math.abs(c.centerY - b1.centerY) < 0.7 * h && c.bounds[0].x - b1.bounds[1].x > -0.5 * h && c.bounds[0].x - b1.bounds[1].x < 3 * h);
        if (b2) { m = { text: b1.text + ' ' + b2.text, bounds: { 0: b1.bounds[0], 1: b2.bounds[1], 2: b2.bounds[2], 3: b1.bounds[3] }, width: b2.bounds[1].x - b1.bounds[0].x }; break; }
      }
    }
    if (m) found[name] = m;
  }
  const missing = cd.REQUIRED_ANCHORS.filter(a => !found[a]);
  if (missing.length) return { ok: false, missing };
  const corners = cornersFromAnchors(found);
  return { ok: true, corners, out: finish(r.textBlocks, corners) };
}

// ── V2/V3: learned template of printed words + RANSAC homography ─────────────
const normWord = s => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
function learnTemplate(accepted, { minPresence = 0.6 } = {}) {
  // positions in the production-corrected frame, normalised 0..1
  const byWord = new Map();
  for (const { out } of accepted) {
    const seen = new Set();
    for (const b of out.textBlocks) {
      const w = normWord(b.text); if (w.length < 2 || /^\d+$/.test(w)) continue;
      const u = b.centerX / out.imageWidth, v = b.centerY / out.imageHeight;
      if (u < -0.2 || u > 1.2 || v < -0.2 || v > 1.2) continue;
      if (!byWord.has(w)) byWord.set(w, []);
      byWord.get(w).push({ u, v });
    }
  }
  const pts = [];
  for (const [w, ps] of byWord) {
    if (ps.length < accepted.length * minPresence) continue;
    // greedy clustering at 0.03
    const clusters = [];
    for (const p of ps) {
      const c = clusters.find(c => Math.hypot(c.u - p.u, c.v - p.v) < 0.03);
      if (c) { c.m.push(p); c.u = c.m.reduce((s, q) => s + q.u, 0) / c.m.length; c.v = c.m.reduce((s, q) => s + q.v, 0) / c.m.length; }
      else clusters.push({ u: p.u, v: p.v, m: [p] });
    }
    for (const c of clusters) {
      if (c.m.length < accepted.length * minPresence) continue;
      const med = a => a.sort((x, y) => x - y)[a.length >> 1];
      const u = med(c.m.map(q => q.u)), v = med(c.m.map(q => q.v));
      const spread = med(c.m.map(q => Math.hypot(q.u - u, q.v - v)));
      pts.push({ w, u, v, presence: c.m.length / accepted.length, spread });
    }
  }
  return pts;
}

function rng(seed) { let s = seed >>> 0; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32; }

function ransac(r, template, { fuzzy = false, minInliers = 8, tol = 0.02, iters = 1500, exclude = [] } = {}) {
  const tpl = template.filter(p => !exclude.includes(p.w));
  const pairs = [];
  r.textBlocks.forEach((b, bi) => {
    const w = normWord(b.text); if (w.length < 2) return;
    tpl.forEach((p, pi) => {
      if (w === p.w || (fuzzy && w.length >= 4 && lev(w, p.w) <= allowed(p.w))) pairs.push({ bi, pi, x: b.centerX, y: b.centerY, u: p.u, v: p.v });
    });
  });
  if (pairs.length < 4) return { ok: false, inliers: 0 };
  const rand = rng(r.textBlocks.length * 7919 + pairs.length);
  const scoreH = H => {
    // one token per template point and vice versa, greedily by error
    const cand = [];
    for (const q of pairs) { const p = ap(H, q.x, q.y); const e = Math.hypot(p.x - q.u, p.y - q.v); if (e < tol) cand.push({ q, e }); }
    cand.sort((a, b) => a.e - b.e);
    const usedB = new Set(), usedP = new Set(), inl = [];
    for (const { q } of cand) { if (usedB.has(q.bi) || usedP.has(q.pi)) continue; usedB.add(q.bi); usedP.add(q.pi); inl.push(q); }
    return inl;
  };
  let best = [];
  for (let it = 0; it < iters; it++) {
    const s = [];
    for (let k = 0; k < 20 && s.length < 4; k++) {
      const q = pairs[Math.floor(rand() * pairs.length)];
      if (s.some(o => o.bi === q.bi || o.pi === q.pi || Math.hypot(o.u - q.u, o.v - q.v) < 0.08)) continue;
      s.push(q);
    }
    if (s.length < 4) continue;
    const H = solveLS(s.map(q => ({ x: q.x, y: q.y })), s.map(q => ({ x: q.u, y: q.v })));
    if (!H) continue;
    const inl = scoreH(H);
    if (inl.length > best.length) best = inl;
  }
  if (best.length < 4) return { ok: false, inliers: best.length };
  // refine twice
  let H;
  for (let k = 0; k < 2; k++) {
    H = solveLS(best.map(q => ({ x: q.x, y: q.y })), best.map(q => ({ x: q.u, y: q.v })));
    if (!H) return { ok: false, inliers: best.length };
    const again = scoreH(H); if (again.length >= best.length) best = again;
  }
  const Hinv = solveLS(best.map(q => ({ x: q.u, y: q.v })), best.map(q => ({ x: q.x, y: q.y })));
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => ap(Hinv, u, v));
  const words = [...new Set(best.map(q => tpl[q.pi].w))];
  if (best.length < minInliers) return { ok: false, inliers: best.length, words };
  return { ok: true, inliers: best.length, words, corners, out: finish(r.textBlocks, corners) };
}

// ── scoring against the filed draft ──────────────────────────────────────────
async function grade(t, out, extract = extractScorecardData) {
  if (!out) return null;
  const ex = await extract(out);
  const g = { scores: 0, players: 0, playerSlots: 0, teams: 0, slotsFound: !!(ex.homeSlots && ex.awaySlots) };
  const pairs = ex.pointsPairs.slice(0, 18);
  t.games.forEach(([h, a], i) => {
    const p = pairs[i] || {};
    if (p.homePoints != null && +p.homePoints === h) g.scores++;
    if (p.awayPoints != null && +p.awayPoints === a) g.scores++;
  });
  for (const side of ['home', 'away']) {
    const filed = ['Man1', 'Man2', 'Man3', 'Lady1', 'Lady2', 'Lady3'].map(s => t.slot[side + s]).filter(p => p && p.first_name);
    const slots = ex[side + 'Slots'];
    for (const [sec, key] of [['men', 'Man'], ['ladies', 'Lady']]) for (let i = 0; i < 3; i++) {
      const want = t.slot[`${side}${key}${i + 1}`]; if (!want || !want.first_name) continue;
      g.playerSlots++;
      const raw = slots && slots[sec][i]; if (!raw) continue;
      let best = null, bs = -1;
      for (const p of filed) { const s = M.playerScore(raw, p); if (s > bs) { bs = s; best = p; } }
      if (best && bs > 0.5 && best.id === want.id) g.players++;
    }
    const raw = M.cleanTeamText(ex.metadata[side + 'Team']);
    const wantId = t[side + 'Team'];
    const pool = liveTeams.some(x => x.id === wantId) ? liveTeams : [...liveTeams, teams.find(x => x.id === wantId)].filter(Boolean);
    let best = null, bs = -1;
    if (raw) for (const x of pool) { const s = M.teamSimilarity(raw, x.name); if (s > bs) { bs = s; best = x; } }
    if (best && bs >= 0.5 && best.id === wantId) g.teams++;
  }
  return g;
}

// The reader today: recogniseCard first, then the template fit, then rectify.
function after(r) {
  try { return { ok: true, out: real.locateCard(r.textBlocks) }; }
  catch (err) { if (err.status !== 422) throw err; return { ok: false, card: err.card, detail: err.detail, inliers: err.inliers }; }
}

module.exports = { CANON, recs, v0, v1, after, real, ransac, learnTemplate, grade, cd, normWord, lev, allowed, fuzzyIs, ap, solveLS };
