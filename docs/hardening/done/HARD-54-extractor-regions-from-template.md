# HARD-54: place the extractor's regions from the template

**Severity:** low, accuracy (scores blank on a few accepted cards) · **Wave:** in-season OK ·
**Blocked by:** HARD-53
**Owns:** `controllers/scorecardExtraction.js`, `ScorecardTemplate.findAnchors` and
`defineRegions` only
**Source:** the anchor review of 16 Dec 2026, `docs/scorecard-anchor-review-2026-12.md`.
Harness: `tools/scorecard-bench/`.

## What is wrong

Once the card is rectified, `scorecardExtraction.js` **finds its labels again by text**:
DATE, DIVISION, HOME, AWAY, HOME TEAM, AWAY TEAM, COUPLES, POINTS, WON BY, TOTALS. A
region whose label was not read is not built:

- no `WON_BY` → no points column → **no scores at all**;
- no `TOTALS` → the away region falls back to `H * 0.85`;
- and so on.

After HARD-53 the card's frame is known from up to 58 words, so a label that was not read
still has a known position. Seven cards accepted under HARD-53 read **0 of 36 scores** for
this reason while reading 6–12 players and both teams correctly: 2204, 2205, 2266, 1882,
1883, 1889 and 1924. All are from 2024/25, all had WON BY lost to handwriting written over
it, and their scores come back **blank, not wrong**. Other cards may be partly affected
(a missing TOTALS or COUPLES). This has not been measured.

## The fix

When a label is not found by text, put it at its template position (in HARD-53's
constant, converted to the corrected frame's pixels) and build the region from that. Prefer
the read position when there is one: it carries the card's own small print offsets.

## Measure before deciding

This package is a hypothesis with one measured symptom. First, in the harness, count over
the cards HARD-53 accepts how often each extractor label is missing, and what the
template-position fallback does to scores, players and teams. Ship it only if it helps
overall, not just on the seven cards. Report the before and after in the same form as
HARD-53.

## Test that fails without it

A synthetic rectified card with `WON` and `BY` removed still yields its score pairs.

## Out of scope

- Score reading itself: row shifts, misread digits (Neil's call of 1 Oct 2026).
- The pixel tolerances (HARD-52 fixed the frame instead).
