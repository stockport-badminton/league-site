// Perspective correction via coordinate transform.
// Fits the card from the printed words Vision reads (a template of 58 of them, HARD-53),
// computes a homography from the card's corners to a fixed-width rectangle, then applies
// that transform to the text-block coordinates — no image warping, no opencv.

const vision = require('@google-cloud/vision');
const log = require('../utils/log');
const sharp  = require('sharp');

const visionClient = new vision.ImageAnnotatorClient();

// ── Cards the reader cannot line up, and knows it cannot ─────────────────────
//
// Three kinds of card come in that the reader must not fill in from, however they are
// photographed, and the generic message sends a captain the wrong way for all of them: it
// leads with "cropped or taken at an angle", so they retake the photo, fail identically,
// and give up.
//
//   monkhouse  The old Monkhouse Intersport sponsor's print. Same grid, but no league
//              title and "a 7 day rule" where the current card says "(Rule 18)". Tatton
//              8 Sep, Manor 29 Sep. It shares the grid, so it fits 19–38 of the template's
//              words and would be accepted and read if this did not run first (HARD-53).
//              Reading it is deliberately NOT supported: it is years out of date, and
//              the right outcome is that clubs stop using it.
//   tameside   The other league's card, uploaded by a captain who plays in both
//              (Aerospace, 30 Sep).
//   spreadsheet  The old Excel scoresheet, printed and filled in by hand — "Welcome to
//              your new scoresheet", XD pos. columns, a rubbers column and the
//              instructions down the right. A different layout entirely, sharing few of the
//              template's words (6–9 fit). Racketeers A v B, 1 Oct. Not supported, for the
//              Monkhouse reason.
//              Keyed on two of its printed words rather than one, because none of them is
//              as unmistakable as "Monkhouse" and the current card prints none of them.
//
// This runs FIRST, before the template fit (HARD-53), so it now sees every genuine card
// too. Over all 661 filed cards since 2024/25 it named exactly the 130 foreign ones (75
// Monkhouse, 55 spreadsheet) and none of them read STOCKPORT. So a card that reads
// STOCKPORT is ours, whatever else is written on it: a player or team called Monkhouse,
// or a Tameside team named on a Stockport card, must not get it refused.
const CARD_MESSAGES = {
  monkhouse:
    'This is the old Monkhouse Intersport version of the scorecard, which the reader ' +
    'cannot fill in from — a clearer photo will not help. Carry on and fill the form in ' +
    'yourself; you can still attach this photo at the end. For future matches, please ' +
    'use the current league scorecard (Useful Links → Scorecard-print.pdf).',
  spreadsheet:
    'This is the old spreadsheet version of the scoresheet ("Welcome to your new ' +
    'scoresheet"), which the reader cannot fill in from — a clearer photo will not help. ' +
    'Carry on and fill the form in yourself; you can still attach this photo at the end. ' +
    'For future matches, please use the current league scorecard (Useful Links → ' +
    'Scorecard-print.pdf).',
  tameside:
    'This looks like a Tameside league scorecard. This form is for Stockport league ' +
    'results — check you have picked the right file and try again.',
};

function recogniseCard(textBlocks) {
  const has = re => textBlocks.some(b => re.test(b.text || ''));
  if (has(/^stockport$/i)) return null;
  if (has(/monkhouse/i)) return 'monkhouse';
  if (has(/^tameside$/i)) return 'tameside';
  const SPREADSHEET_WORDS = [/^scoresheet\W*$/i, /^welcome$/i, /^calculating\W*$/i, /^rubbers$/i, /^XD$/];
  if (SPREADSHEET_WORDS.filter(has).length >= 2) return 'spreadsheet';
  return null;
}

// ── Homography (pure JS) ──────────────────────────────────────────────────────
// Solves the 8-DOF projective transform from 4 point correspondences using
// Gaussian elimination with partial pivoting.

