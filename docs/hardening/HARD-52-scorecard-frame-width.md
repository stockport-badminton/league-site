# HARD-52: the corrected scorecard frame has no fixed size

**Severity:** medium, accuracy (captain-facing, every photo upload) · **Wave:** in-season OK,
small · **Blocked by:** nothing
**Owns:** `controllers/cornerDetection.js`, the destination-rectangle step at the end of
`analyseImage` only
**Source:** the anchor review of 16 Dec 2026, `docs/scorecard-anchor-review-2026-12.md`. The
harness and cache are in `tools/scorecard-bench/` (read its README first).

## What is wrong

`analyseImage` maps the card onto a rectangle whose size is **however many pixels the card
happened to occupy in the photo**: `destDimensions(corners)`, anywhere from 400 to 5,649 px
wide (median 1,993) over 447 accepted cards.

`controllers/scorecardExtraction.js` then works in that frame with **fixed pixel
tolerances**:

- `ROW_THRESHOLD = 25` (score rows)
- `LINE_THRESHOLD = 30` (player rows)
- `Y_TOL = 40` (header)
- `+ 50` margins on the team and points regions

On a 480×640 WhatsApp image, two game rows are less than 25 px apart and merge, so 9 score
pairs come back instead of 18 and everything after the first row is wrong. Drafts 2441,
2437 and 2419 read 5–7 of 36 scores for this reason alone. On a 5,000 px photo the same
tolerances are too tight.

## The fix

Scale the destination rectangle to a fixed width and keep the aspect ratio. In the harness
that is `finish()` in `tools/scorecard-bench/eval.js`:

```js
let { width, height } = destDimensions(corners);
height = Math.round(height * CORRECTED_WIDTH / width);
width = CORRECTED_WIDTH;              // 1500
```

**Why 1500.** Sweep on production anchors, first ~400 cards:

| Width | native | 1000 | **1500** | 2000 | 2500 | 3000 |
|---|---|---|---|---|---|---|
| Scores right | 70.0% | 73.5% | **74.5%** | 72.7% | 71.1% | 69.6% |
| Teams right | 81.9% | 85.2% | **85.6%** | 84.9% | 82.6% | 80.7% |
| Cards under 12/36 | 33 | 27 | **17** | 19 | 24 | 25 |

**Full corpus** (the 447 cards production accepts): scores right 11,215 → **11,846**, teams
right 709 → **739**. Players are unchanged at 4,881, because slots are placed by the
LADIES→GENTLEMEN pitch, which does not depend on scale. Acceptance is unchanged, since this
happens after the anchors are found.

## Test that fails without it

`analyseImage` calls Vision, so pull its tail out into a pure function, for example
`rectify(textBlocks, corners)`, and export it. Two good tests:

1. Synthetic blocks for one card at scale ×1 and at ×0.25 give the **same**
   `imageWidth`/`imageHeight`, and the same `extractScorecardData` output.
2. A small (480 px) synthetic card whose 18 score rows are about 20 px apart gives 18
   `pointsPairs`, not 9.

Use synthetic words, not a real card's blocks: real blocks carry player names and
handwriting. Stash the fix and confirm the tests fail.

## Verify

- Regenerate `tools/scorecard-bench/cd_copy.js` (README), then `node run.js --prod` from the
  harness. `prod` should now show 11,846 / 4,881 / 739, matching today's
  `CANON_W=1500 node run.js --prod`.
- `node verify.js --prod` should still say 25 identical: the cache is unaffected, because
  nothing before the anchors changes.
- After deploy, a captain's photo still auto-fills (check a `Scorecard analysed` log line
  with `players` > 0).

## Out of scope

- The anchor method itself (HARD-53).
- Making the extractor's tolerances relative instead. A fixed frame achieves the same and
  touches one line.
- Score reading generally: Neil's call of 1 Oct 2026 stands.
