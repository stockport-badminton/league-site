-- A withdrawal now voids every fixture of the team's season, results included, so
-- Reinstate has to know what each one was before: complete, conceded, outstanding or
-- rearranging. "withdrawnFixtureStatus" maps fixture id -> that status, beside the
-- existing "withdrawnFixtures" list of ids (012).
--
-- Withdrawals made before this only voided unplayed fixtures and have no map; Reinstate
-- restores those to 'outstanding', which is what they were.
--
-- team_season gets it too: tools/season-archive.js refuses to archive a team column the
-- history table does not have (030).

ALTER TABLE team ADD COLUMN IF NOT EXISTS "withdrawnFixtureStatus" JSONB;
ALTER TABLE team_season ADD COLUMN IF NOT EXISTS "withdrawnFixtureStatus" JSONB;

-- team_at (030) reads both, and must list team_season's columns in order. CREATE OR
-- REPLACE can only add a column at the end, which is where the new one is in both.
CREATE OR REPLACE VIEW team_at WITH (security_invoker = true) AS
  SELECT season, id, name, starttime, endtime, "matchDay", venue, courtspace, club,
         division, rank, "divRank", penalties, section, handicap, draw, withdrawn,
         "withdrawnDivision", "withdrawnReason", "withdrawnFixtures", captain,
         "withdrawnFixtureStatus"
    FROM team_season
   WHERE season IS DISTINCT FROM (SELECT name FROM season WHERE "startDate" <= now()
                                   ORDER BY "startDate" DESC LIMIT 1)
  UNION ALL
  SELECT (SELECT name FROM season WHERE "startDate" <= now() ORDER BY "startDate" DESC LIMIT 1),
         id, name, starttime, endtime, "matchDay", venue, courtspace, club,
         division, rank, "divRank", penalties, section, handicap, draw, withdrawn,
         "withdrawnDivision", "withdrawnReason", "withdrawnFixtures", NULL::INTEGER,
         "withdrawnFixtureStatus"
    FROM team;