function solveHomography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i];
    const { x: xp, y: yp } = dst[i];
    A.push([x, y, 1, 0, 0, 0, -xp * x, -xp * y]); b.push(xp);
    A.push([0, 0, 0, x, y, 1, -yp * x, -yp * y]); b.push(yp);
  }
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++)
      if (Math.abs(M[row][col]) > Math.abs(M[pivot][col])) pivot = row;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    for (let row = col + 1; row < n; row++) {
      const f = M[row][col] / M[col][col];
      for (let j = col; j <= n; j++) M[row][j] -= f * M[col][j];
    }
  }
  const h = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    h[i] = M[i][n] / M[i][i];
    for (let j = i + 1; j < n; j++) h[i] -= (M[i][j] / M[i][i]) * h[j];
  }
  return h; // [h00..h21], h22 = 1
}

function applyH(h, x, y) {
  const d = h[6] * x + h[7] * y + 1;
  return { x: (h[0] * x + h[1] * y + h[2]) / d, y: (h[3] * x + h[4] * y + h[5]) / d };
}

function transformBlocks(blocks, h) {
  return blocks.map(block => {
    const nb = [0, 1, 2, 3].map(i => {
      const v = block.bounds[i] || { x: 0, y: 0 };
      return applyH(h, v.x, v.y);
    });
    const xs = nb.map(v => v.x), ys = nb.map(v => v.y);
    return {
      ...block,
      bounds: nb,
      centerX: (Math.min(...xs) + Math.max(...xs)) / 2,
      centerY: (Math.min(...ys) + Math.max(...ys)) / 2,
      width:   Math.max(...xs) - Math.min(...xs),
      height:  Math.max(...ys) - Math.min(...ys),
    };
  });
}

// ── Fitting the card from its printed words (HARD-53) ────────────────────────
//
// The card is located by every printed word Vision reads that the template knows about:
// 58 of them (title, DATE, the section labels, TOTALS, the signature line, the "Please
// register…" sentence), each at its position as a fraction of the corrected card. A
// homography that puts the most of them in the right place wins; misreads, handwriting
// written over a label and missing words are simply outliers.
//
// This replaced seven named anchor words that ALL had to be read, each defining a corner
// line. Each was read on 96–99% of cards but all seven on only 86%, so one misread lost
// the card: "Rufe 18" (25 Nov 2026), "Rule 13" (13 Dec), `Eignature`, a name written over
// WON BY, a cropped title. Over the 520 genuine cards filed since 2024/25 the fit accepts
// 517 against 447, and none that the anchors accepted is lost. Measured in
// docs/scorecard-anchor-review-2026-12.md; rebuild the template with
// tools/scorecard-template.js.
//
// Matching is exact, on the word upper-cased with only letters and digits kept. Fuzzy
// matching was measured and adds nothing, and it lets more foreign cards fit.

const TEMPLATE = require('./scorecardTemplate.json');

const FIT = {
  iters: 1500,        // random 4-word samples tried
  tol: 0.02,          // an inlier lands within 2% of the card of its template position
  minSpread: 0.08,    // a sample's template points are at least this far apart
  minInliers: 20,     // fewer and the card is refused: at 20 the three refused genuine
                      // cards are partial shots with nothing readable below the header
};

