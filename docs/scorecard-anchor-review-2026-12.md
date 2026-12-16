# Scorecard reader: anchoring and perspective review (16 Dec 2026)

Research only. Nothing in production has changed. The question was whether the seven-anchor
corner construction in `controllers/cornerDetection.js` is robust, or whether there is a
better way to anchor the card and correct its perspective.

**Short answer: it is not robust, and there is a better way that is measured and cheap.**
Fit the homography from every printed word found on the card (58 template positions) and
reject outliers (RANSAC), in place of exactly seven words that must all be read. Also fix
the corrected frame at 1500 px wide. Together these take acceptance of genuine cards from
**86% to 99.4%**, and the number of correctly read scores from **11,215 to 13,581 (+21%)**,
with no extra wrong values on the cards accepted today.

## How it was measured

- Corpus: every filed draft with a photo from 2024/25 onwards (661), plus the two refused
  WhatsApp photos of 13 Dec. 650 OCR'd. The other 11 were 4 keys missing from the bucket,
  4 Vision "Bad image data" and 3 malformed jpegs.
- Each photo went through the reader's own `autoRotate` + `runOCR` with Vision responses
  cached by image hash (1,208 live calls, billed to `stockport-badminton-map`). An offline
  copy of the rest of `analyseImage` was checked identical to the real function on 25
  sampled cards. Every variant then ran offline against the same word positions.
- Ground truth is what was filed: 36 scores, 12 player slots and 2 teams per card. Players
  are matched with the controller's own `playerScore` against that side's six filed
  players; teams with `cleanTeamText` + `teamSimilarity` against all live teams. Scores
  are compared cell by cell, as in the Sep 2026 benchmark.
- The word template is learned from the cards production already accepts, with 2-fold
  cross-validation (learned on even draft ids, tested on odd, and the reverse), so no card
  is scored against a template it helped build.
- 130 cards are the Monkhouse print (75) or the old spreadsheet (55). `recogniseCard` names
  every one of them, and they are left out of the accuracy figures.

## 1. Tameside's approach

Tameside did not copy the homography. `utils/scorecardExtraction.js` there:

- **requires three header words** (`Events`, `Points`, `Games`, with `Paints` accepted as
  a known misread). If any is missing it refuses, saying "hand-drawn sheet" or "not our
  card" based on `PRINTED_WORDS`. That list was measured over 313 uploads.
- **uses the nine printed event labels as row anchors and manages with fewer.** Fewer than
  9 gives a warning and extraction carries on; fewer than 2 refuses. 277 of 284 cards had
  all nine.
- **handles orientation by trying the four 90° rotations** of the word coordinates, scored
  by header geometry. Skew is absorbed by placing everything relative to the anchors, plus
  one fitted vertical offset per card for the score lines. That offset was the corpus work
  (273 filed cards: games right 63% → 74%).
- **caches the raw Vision response in S3** (`scorecard-ocr-cache/<key>.vision.json`), so a
  photo is OCR'd once, ever.

The lesson for us is the **redundancy**, not the word list: many anchors, carry on
without a missing one, and refuse only when the structure is gone. Ours is the opposite.
All seven words must be read, and each one defines a corner line, so a single misread
loses the whole card.

## 2. The seven anchors, word by word

Over the 520 cards that are not a foreign print:

| Anchor | Read anywhere | Read inside its search area | Cards where it alone, or with others, caused a refusal |
|---|---|---|---|
| PLEASE | 517 | 517 | 3 |
| DATE | 513 | 513 | 7 |
| WON BY | 509 | 504 | 16 |
| LEAGUE | 504 | 498 | 22 |
| SIGNATURE | 503 | **488** | **32** |
| STOCKPORT | 501 | 496 | 24 |
| RULE18 | 500 | 500 | 20 |

Production accepts **447 of 520 (86.0%)**. Each anchor is read 96–99% of the time, but
all seven together only 86%.

Not every refusal is one misread. The 73 refusals break down as:

- **SIGNATURE alone (21).** In 15 the word was read but sat above `yMin 0.6`, on cards
  photographed with a lot of margin. In the rest it was read as `Eignature` / `ignature` /
  `gnature`, or not at all.
