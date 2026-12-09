# Tasks: Salary Advances

**Feature**: `013-salary-advances` | **Date**: 2026-12-09

Written to record what was built, in the order it was built. No automated tests — standing project policy (`CLAUDE.md`).

## Phase 1 — Schema

- [x] **T001** `SalaryAdvanceStatus` enum, `SalaryAdvance` and `SalaryAdvanceSettlement` models in `apps/api/prisma/schema.prisma`, plus the `User` and `SalaryRun` reverse relations.
- [x] **T002** `20261209090000_salary_advances/migration.sql` — enum, both tables, indexes, foreign keys (all `ON DELETE RESTRICT`).
- [x] **T003** `20261209090018_rls_salary_advances/migration.sql` — `ENABLE` + `FORCE` and a policy **per table**; RLS is not transitive.
- [x] **T004** Both model names registered in `TENANT_MODELS` (`tenant.extension.ts`).
- [x] **T005** Verified: `prisma validate`, `migrate deploy` applies cleanly, `migrate diff` reports no drift on either new table, `pg_class` confirms RLS enabled **and** forced.

## Phase 2 — Contracts

- [x] **T006** `packages/shared/src/salary-advances.schema.ts` — four `.strict()` schemas, reusing `decimalAmountSchema` / `isoCalendarDateSchema`.
- [x] **T007** Values and types exported from `packages/shared/src/index.ts`.
- [x] **T008** Four 409 codes in `errors.ts`, with status and title entries.

## Phase 3 — API

- [x] **T009** `salary-advance.service.ts` — the two-table ledger: `listEmployees`, `getEmployee`, `record`, `voidAdvance`, plus `settleForRun` / `deductionsForRun`.
- [x] **T010** `salary-advances.controller.ts` — four routes, per-method `@Roles('COMPANY_ADMIN')`, `RequireIdempotencyKeyGuard` + `@Audited` on both commands.
- [x] **T011** Registered in `salary.module.ts` (second controller, third provider).
- [x] **T012** `CompanyClock.periodOf()` — so no service splits a date string itself.

## Phase 4 — Recovery

- [x] **T013** `SalaryRunService.finalise` calls `settleForRun` **inside its transaction**, after the status flip.
- [x] **T014** `SalaryTx` widened to reach the ledger tables in the same transaction.
- [x] **T015** `advanceDeducted` / `netAmount` / `advancesAreProjected` on both read projections; `totalAdvanceDeducted` / `netTotal` on the run.
- [x] **T016** The recovery helpers take a `tx` parameter rather than reading CLS — the payslip route opens its own transaction (see `plan.md`).
- [x] **T017** Gross / less advance / Net on the payslip PDF, shown only when there is a deduction, with a provisional note on a draft.

## Phase 5 — Access and logs

- [x] **T018** `salary-advances:{create,read,void}:company` on `COMPANY_ADMIN` in `roles.seed.ts`.
- [x] **T019** `20261209090036_company_admin_advance_permissions/migration.sql` — idempotent `array_cat`, because `ensureGlobalRoles()` skips roles that already exist.
- [x] **T020** `note`, `voidReason`, `void_reason` added to `deep-redact.ts`'s `SENSITIVE_KEYS`.

## Phase 6 — Mobile

- [x] **T021** `salaryFormat.ts` extracted; the two pre-existing copies of `formatAmount`/`formatUnits` removed from the salary screens.
- [x] **T022** `AdvancesEmployeeListScreen.tsx` — search, cursor pagination, the dark summary card carrying the company-wide outstanding.
- [x] **T023** `AdvanceEmployeeScreen.tsx` — balance card, lifetime stats, history, the add sheet with the live over-balance warning and the server-driven override, and the void-reason sheet.
- [x] **T024** Both routes in `AdminStackParamList` and registered in `AdminNavigator`.
- [x] **T025** The **Advances** home tile, with a server-counted subtitle and a neutral fallback.
- [x] **T026** Gross / less advance / Net on `SalaryRunScreen` and `SalaryEmployeeDetailScreen`, shown only when there is a deduction.

