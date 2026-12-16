# HARD-53: fit the scorecard from every printed word, not seven

**Severity:** medium, availability of the auto-fill (14% of genuine cards refused) · **Wave:**
in-season OK, but deploy on a quiet week and watch it · **Blocked by:** HARD-52 (same
function)
**Owns:** `controllers/cornerDetection.js` (anchors, corner construction, refusal message
detail), a new committed template constant (e.g. `controllers/scorecardTemplate.json`), a new
`tools/scorecard-template.js`, `__tests__/unit/corner-anchor-diagnostics.test.js`, and the
`findAnchors` paragraph of `docs/claude/storage.md`
**Source:** the anchor review of 16 Dec 2026, `docs/scorecard-anchor-review-2026-12.md`.
Harness and cache: `tools/scorecard-bench/` (read its README first).

## What is wrong

`analyseImage` builds the card's four corner lines from seven printed words (`DATE`,
`Signature`, `Stockport`, `League`, `WON BY`, `(Rule 18)`, `Please`) and refuses the photo
if **any one** is missing. Each word is read on 96–99% of cards, but all seven together on
only **447 of 520 genuine cards (86%)**, measured over every filed photo since 2024/25.

The two failures that were patched both had this shape: "Rufe 18" (914120c) and "Rule 13"
(1d95af2). Patching regexes does not scale. The 73 refusals in the corpus are:

| Cause | Cards |
|---|---|
| SIGNATURE alone: read, but above `yMin 0.6` (15), or read as `Eignature` / `ignature` | 21 |
| STOCKPORT + LEAGUE: title strip cropped or folded | 14 |
| RULE18 alone: `rue que`, `ROE`/`rufele`, `Wule`, or not read | 9 |
| WON BY + RULE18: a player's name written over WON BY | 7 |
| DATE: `ATE`, `TE`, `DAY`, `DONE` | 7 |
| Combinations of the above | 15 |

Fuzzy matching on the seven words was measured and is **worse**: 440 accepted. A fuzzy word
also matches the wrong thing and moves a corner.

## The fix

Use the template the corpus gives: **58 printed words** whose positions in the corrected
frame are stable across cards. Each is present on ≥91% of cards, with a median spread of
0.2–0.5% of the frame. Find the homography that puts the most of them in the right place,
and reject outliers.

1. **The template.** Promote `learnTemplate` from `tools/scorecard-bench/eval.js` into
   `tools/scorecard-template.js`. It reads `generated/blocks` and production's accepted
   cards, and writes a committed constant of `{ w, u, v }` triples: the normalised word, and
   its position as a fraction of today's corrected frame. The reference output is
   `tools/scorecard-bench/generated/template.json`. **Check that the constant holds printed
   words only**: no names, digits or handwriting. Today's list is title words, DATE,
   DIVISION, HOME/AWAY, HOME TEAM, COUPLES, POINTS, WON, BY, LADIES/GENTS/GENTLEMEN/MIXED,
   1ST/2ND/3RD, TOTALS, the signature line and the "Please register additional players
   below…" sentence. Drop the four `p > 1` rows at `v > 1` (HOME/AWAY TEAM, which repeat
   below the card) if they turn out to cause trouble; they did not in measurement.

   **Rebuilding it.** The learner's input, `generated/blocks`, is to be deleted once
   HARD-52–54 are done, so a later rebuild means re-running `fetch.js` (about 1,200 Vision
   calls, $1–2). Only a change to the printed card would call for one, and then the old
   cache is no use anyway. Note also that the learner takes "cards production accepts" as
   its input, which for a new print would be none: a rebuild for a new print has to start
   from cards accepted by a hand-picked subset of words, or from a small hand-labelled set.
   Say this in the script's header.
2. **The fit** (`ransac` in `eval.js` is the measured reference):
   - Pair every word on the card with every template entry carrying the **same normalised
     word** (`toUpperCase`, letters and digits only). Exact match: fuzzy adds nothing.
   - Repeat 1,500 times: draw 4 pairs with distinct words, distinct template points and
     points at least 0.08 apart. Solve the homography (least squares with Hartley
     normalisation, as `solveLS`), and count inliers within **0.02** of the frame, one card
     word per template point. Keep the best.
   - Refit on the inliers twice. Then fit the inverse (template → image) on the inliers and
     map the unit square's corners into the image.
   - **Seed the random generator from the input** (`eval.js` uses an LCG seeded on block
     count and pair count) so a photo always gives the same answer and tests are
     deterministic.
   - **Accept at ≥ 20 inliers.** About 8 ms a card.