const normWord = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Least-squares homography (h22 = 1) from any number of point pairs, with Hartley
// normalisation so photo pixels and 0–1 template fractions solve together stably.
// Returns a 3x3 matrix flattened row-major, or null if the points are degenerate.
function solveLS(src, dst) {
  const norm = pts => {
    const mx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const my = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    const d = pts.reduce((s, p) => s + Math.hypot(p.x - mx, p.y - my), 0) / pts.length || 1;
    const k = Math.SQRT2 / d;
    return { pts: pts.map(p => ({ x: (p.x - mx) * k, y: (p.y - my) * k })), T: [k, 0, -mx * k, 0, k, -my * k, 0, 0, 1] };
  };
  const a = norm(src), b = norm(dst);
  const AtA = Array.from({ length: 8 }, () => new Array(8).fill(0)), Atb = new Array(8).fill(0);
  a.pts.forEach((p, i) => {
    const q = b.pts[i];
    for (const r of [[p.x, p.y, 1, 0, 0, 0, -q.x * p.x, -q.x * p.y, q.x],
                     [0, 0, 0, p.x, p.y, 1, -q.y * p.x, -q.y * p.y, q.y]]) {
      for (let i2 = 0; i2 < 8; i2++) {
        Atb[i2] += r[i2] * r[8];
        for (let j = 0; j < 8; j++) AtA[i2][j] += r[i2] * r[j];
      }
    }
  });
  const h = gauss(AtA, Atb);
  if (!h) return null;
  const inv = T => { const k = T[0]; return [1 / k, 0, -T[2] / k, 0, 1 / k, -T[5] / k, 0, 0, 1]; };
  const H = mul3(inv(b.T), mul3([...h, 1], a.T));
  return H.map(v => v / H[8]);
}

function gauss(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let j = c; j <= n; j++) M[r][j] -= f * M[c][j];
    }
  }
  const x = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    x[i] = M[i][n];
    for (let j = i + 1; j < n; j++) x[i] -= M[i][j] * x[j];
    x[i] /= M[i][i];
  }
  return x;
}

function mul3(A, B) {
  const C = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[i * 3 + j] += A[i * 3 + k] * B[k * 3 + j];
  return C;
}

const apply3 = (H, x, y) => {
  const d = H[6] * x + H[7] * y + H[8];
  return { x: (H[0] * x + H[1] * y + H[2]) / d, y: (H[3] * x + H[4] * y + H[5]) / d };
};

// Seeded from the input, so the same photo always gives the same answer.
function lcg(seed) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

/**
 * Fit the template to the words read from a photo.
 *
 * @returns {{ ok: boolean, inliers: number, words: string[], corners?: {x:number,y:number}[] }}
 *   corners: the card's TL, TR, BR, BL in photo pixels, present when ok.
 */
function fitTemplate(textBlocks, template = TEMPLATE) {
  const pairs = [];
  textBlocks.forEach((b, bi) => {
    const w = normWord(b.text);
    if (w.length < 2) return;
    template.forEach((p, pi) => {
      if (w === p.w) pairs.push({ bi, pi, x: b.centerX, y: b.centerY, u: p.u, v: p.v });
    });
  });
  if (pairs.length < 4) return { ok: false, inliers: 0, words: [] };

  // One card word per template point and vice versa, the closest first.
  const inliersOf = H => {
    const cand = [];
    for (const q of pairs) {
      const p = apply3(H, q.x, q.y);
      const e = Math.hypot(p.x - q.u, p.y - q.v);
      if (e < FIT.tol) cand.push({ q, e });
    }
    cand.sort((a, b) => a.e - b.e);
    const usedB = new Set(), usedP = new Set(), out = [];
    for (const { q } of cand) {
      if (usedB.has(q.bi) || usedP.has(q.pi)) continue;
      usedB.add(q.bi); usedP.add(q.pi); out.push(q);
    }
    return out;
  };
  const toTemplate = set => solveLS(set.map(q => ({ x: q.x, y: q.y })), set.map(q => ({ x: q.u, y: q.v })));

  const rand = lcg(textBlocks.length * 7919 + pairs.length);
  let best = [];
  for (let it = 0; it < FIT.iters; it++) {
    const sample = [];
    for (let k = 0; k < 20 && sample.length < 4; k++) {
      const q = pairs[Math.floor(rand() * pairs.length)];
      if (sample.some(o => o.bi === q.bi || o.pi === q.pi || Math.hypot(o.u - q.u, o.v - q.v) < FIT.minSpread)) continue;
      sample.push(q);
    }
    if (sample.length < 4) continue;
    const H = toTemplate(sample);
    if (!H) continue;
    const inl = inliersOf(H);
    if (inl.length > best.length) best = inl;
  }
  const wordsOf = set => [...new Set(set.map(q => template[q.pi].w))];
  if (best.length < 4) return { ok: false, inliers: best.length, words: wordsOf(best) };

  // Refit on the inliers, twice.
  for (let k = 0; k < 2; k++) {
    const H = toTemplate(best);
    if (!H) return { ok: false, inliers: best.length, words: wordsOf(best) };
    const again = inliersOf(H);
    if (again.length >= best.length) best = again;
  }
  const words = wordsOf(best);
  if (best.length < FIT.minInliers) return { ok: false, inliers: best.length, words };

  // The card's corners in the photo: the unit square, mapped back.
  const back = solveLS(best.map(q => ({ x: q.u, y: q.v })), best.map(q => ({ x: q.x, y: q.y })));
  if (!back) return { ok: false, inliers: best.length, words };
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => apply3(back, u, v));
  if (corners.some(c => !Number.isFinite(c.x) || !Number.isFinite(c.y))) {
    return { ok: false, inliers: best.length, words };
  }
  return { ok: true, inliers: best.length, words, corners };
}