- **STOCKPORT + LEAGUE (14).** The title strip is cropped or folded off.
- **RULE18 (9) and WON BY + RULE18 (7).** `(Rule 18)` read as `rue que`, `ROE`/`rufele`,
  `Wule`, or not at all. WON BY lost because a player's name is written over it (`WON Wood
  BEN`, `WON ROB of`).
- **DATE (7).** Read as `ATE`, `TE`, `DAY`, `DONE`, `MATER`.
- The remaining refusals are combinations of these. Most cards here were filed by hand
  before or despite the reader.

Fuzzy matching on the same seven words (an edit distance of 1, or 2 for longer words)
**accepts fewer, 440**. Letting a word vary also lets it match the wrong thing, which
moves a corner. That is the same whack-a-mole as the `Rufe` and `Rule 13` regex changes.

## 3. Variants measured

"Accepted" counts genuine (not foreign) cards out of 520. Correct-field counts are
summed over all accepted filed cards.

| Variant | Accepted | Scores right | Players right | Teams right |
|---|---|---|---|---|
| Production today | 447 (86.0%) | 11,215 | 4,881 | 709 |
| Production + 1500 px frame | 447 | 11,846 | 4,881 | 739 |
| Fuzzy seven anchors | 440 | 11,084 | 4,767 | 689 |
| **Template RANSAC, ≥20 inliers** | **517 (99.4%)** | 12,639 | 5,546 | 784 |
| **Template RANSAC ≥20 + 1500 px frame** | **517** | **13,581** | **5,546** | **828** |
| Template RANSAC + fuzzy text | 517 | 13,561 | 5,546 | 828 |

### Template RANSAC

- **The template is 58 printed words** in the corrected frame: title, DATE, DIVISION,
  HOME/AWAY, HOME TEAM, COUPLES, POINTS, WON BY, every LADIES/GENTS/MIXED/1ST/2ND/3RD,
  TOTALS, the signature line and the "Please register…" sentence. Every word is present on
  ≥91% of cards, with a median positional spread of 0.2–0.5% of the frame.
- **Fit.** Random sets of 4 word matches are fitted, the homography with the most
  consistent matches (within 2% of the frame) wins, and it is refitted by least squares.
  Repeated words (six LADIES) need no special handling.
- **The rest of the reader is unchanged.** The fitted homography gives the same four frame
  corners that `cornersFromAnchors` produces today, and the existing `solveHomography` →
  rectangle step continues from there.
- **Cost: 8 ms a card.** No new dependencies and no extra Vision call.
- **Where both accept, they agree.** The worst corner differs from production by a median
  0.9% of card width (p90 2.3%). On the 445 of them
  that have a filed draft to grade against (the two refused photos of 13 Dec have none)
  there are 33 more correct scores,
  1 more player and 11 fewer wrong scores.
- **No single word matters any more.** Remove any one production anchor word from the
  template and all 447 cards production accepts are still accepted, every time.
- **Still refused (3).** 2508 has only 7 inliers, and 1941/1942 are partial shots of a
  folded card with 14–16 inliers and nothing readable below the header. The threshold of 20
  refuses all three, which is right.

### What the newly accepted cards are worth

The 70 extra cards are the harder photos. Their scores come back 1,391 right, 545 wrong and
584 blank, and their players and teams mostly right. That is worse per card than the cards
accepted today (11,248 right / 3,063 wrong / 1,709 blank), but every captain reviews the
form, and today those cards get nothing at all.

**Seven of them read 0/36 scores** (2204, 2205, 2266, 1882, 1883, 1889, 1924, all 2024/25,
missing WON BY + RULE18) but 6–12 players and both teams. On these cards the points column
is found from WON BY, which `scorecardExtraction.js` still looks up for itself, so those
scores come back blank, not wrong. Placing the extractor's regions from the template too
would fix this, but it is a separate step.

### The 1500 px frame

The extractor's tolerances are pixel counts: rows merge within 25 px, header words within
40 px, plus `+50` margins. The corrected frame is however many pixels the card occupies,
anywhere from 400 to 5,649 px wide (median 1,993). On a 480×640 WhatsApp image two game
rows fall inside 25 px and merge, so only 9 score pairs come back (cards 2441, 2437, 2419).
Scaling the destination rectangle to a fixed width fixes this. The sweep for production:

| Frame width | native | 1000 | **1500** | 2000 | 2500 | 3000 |
|---|---|---|---|---|---|---|
| Scores right | 70.0% | 73.5% | **74.5%** | 72.7% | 71.1% | 69.6% |
| Teams right | 81.9% | 85.2% | **85.6%** | 84.9% | 82.6% | 80.7% |
| Cards under 12/36 | 33 | 27 | **17** | 19 | 24 | 25 |

(Measured on the first ~400 cards. The full-corpus 1500 px figure is in the table above.)
Players do not move, because slots are placed by the LADIES→GENTLEMEN pitch, which does
not depend on scale. This is a one-line change in `analyseImage` and is worth doing
whatever is decided about anchoring.

### Foreign cards: keep `recogniseCard`, and run it first

The Monkhouse print shares the grid, so it fits **19–38 template words** and would be
accepted (73 of 75) and read. Today it is refused only because STOCKPORT/LEAGUE/RULE18
are missing. Under RANSAC, `recogniseCard` must run **before** the geometry, not only
after a failure. It named all 130 foreign cards in this corpus. The spreadsheet fits 6–9
words, well under 20. A future unknown format is caught by the threshold only if it shares
little of our printed text, so the named-card list remains the guard.

### Table-border detection

Not measured, and not recommended. It needs pixel work (edge detection and a Hough or
line fit on raw pixels from `sharp`) that the pipeline has avoided by design. It is
weakest exactly where we fail: crumpled, torn, WhatsApp-compressed photos. The text
already gives up to 58 correspondences a card, and the remaining refusals are photos of
part of a card, which no border finder fixes.

### Season by season (genuine cards accepted, production → RANSAC ≥20)

| Season | Production | RANSAC ≥20 |
|---|---|---|
| 2026/27 | 67 / 73 | 72 / 73 |
| 2025/26 | 197 / 221 | 221 / 221 |
| 2024/25 | 181 / 224 | 222 / 224 |
| 13 Dec failures | 2 / 2 (since 1d95af2) | 2 / 2 |

## Recommendation

1. **Fix the corrected frame at 1500 px wide.** One line, independent of everything else:
   scores +631 and teams +30 on the cards accepted today, with no change to acceptance.
2. **Replace the seven-anchor quad with a template fit.** Check in the 58-word template
   as a constant, generated by a `tools/` script from filed cards so it can be rebuilt
   if the print changes. Fit with RANSAC, use exact word matches, and accept at ≥20
   inliers. Call `recogniseCard` first. The refusal log becomes `inliers=N/58` plus the
   words found, which is more useful than a list of seven names. The `findAnchors` unit
   tests and the `describeMissing` diagnostics change with it.
3. **Do not do fuzzy matching**, of the seven anchors or of the template. It adds nothing
   measurable and lowers the foreign-card margin. The existing `RULE18` regex tolerances
   become unnecessary.
4. **Later:** place the extractor's own regions (HOME TEAM, COUPLES, POINTS, WON BY,
   TOTALS) from the same template. That recovers the seven 0/36 cards, and it is where
   any remaining geometry loss is.

Together, 1 and 2 against today, on the same 520 cards: acceptance 447 → 517, scores right
11,215 → 13,581, players right 4,881 → 5,546, teams right 709 → 828.

## Reproducing

The harness is in `tools/scorecard-bench/` (its README explains each script), with the
Vision cache in its gitignored `generated/` folder. **The cache holds player names and is
to be deleted** once HARD-52–54 are done. With it, re-running costs nothing; without it, a
re-run takes about 1,200 Vision calls.

The packages that came from this review are HARD-52 (fixed frame width), HARD-53 (template
fit) and HARD-54 (extractor regions) in `docs/hardening/`.
