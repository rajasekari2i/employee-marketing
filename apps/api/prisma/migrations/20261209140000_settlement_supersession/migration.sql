-- 013-salary-advances, follow-up: make a settlement supersedable.
--
-- THE BUG THIS FIXES. A salary run is versioned — finalising v2 of a month
-- restates it and v1 stays readable (FR-030, BR-24). Recovery was written
-- per run with no relationship between versions, so the two versions'
-- recoveries SUMMED instead of replacing:
--
--   v1: gross 4000, recovered 4000, net 0        <- correct
--   v2: gross 4000, recovered 2000, net 2000     <- wrong
--
-- v2 supersedes v1 as the statement for that month, so an admin paying
-- against it hands over 2000 that the month's gross had already been
-- consumed by. The advance ledger itself never over-recovered (settlements
-- against one advance still capped at its amount), which is exactly why this
-- was invisible from the ledger side and only showed up on the run.
--
-- The fix is the append-only pattern `attendance` already uses: the row is
-- never deleted and its amount never changes; `is_active` flips and
-- `superseded_by_run_id` records which run restated it.
--
-- Reads split on the flag, deliberately — see the schema comment. Anything
-- describing the ledger NOW counts active rows only; anything describing
-- what a PARTICULAR RUN did counts every row of that run, because a
-- finalised run's figures must not move once written (FR-028).
--
-- Backfill: every existing row is active and superseded by nothing, which
-- the defaults give. No data migration is needed — at the time of writing
-- the only rows in existence are local test data.
ALTER TABLE "salary_advance_settlements"
  ADD COLUMN "is_active" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "superseded_by_run_id" TEXT;

-- Replaces the plain (company_id, salary_advance_id) index: every read that
-- uses it now also filters on is_active.
DROP INDEX IF EXISTS "salary_advance_settlements_company_id_salary_advance_id_idx";
CREATE INDEX "salary_advance_settlements_company_id_salary_advance_id_is_a_idx"
    ON "salary_advance_settlements"("company_id", "salary_advance_id", "is_active");