// The card's size in the photo, from its longer edges. Unrounded: rectify uses only the
// ratio, so the same card photographed at two sizes gets the same frame.
function destDimensions(corners) {
  const [tl, tr, br, bl] = corners;
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  return {
    width:  Math.max(dist(tl, tr), dist(bl, br)),
    height: Math.max(dist(tl, bl), dist(tr, br)),
  };
}

// ── Vision call, with Google's capacity refusal retried ──────────────────────
//
// On 1 Oct 2026 Vision answered `code 8: Resource has been exhausted (e.g. check quota)`
// to roughly half of all calls, from every project, billing account, credential, region
// and feature Tameside tried, with successes interleaved. It was Google's capacity, not
// our quota — which the message implies and which we first believed.
//
// Two things made it invisible here. The refusal arrives as a PER-IMAGE error inside a
// successful batchAnnotate response (`result.error`, no `fullTextAnnotation`), so the call
// does not throw — `runOCR` reported it as "No text detected in image", blaming the photo,
// and `autoRotate` silently skipped. And the client library's own retry covers only
// DEADLINE_EXCEEDED and UNAVAILABLE, and could not see a per-image error anyway.
//
// So code 8 is retried here, in either shape. Delays total 7s per call and a card makes
// two calls; Firebase Hosting cuts requests at 60s (CLAUDE.md 1bc) and an analysis takes
// 2–7s, so the worst case still fits. Any other per-image error is NOT retried — a bad
// image stays bad — and is named rather than passed off as "no text".

const RESOURCE_EXHAUSTED = 8;
const VISION_RETRY_DELAYS_MS = [1000, 2000, 4000];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function visionBusyError(detail) {
  const err = new Error(
    "Google's card reader is busy right now, so it could not read this scorecard. " +
    'Try the photo again in a minute, or carry on and fill the form in yourself — you ' +
    'can still attach the photo at the end.'
  );
  // 503 rather than the 5xx catch-all: the controller passes this message through and
  // does not report it as an exception. It is Google's condition, not a fault of ours,
  // and reporting it as one is how a Sentry project stops being read.
  err.status = 503;
  err.visionBusy = true;
  err.detail = `Vision refused ${VISION_RETRY_DELAYS_MS.length + 1} times: ${detail}`;
  return err;
}

