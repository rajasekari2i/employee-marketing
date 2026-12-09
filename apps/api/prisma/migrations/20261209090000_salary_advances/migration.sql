-- 013-salary-advances: the advance an employee draws against their salary,
-- and the acts of recovery that pay it back (data-model.md).
--
-- Hand-written rather than generated: `prisma migrate dev` cannot run in this
-- environment (the database role lacks CREATEDB, so Prisma cannot build its
-- shadow database — P3014). The DDL below mirrors exactly what the generator
-- would emit for the `SalaryAdvance` and `SalaryAdvanceSettlement` models in
-- schema.prisma, and is applied with `prisma migrate deploy`, which needs no
-- shadow database. Same approach and reasoning as 20261023090000_salary_runs.
--
-- No foreign key on company_id: no tenant table in this schema declares one.
--
-- RLS for both tables lives in the sibling 20261209090018_rls_salary_advances
-- migration, which sorts AFTER this one.
--
-- NO BACKFILL, and that is a decision rather than an oversight. Advances
-- taken before this slice existed were recorded on paper, if at all. Inventing
-- rows for them would fabricate a financial record and, worse, would make the
-- next salary run recover money the system has no evidence was ever paid.
-- The ledger starts empty and starts honest.
--
-- THIS MIGRATION CHANGES WHAT A SALARY RUN MEANS. Until now a run produced a
-- gross figure and nothing deducted from it; specs/012-monthly-salary-run
-- said in as many words that advances were out of scope. From here a
-- finalised run also recovers advances, and its net pay is gross minus the
-- settlement rows created at finalisation. The gross itself never moves —
-- that is still frozen in salary_runs.gross_total (FR-028, BR-24).

-- Step 1 (schema): enum type.
--
-- Two members, and deliberately no 'SETTLED'. How much of an advance has been
-- recovered is amount - sum(settlements), a DERIVED figure; a status column
-- would be a second home for that truth, and the two would agree right up
-- until they didn't. VOIDED is a different kind of fact — a reversal somebody
-- decided on, with an actor and a reason — so it earns its place here.
CREATE TYPE "SalaryAdvanceStatus" AS ENUM ('OUTSTANDING', 'VOIDED');

-- Step 2 (schema): the debit.
--
-- period_year / period_month address the salary month this advance is
-- recovered from, exactly as salary_runs addresses the month it pays. They
-- are derived server-side from advance_date through CompanyClock and are
-- never accepted from a client — the device clock does not decide which
-- month an employee's money comes out of (Constitution rule 8).
--
-- monthly_salary_snapshot records users.monthly_salary AS IT STOOD when the
-- advance was recorded. Unlike the half-day rate, which is effective-dated,
-- monthly_salary is a plain mutable field with no history: without this
-- column, editing a user would silently rewrite the ceiling every past
-- advance had been judged against. NULL means the employee had no monthly
-- salary on record, which is NOT zero and must never be rendered as zero.
--
-- exceeded_balance is set from the balance the SERVER computed, never from
-- the client's opinion of it. It marks an advance the admin knowingly
-- recorded above the available balance; `note` then carries why, which is the
-- entire point of allowing the override instead of blocking it.
CREATE TABLE "salary_advances" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "period_year" INTEGER NOT NULL,
    "period_month" INTEGER NOT NULL,
    "advance_date" DATE NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "note" TEXT,
    "exceeded_balance" BOOLEAN NOT NULL DEFAULT false,
    "monthly_salary_snapshot" DECIMAL(12,2),
    "status" "SalaryAdvanceStatus" NOT NULL DEFAULT 'OUTSTANDING',
    "voided_by_user_id" TEXT,
    "voided_at" TIMESTAMP(3),
    "void_reason" TEXT,
    "recorded_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "salary_advances_pkey" PRIMARY KEY ("id")
);

-- Step 3 (schema): the credit.
--
-- One row = "this much of this advance came out of this run". Written once,
-- never updated, and only by finalisation — which is precisely why a DRAFT
-- run's net pay is a projection and a FINALISED run's net pay is a fact.
--
-- Several rows may point at one advance (recovered across months) and several
-- at one run (one per advance it recovered). Two caps are enforced in
-- SalaryAdvanceService.settleForRun rather than in SQL, because both are sums
-- over a set the writer already holds in the transaction: the total against
-- one advance never exceeds that advance's amount, and the total against one
-- employee within one run never exceeds that employee's salary_run_lines
-- .amount. The second is what makes negative pay unrepresentable, and what
-- turns an unrecovered remainder into a carry-forward instead of an error.
--
-- NO ON DELETE CASCADE from salary_advances, unlike salary_run_lines from
-- salary_runs. A draft run is replaceable, so its lines may die with it; a
-- settlement is a record of money that actually changed hands at
-- finalisation, and nothing in this system may delete one.
CREATE TABLE "salary_advance_settlements" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "salary_advance_id" TEXT NOT NULL,
    "salary_run_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "salary_advance_settlements_pkey" PRIMARY KEY ("id")
);

-- Step 4 (schema): indexes.
--
-- The first index serves the hot read: one employee's advances for one month,
-- which is what the entry screen computes the available balance from and what
-- finalisation walks per employee. The second serves the company-wide
-- outstanding total behind the Advances tile.
CREATE INDEX "salary_advances_company_id_user_id_period_year_period_month_idx"
    ON "salary_advances"("company_id", "user_id", "period_year", "period_month");
CREATE INDEX "salary_advances_company_id_status_idx"
    ON "salary_advances"("company_id", "status");

CREATE INDEX "salary_advance_settlements_company_id_salary_run_id_idx"
    ON "salary_advance_settlements"("company_id", "salary_run_id");
CREATE INDEX "salary_advance_settlements_company_id_salary_advance_id_idx"
    ON "salary_advance_settlements"("company_id", "salary_advance_id");

-- Step 5 (schema): foreign keys.
--
-- Every one is ON DELETE RESTRICT. A user, a run or an advance that still has
-- money accounted against it cannot be deleted out from under the ledger.
ALTER TABLE "salary_advances" ADD CONSTRAINT "salary_advances_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "salary_advance_settlements" ADD CONSTRAINT "salary_advance_settlements_salary_advance_id_fkey"
    FOREIGN KEY ("salary_advance_id") REFERENCES "salary_advances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "salary_advance_settlements" ADD CONSTRAINT "salary_advance_settlements_salary_run_id_fkey"
    FOREIGN KEY ("salary_run_id") REFERENCES "salary_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
