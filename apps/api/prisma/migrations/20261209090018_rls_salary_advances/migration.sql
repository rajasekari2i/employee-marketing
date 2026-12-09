-- Tenant isolation, Layer 2: Postgres row-level security (Architecture §5;
-- CLAUDE.md Constitution rule 2). Layer 1 is the Prisma client extension in
-- apps/api/src/infra/prisma/tenant.extension.ts (TENANT_MODELS now also
-- lists 'SalaryAdvance' and 'SalaryAdvanceSettlement').
--
-- 013-salary-advances: both new tables are tenant tables, so both need a
-- policy. Closing both layers in the same slice that creates the tables and
-- gives them a real writer — SalaryAdvanceService — is the same reasoning
-- 20261023090018_rls_salary_runs used.
--
-- company_id is TEXT (Prisma's @default(uuid()) generates the value
-- client-side as a string; the column is plain TEXT, not Postgres' native
-- `uuid` type — as on every other tenant table here). Both policies fail
-- closed: when "app.company_id" is unset or empty, NULLIF(...) resolves to
-- SQL NULL and "company_id = NULL" is falsy for every row, rather than
-- matching an empty string or raising a type error.
--
-- No `is_system_context` OR-branch: a SYSTEM_ADMIN never takes, records or
-- recovers an advance, and company_id is never null on either table.
--
-- NOTE on salary_advance_settlements. It carries its own company_id and its
-- own policy rather than relying on its parent advance. RLS is not
-- transitive: a policy on the parent would leave the child readable by a
-- direct query, and the child is where the recovered amounts live. A child
-- table is not an exception here, exactly as salary_run_lines was not.
--
-- Like salary runs and attendance, and unlike visits and assignments, there
-- is NO second per-user narrowing, and that is correct rather than missing.
-- Only a Company Admin reaches these tables and they work across the whole
-- roster; the employee the money belongs to has no login at all. Do not
-- "fix" this by adding a per-user predicate.
ALTER TABLE "salary_advances" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "salary_advances" FORCE ROW LEVEL SECURITY;

CREATE POLICY salary_advances_tenant_isolation ON "salary_advances"
  USING (
    "company_id" = NULLIF(current_setting('app.company_id', true), '')
  )
  WITH CHECK (
    "company_id" = NULLIF(current_setting('app.company_id', true), '')
  );

ALTER TABLE "salary_advance_settlements" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "salary_advance_settlements" FORCE ROW LEVEL SECURITY;

CREATE POLICY salary_advance_settlements_tenant_isolation ON "salary_advance_settlements"
  USING (
    "company_id" = NULLIF(current_setting('app.company_id', true), '')
  )
  WITH CHECK (
    "company_id" = NULLIF(current_setting('app.company_id', true), '')
  );