async function detectText(imageBuffer, delays = VISION_RETRY_DELAYS_MS) {
  for (let attempt = 0; ; attempt++) {
    let result, code, message;
    try {
      [result] = await visionClient.documentTextDetection(imageBuffer);
      code = result && result.error && result.error.code;
      message = code && result.error.message;
    } catch (err) {
      // The same refusal can also come back as a whole-call gRPC error.
      if (err.code !== RESOURCE_EXHAUSTED) throw err;
      code = err.code;
      message = err.details || err.message;
    }

    if (!code) return result;
    if (code !== RESOURCE_EXHAUSTED) {
      throw new Error(`Vision could not process the image (code ${code}): ${message}`);
    }
    if (attempt >= delays.length) throw visionBusyError(message);
    log.warn(`[ocr] Vision busy (code 8), retry ${attempt + 1} of ${delays.length}`);
    await sleep(delays[attempt]);
  }
}

// ── Auto-rotate ───────────────────────────────────────────────────────────────

async function autoRotate(imageBuffer) {
  try {
    const result = await detectText(imageBuffer);
    if (!result.fullTextAnnotation) return imageBuffer;
    let total = 0, count = 0;
    result.fullTextAnnotation.pages[0].blocks.forEach(block => {
      const v = block.boundingBox.vertices;
      if (v.length < 2) return;
      let angle = Math.atan2(v[1].y - v[0].y, v[1].x - v[0].x) * (180 / Math.PI);
      while (angle > 180) angle -= 360;
      while (angle < -180) angle += 360;
      total += angle; count++;
    });
    if (count === 0) return imageBuffer;
    const avg = total / count;
    if (Math.abs(avg) > 1)
      return sharp(imageBuffer).rotate(-avg, { background: { r: 255, g: 255, b: 255 } }).toBuffer();
    return imageBuffer;
  } catch (err) {
    // Rotation is optional, so anything else still falls through to an unrotated read.
    // A busy Vision is not: it has just refused this card four times, and spending
    // another 7s of the request on runOCR's identical call only delays the same answer.
    if (err.visionBusy) throw err;
    return imageBuffer;
  }
}

// ── OCR ───────────────────────────────────────────────────────────────────────

async function runOCR(imageBuffer) {
  // `.jpeg()` matters, and not for looks.
  //
  // sharp's `.toBuffer()` keeps the INPUT format, and greyscale png barely compresses: a
  // real 13.5MB png scorecard came out at 11.8MB, so almost the whole file went to Vision.
  // Encoded as jpeg the same image is 2.6MB — 4.6x smaller — and since it has already been
  // greyscaled, normalised and sharpened *for OCR*, jpeg artefacts are irrelevant to text
  // detection. Without this the 25MB upload cap is only safe for jpeg inputs and quietly
  // unsafe for png, which would arrive near Vision's ~20MB ceiling.
  //
  // The fallback is the second half. A genuine 11.9MB scorecard in the bucket
  // (Parrswood C-Dome B.jpeg) makes sharp throw `VipsJpeg: Invalid SOS parameters for
  // sequential JPEG` — malformed, not large — and with no catch here that was a 500 on the
  // one endpoint whose job is to be helpful. Vision is more tolerant than libvips, so hand
  // it the original bytes and let it try.
  let enhanced;
  try {
    enhanced = await sharp(imageBuffer)
      .greyscale().normalize().sharpen()
      .linear(1.2, -(128 * 0.2))
      .jpeg({ quality: 90 })
      .toBuffer();
  } catch (err) {
    log.warn({ err }, '[ocr] enhance failed, sending the original to Vision');
    enhanced = imageBuffer;
  }

  const result = await detectText(enhanced);
  if (!result.fullTextAnnotation) throw new Error('No text detected in image');

  const meta = await sharp(enhanced).metadata();
  const textBlocks = [];
  result.fullTextAnnotation.pages[0].blocks.forEach(block => {
    block.paragraphs.forEach(para => {
      para.words.forEach(word => {
        const text = word.symbols.map(s => s.text).join('').trim();
        const v = word.boundingBox.vertices;
        if (!text) return;
        textBlocks.push({
          text,
          bounds: v,
          confidence: word.confidence || block.confidence || 0,
          centerX: (v[0].x + v[2].x) / 2,
          centerY: (v[0].y + v[2].y) / 2,
          width:   v[2].x - v[0].x,
          height:  v[2].y - v[0].y,
        });
      });
    });
  });
  return { textBlocks, imgW: meta.width, imgH: meta.height };
}

