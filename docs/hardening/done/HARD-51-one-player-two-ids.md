# HARD-51 — one player, two ids

**Severity:** low, data (no page is wrong; ratings lose old evidence) · **Wave:** A, off-season
preferred · **Blocked by:** nothing
**Owns:** a gitignored `scripts/hard51-merge-player-ids.js`; nothing in the app
**Source:** 5 Dec 2026, while finding out why Alice Cooper was missing from the team-strength
page's Linked players tab (`20f5735`).

> **Closed 21 Dec 2026 without a merge: there was nothing to merge.** See *Outcome* at the
> foot. The premise below ("ratings lose old evidence") turned out to be false.

## What it looks like

56 names in `player_at` belong to more than one player id. Nearly all follow one pattern:
an **old id that ends in 2021/22 and a new one that starts in 2022/23 or later**. The
player re-registered after the COVID break and was given a fresh row. Alice Cooper is 778
(2018/19–2021/22) and 1990 (2022/23 onwards); Lucy Currie, Paul Taylor (three ids), Rhys
Coates, Nicole Kelly and about 45 others are the same.

To list them (lower-cased, whitespace-collapsed names, the same rule as `normName`):

```sql
WITH n AS (SELECT DISTINCT lower(regexp_replace(trim(first_name)||' '||trim(family_name),'\s+',' ','g')) k,
                           id, gender, season FROM player_at)
SELECT k, id, array_agg(DISTINCT gender) g, min(season), max(season)
FROM n WHERE k IN (SELECT k FROM n GROUP BY k HAVING count(DISTINCT id) > 1)
GROUP BY k, id ORDER BY k, min(season);
```

## What it costs today

- **The cross-league linker no longer suffers.** Since `20f5735` it links a Tameside or
  Manchester game to the id registered under the name *in that game's season*, so both ids
  get the right games. Nothing here is needed for linking.
- **Ratings lose old Stockport evidence.** The team-strength fit and the ELO treat 778 and
  1990 as two people, so Alice's games before 2022 count for nobody she is today. That
  matters most for the first season or two after re-registering, when the new id starts
  from the division average.
- **Player history pages split.** A player's career pages and stats stop at 2021/22 on one
  id and start at 2022/23 on the other.

## Why it is not a one-line UPDATE

- **Old ids are not identities.** Archive ids were reused: id 116 is John Paul in 2018/19
  and Ellie Harper from 2019/20 (cf. HARD-39 for teams). A merge must move an id **only
  within the seasons it belonged to that person**, never wholesale.
- **Some pairs overlap in a season.** Leanne Turner (763, 764) both appear in 2018/19;
  Shantanu Gupta (2079 F, 2080 M) and Jane Dixon (2028 F, 2029 M) are each registered twice
  in the same seasons with different genders. These are either data-entry slips or two
  people (e.g. relatives), and need a human answer, not a script's.
- **Placeholders share names on purpose.** `no player` (0, 1) and `test player` (680–684)
  are excluded.
- **Not proven to be one person.** Same name, same gender and non-overlapping seasons is
  strong evidence, not proof. Neil confirms the list before anything is written.

## What a merge touches (inventory to re-check before writing)

Within the old id's seasons only, old → new:

- `game`: `homePlayer1/2`, `awayPlayer1/2` and their `…Start` / `…End` columns, for
  fixtures dated inside those seasons.
- The season snapshots: `player_season` / the `player20xxyyyy` archive tables behind
  `player_at`. Check first that the new id has no row in those seasons.
- `strength_week_player` (or simply let the nightly run and a forced weekly-snapshot
  refresh rebuild it).
- `player.rating` and anything else derived: re-run the ELO backfill
  (`project-player-stats-elo`; `elo-snapshot.js save` first, `compare` after) rather than
  patching values.
- Search for anything else holding a player id before starting: `live_scorecard.players`
  (JSON), `registration_request.candidates`, `club_registration`, push subscriptions.

## Plan

1. Produce the candidate list (query above), excluding placeholders and same-season
   overlaps; show Neil the overlaps separately.
2. Script per CLAUDE.md: dry by default, `--apply` to write, each UPDATE guarded by
   `id = old AND season/date within the old id's seasons`, all in one transaction, and it
   ends by re-reading the moved rows.
3. Run against the local database first; check a merged player's history page and
   `/admin/team-strength` compare page.
4. Production: ELO snapshot, apply, ELO backfill, team-strength run with
   `refreshWeeks` forced, compare.

## Acceptance

- The query above returns only the placeholders and the overlaps Neil decided to keep.
- A merged player's history page shows every season on one id.
- The ELO comparison shows only merged players' ratings moving.

## Outcome (21 Dec 2026): closed, no merge

Measured on production before writing anything:

- **The old ids carry no evidence.** None of the 47 clean pairs' old ids (same name, same
  gender, no shared season, old id ending 2021/22) appears in a single `game` row in any
  season, nor in `fixture`, `scorecardstore`, `messer_scorecard` or
  `strength_week_player`. Their only trace is 115 registration rows in `player_season`.
  These were people registered before COVID who did not play; their rows were cleared and
  they were given fresh ones on returning. Merging would move registration snapshots and
  change no rating, no team-strength figure and no page (`/playerStats/:id` is built
  from games).
- **The inventory above has a trap.** `game`'s `…Start` / `…End` columns are **ELO
  ratings, not player ids**. Ratings like 1845 or 1870 are also real player ids, so a
  script that re-pointed them as listed would have rewritten rating values on 882 games.
- **The nine others, none a merge:** Jon Paul (250) and Leanne Turner → Richardson (763)
  are one id each and only matched because of a name change; Elle Angus 840, Ellie Harper
  839 and Leanne Turner 764 are unplayed duplicate registrations from 2018–22, left as
  history; id 116 was a "John Paul" in 2018/19 before becoming Ellie Harper (already sorted
  by HARD-39); the two current Paul Taylors (1958, 2041) both play and are two people; `no
  player` and `test player` are placeholders.
- **Two wrong-gender registrations removed, at Neil's call:** 2028 Jane Dixon (Male; 2029
  Female kept) and 2079 Shantanu Gupta (Female; 2080 Male, Syddal Park B, kept). Both were
  No Team, with no contact details, no flags and no references anywhere. Removed with
  their 7 `player_season` rows by the gitignored `scripts/remove-wrong-gender-registrations.js`
  (dry by default, guards repeated in the `WHERE`, one transaction, re-read after commit).
  `--check all` was 1 of 19 before and after (the same outstanding fixture). The candidate query
  now returns 54 names, from 56.
- The legacy `player20xxyyyy` tables were left alone: nothing reads them since REARCH-02.

**Acceptance, as written, is not met and is not going to be:** the query still returns the
47 pairs. Meeting it would mean moving 115 registration rows for no visible difference.
