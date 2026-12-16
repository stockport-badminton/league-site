# Scorecard reader benchmark (research harness)

Re-runs the photo reader over filed drafts and grades it against what captains filed.
Written 15–16 Dec 2026 for the anchor review (`docs/scorecard-anchor-review-2026-12.md`)
and used by HARD-52/53/54. **Not yet a tool**: these are research scripts, kept so the
packages can be measured with the same harness that produced their numbers.

## What is here

| File | What it does |
|---|---|
| `fetch.js --prod [--limit N]` | Filed drafts with a photo since 2024-08-01, plus the two refused photos of 13 Dec → S3 → the reader's `autoRotate` + `runOCR`. **The only script that calls Vision**, and only for an image not already cached. Writes `generated/truth.json` and `generated/blocks/<draftId>.json` |
| `eval.js` | Library: the old seven-anchor reader (`v0`), fuzzy anchors (`v1`), template learner, the reference RANSAC fit, `after` (today's real `locateCard`), and `grade()` against a filed draft |
| `run.js --prod` | The full report. Since HARD-52, `finish()` calls the reader's own `rectify` (1500 px frame); set `CANON_W=<px>` to override the width for a sweep |
| `canon.js`, `season.js` | Frame-width sweep; acceptance by season |
| `after53.js --prod` | HARD-53's before-and-after: `v0` against today's reader, right/wrong/blank scores, cards lost, the refusals, any-one-anchor-removed, determinism, inlier spread |
| `measure54.js --prod` | HARD-54's before-and-after: the extractor finding labels by text only (`ex_before.js`) against today's, which places an unread label; label boxes learned two-fold. Prints the boxes for `LABEL_BOXES` |
| `ex_before.js` | **A frozen copy of `controllers/scorecardExtraction.js` from before HARD-54**, exporting `ScorecardTemplate`. Do not regenerate it |
| `simulate-upload.js --prod [--every N]` | Stored photos and documents through the real `analyse_scorecard` handler, in-process: statuses, refusal messages, teams, score rows and player fields from the response. Vision from the cache; the photo store and Sentry stubbed; the database only read |
| `verify.js --prod` | Checks that the harness's `after` (cached words → today's `locateCard`) matches the real `analyseImage` on 25 stored photos (cache only, refuses a live call) |
| `dig*.js` | One-off investigations from the review |
| `cd_before.js` | **A frozen copy of `controllers/cornerDetection.js` from before HARD-53** (seven anchors, HARD-52's 1500 px frame), with extra exports. `v0` runs on it, and `fetch.js` uses its `autoRotate` + `runOCR`, which HARD-53 left unchanged. Do not regenerate it |

`--prod` is there because `tools/lib/loadEnv` needs it: the scripts read production drafts
and the bucket. Nothing writes, and the database is only touched by `fetch.js` (one SELECT).

## The cache: `generated/` (gitignored)

- `generated/vision/<sha1>.json` holds the raw Vision response for each image sent (1,208 calls,
  about 320 MB in all). The key is the hash of the exact bytes sent, so it stays valid only
  while `runOCR`'s sharp preprocessing and `autoRotate` are unchanged. Change those and
  everything is a cache miss, and a re-fetch costs about 1,200 Vision calls (free tier is
  1,000 a month, so about $1–2).
- `generated/blocks/<id>.json` holds the word positions straight out of `runOCR`, before any
  anchoring. This is what every variant runs from, offline.
- `generated/truth.json` holds the filed drafts: scores, player ids **and player names**,
  team names.
- `generated/report_native.txt` and `generated/report_1500.txt` are the review's own output.

**The whole `generated/` directory holds player names and handwriting. Delete it when
HARD-52–54 are done.** Neil has asked for it to be kept until then.

## Before and after

`v0` is the reader before HARD-53, frozen in `cd_before.js`; `after` is
`controllers/cornerDetection.js` as it is now, required directly, so there is no copy to
keep in step. A later change to the reader is measured by `after53.js` (or a copy of it)
against `v0`, or against a fresh frozen copy if the change is to be compared with today.
If `autoRotate` or `runOCR` change, the Vision cache no longer applies: see above.

## How a card is graded (`grade()` in `eval.js`)

- **Scores:** the 36 cells of `pointsPairs`, in order, against `Game1..18 home/away`, compared as
  integers. A blank is not right.
- **Players:** each of the 12 slots read by `extractPlayerSlots` is matched with the
  controller's own `playerScore` against that side's six filed players (threshold 0.5). A
  slot is right if it picks the filed player for that slot. Cards with no slot labels
  score 0 here, the same for every variant.
- **Teams:** `cleanTeamText` + `teamSimilarity` against every live team (≥ 0.5). A team is right if
  it picks the filed team.
- Foreign prints (`recogniseCard` → monkhouse / spreadsheet) are left out of accuracy.
- The template is learned from the cards production accepts. `run.js` uses two folds,
  learning on even draft ids and testing on odd, and the reverse.