// ── Main export ───────────────────────────────────────────────────────────────
// Returns text blocks in perspective-corrected coordinate space, ready for
// region-based extraction without any image re-processing.

async function analyseImage(imageBuffer) {
  const rotated = await autoRotate(imageBuffer);
  const { textBlocks } = await runOCR(rotated);
  return locateCard(textBlocks);
}

const CANNOT_LINE_UP =
  'The reader could not line up this scorecard, so it cannot fill the form in for ' +
  'you. That usually means the photo is cropped or taken at an angle, or that the ' +
  'card is an older version of the form. Take a straight-on photo of the whole ' +
  'card and try again, or just carry on and fill the form in yourself — you can ' +
  'still attach the photo at the end.';

// Everything after the Vision call: the words read from the photo -> the words in the
// corrected frame, or a refusal. Pure, so the tests run it on synthetic words.
//
// A refusal is not a fault. It carries `status` so the route answers 4xx rather than 500:
// it once went out as a 500 with the raw detail as its message, and a captain who reads a
// list of missing words learns nothing except that the site is broken. `detail` is the
// log's half: the inlier count against the threshold, and the template words that fitted,
// so a refusal says whether the card was barely there or nearly made it.
function locateCard(textBlocks) {
  const card = recogniseCard(textBlocks);
  if (card) {
    const err = new Error(CARD_MESSAGES[card]);
    err.status = 422;
    err.detail = `Recognised card=${card}`;
    err.card = card;
    throw err;
  }

  const fit = fitTemplate(textBlocks);
  if (!fit.ok) {
    const err = new Error(CANNOT_LINE_UP);
    err.status = 422;
    err.detail = `Template fit: ${fit.inliers}/${TEMPLATE.length} inliers ` +
      `(need ${FIT.minInliers}); words: ${fit.words.join(', ') || 'none'}`;
    err.card = null;
    err.inliers = fit.inliers;
    throw err;
  }

  return rectify(textBlocks, fit.corners);
}

// The corrected frame is always CORRECTED_WIDTH pixels wide, whatever the photo (HARD-52).
//
// It used to be however many pixels the card happened to occupy in the photo: 400 to
// 5,649 px wide over the filed cards (median 1,993). The extractor's tolerances are pixel
// counts (rows merge within 25 px, header words within 40, +50 margins), so on a 480 px
// WhatsApp image the 18 score rows fell ~18 px apart, merged in pairs, and 9 pairs came
// back with every row after the first wrong. 1500 was the best of a sweep from 1000 to
// 3000 over the filed cards: scores right 11,215 -> 11,846, teams 709 -> 739
// (docs/scorecard-anchor-review-2026-12.md). The aspect ratio is the card's own.
const CORRECTED_WIDTH = 1500;

// Card corners in the photo (TL, TR, BR, BL) -> the text blocks in the corrected frame.
function rectify(textBlocks, corners) {
  const native = destDimensions(corners);
  const width  = CORRECTED_WIDTH;
  const height = Math.round(native.height * CORRECTED_WIDTH / native.width);

  const h = solveHomography(corners, [
    { x: 0,     y: 0      },
    { x: width, y: 0      },
    { x: width, y: height },
    { x: 0,     y: height },
  ]);

  return {
    textBlocks: transformBlocks(textBlocks, h),
    imageWidth: width,
    imageHeight: height,
  };
}

// locateCard, fitTemplate and rectify are exported for the tests: the geometry and the
// refusals are worth testing without a Vision call and a real photograph.
module.exports = {
  analyseImage, locateCard, fitTemplate, rectify, recogniseCard, normWord,
  CORRECTED_WIDTH, FIT, TEMPLATE,
  detectText, VISION_RETRY_DELAYS_MS,
};