3. **The rest of the reader is unchanged.** The four image-space corners go into the existing
   `solveHomography` → rectangle step (with HARD-52's fixed width), so `scorecardExtraction.js`
   sees the same frame it sees today.
4. **Run `recogniseCard` first, not only on failure.** The Monkhouse print shares the grid
   and fits **19–38** template words, so without this it would be accepted (73 of 75 in the
   corpus) and read, which Neil deliberately does not support. `recogniseCard` named all 130
   foreign cards in the corpus. The spreadsheet fits only 6–9 words, under the threshold,
   but name it first anyway.

   **Running it first is new exposure, now checked.** Until now it was consulted only after
   a refusal, so a genuine card was never at risk; the harness, too, only calls it on cards
   production refuses (`eval.js` `v0`). Re-checked 16 Dec over all 661 cached cards: it fires
   on exactly the 130 foreign cards, never on a card that reads `STOCKPORT`, and production
   has no player called Monkhouse. The risk left is a future player or team name (the
   comment above `CARD_MESSAGES` names it). So **name a card Monkhouse or Tameside only if
   `STOCKPORT` is not among its words**, and update that comment, which says the check runs
   only once the anchors are missing.
5. **Refusal detail.** `err.detail` becomes something like
   `Template fit: 14/58 inliers (need 20); words: STOCKPORT, LEAGUE, …`. The captain-facing
   message and the 422 status do not change. Update the paragraph in
   `docs/claude/storage.md` that quotes `findAnchors` diagnostics such as
   `outside[yMax=0.45]`.
6. **Remove** `CORNER_ANCHORS`, `REQUIRED_ANCHORS`, `findAnchors`, `describeMissing` and
   the RULE18 regex history once nothing uses them. The comments' history (the 16 Sep DATE
   band, Rufe, Rule 13) can collapse into one sentence pointing at this package.

## Numbers to reproduce (genuine cards, out of 520)

| | Accepted | Scores right | Players right | Teams right |
|---|---|---|---|---|
| Production today | 447 | 11,215 | 4,881 | 709 |
| Template fit ≥ 20 | **517** | 12,639 | 5,546 | 784 |
| Template fit ≥ 20 + HARD-52 | **517** | **13,581** | **5,546** | **828** |

- **Thresholds 8 / 12 / 16 / 20** accept 519 / 519 / 518 / 517 genuine cards. At 20 the
  three refused are 2508 (7 inliers) and 1941/1942 (14–16, partial shots of a folded card
  with nothing readable below the header). Refusing them is right.
- **No regression where production works.** On all 447 cards production accepts, it still
  accepts, and with any one of the seven old anchor words deleted from the card it still
  accepts all 447. Where both accept, the worst corner moves a median 0.9% of card width
  (p90 2.3%). Correct scores go +33 natively and +108 at 1500 px; wrong scores go 3,074 →
  3,063.
- **The 70 newly accepted cards** are the hard photos: 1,391 scores right, 545 wrong, 584
  blank. Captains review the form, and today these cards get nothing.
- **By season:** 2026/27 67 → 72 of 73, 2025/26 197 → 221 of 221, 2024/25 181 → 222 of 224.

## Tests that fail without it

Synthetic cards built from the template positions, never real blocks:

- **A card with `Signature` read as `Eignature`** (or with STOCKPORT and LEAGUE removed) is
  accepted, and its corrected word positions land within tolerance. This fails on today's
  code.
- A **perspective-warped** synthetic card (apply a known homography) is rectified back to
  template positions.
- **Fewer than 20 template words** → 422 with the inlier count in `detail`.
- **Monkhouse words plus the grid** → the Monkhouse message, before any fit.
- The same input twice gives identical corners (determinism).
- **The old fixes keep their guards.** Deleting `findAnchors` deletes the tests for
  "Rufe 18" (914120c) and "Rule 13" (1d95af2). Carry each over as a synthetic card with
  that misread (and one with `Eignature`) that the template fit still accepts.
- **A Stockport card with a player called Monkhouse** is read, not refused.

## Verify

- In the harness, point `eval.js` at the new module for "after" and keep today's
  `cd_copy.js` as "before" (README). Reproduce the table above.
- After deploy, check over the first two match weeks:
  - `Scorecard analysed` log lines;
  - the `scorecards/failed-analysis/` prefix (objects expire in 14 days, so look inside that
    window);
  - any refusal's `detail`, for its inlier count.

## Out of scope

- Fuzzy word matching (measured: no gain, and it lowers the foreign-card margin: at 8
  inliers fuzzy lets 116 foreign cards through, against 82 exact).
- The extractor's own anchor lookups (HARD-54).
- Detecting the table border from pixels. Not measured, and not wanted: it needs pixel
  processing the pipeline avoids, and it is weakest on the crumpled and compressed photos
  that fail now.
- Messer scorecards: a different template.
- Score reading: Neil's call of 1 Oct 2026.