## Phase 7 — Docs

- [x] **T027** `spec.md`, `plan.md`, `data-model.md`, `contracts/salary-advances.md`, `quickstart.md`, this file.
- [x] **T028** BRD scope + `BR-28`; PRD `FR-ADV-*` + RBAC row; Architecture models and routes.
- [x] **T029** The superseded note on `specs/012-monthly-salary-run/spec.md`'s out-of-scope line.

## Phase 7a — Found by running it

Both of these were found by exercising the API and reading the generated PDF, not by reading the code.

- [x] **T029a** **Version restatement bug.** v2 of a finalised month recovered only the remainder v1 left, so the two versions' recoveries summed and v2 told the admin to pay money the gross had already covered. Fixed with `is_active` + `superseded_by_run_id` on the settlement (`20261209140000_settlement_supersession`) and `supersedeEarlierVersions`, following `attendance`'s append-only pattern. Per-run reads deliberately ignore the flag so a finalised run's figures still cannot move.
- [x] **T029b** **Draft projection disagreed with its own finalisation** for a re-versioned month (projected ₹2,000, settled ₹4,000). `recoverableAdvances` now ignores settlements from any run of the period it is computing, so forecast equals fact by construction.
- [x] **T029c** **`−` (U+2212) rendered as `"` on the payslip** — outside pdfkit's WinAnsi Helvetica, the same trap `₹` hit in slice 012. Replaced with an ASCII hyphen; the typographic minus stays on the screens.

## Phase 7b — Payslip rework (user feedback)

- [x] **T029d** **Every payslip began halfway down the page.** `doc.save()`/`restore()` carries the graphics state, not the text cursor, so 72pt "DRAFT" at y=360 left the cursor near 450. The cursor is now reset to the top margin.
- [x] **T029e** New salary calculation: total salary for the month → less unpaid leave and absence → less sessions not marked → earned → less advance collected → salary to pay. The full-month figure comes from the effective-dated rate, so the subtraction lands exactly on the run's stored gross.
- [x] **T029f** Unpaid leave split from never-marked sessions — lumping 40 unmarked half-days under "leave" misreports the employee, and the itemised list underneath contradicted it.
- [x] **T029g** `unrecordedDays` added: days with no attendance row at all, so the "not marked" deduction always names what it charged for. Previously it deducted ₹16,000 and listed "none".
- [x] **T029h** Unpaid sessions grouped one line per day — both sessions become "full day", one reads as a half day.
- [x] **T029i** Weekly offs dropped from the payslip (holidays kept). They stay on the detail screen, where FR-035 wants them.
- [x] **T029j** Advances itemised by date and amount, mirroring late arrivals; the calculation carries only the total.
- [x] **T029k** Zero rows and the redundant intermediate total suppressed, so a clean month's payslip reads as it did before.
- [x] **T029l** `calcLine` added — pdfkit right-aligns the whole string, so label and figure are drawn as two positioned calls to keep the numbers in a column.
- [x] **T029m** Allocation extracted into one function shared by settlement and projection, so the forecast and the fact cannot itemise differently.
- [x] **T029n** All of the above mirrored on `SalaryEmployeeDetailScreen` — FR-041 forbids a payslip figure that is not on screen.

## Phase 8 — Verification

- [x] **T030** `pnpm lint && pnpm build`, both `tsc --noEmit` runs, `migrate deploy`, `generate:openapi`.
- [x] **T031** API scenarios walked end to end against a live server (tenancy, balance, over-balance override, idempotency, no-salary employee, future date, recovery cap, carry-forward, re-versioning, period lock, void rules, log redaction, payslip text).
- [ ] **T032** Walk the two mobile screens on the dev APK — the only part of `quickstart.md` not yet exercised.
