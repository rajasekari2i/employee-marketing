# Implementation Plan: Salary Advances

**Feature**: `013-salary-advances` | **Date**: 2026-12-09

> Written alongside the implementation rather than ahead of it: this slice began as a design conversation with the user (recorded in `spec.md` under "Three decisions taken before building") rather than a `/speckit-specify` run. The record is here so the next slice reads the same way the previous twelve do.

## Where the code went, and why there is no `salary-advances` module

Everything lives in the existing `apps/api/src/modules/salary/`.

Finalising a run has to recover advances **inside the same transaction** that locks it — one commit, or neither thing happened — so `SalaryRunService` depends on `SalaryAdvanceService` directly. A separate module would have meant two-way imports for no gain. Advances *are* salary; the seam between the ledger and the run is a service boundary, not a module one.

| File | Role |
|---|---|
| `salary-advance.service.ts` | the ledger: balances, recording, voiding, recovery |
| `salary-advances.controller.ts` | the four routes |
| `salary-run.service.ts` | **modified**: calls `settleForRun` in `finalise`; net pay in both read projections |
| `payslip.service.ts` | **modified**: Gross / less advance / Net |
| `salary.module.ts` | **modified**: second controller, third provider |

## The one refactor the design forced

`settleForRun` and `deductionsForRun` take a `tx` parameter instead of reading CLS.

`SalaryRunService.getLineForServing` opens its **own** transaction for the `@Public()` payslip route, because `set_config(..., true)` is transaction-local and a public route has no CLS transaction from the interceptor. A CLS lookup inside the recovery helpers would therefore have reached a different transaction — or none — and RLS, `FORCE`d on both tables, would have hidden every row. The symptom would have been a payslip that renders with no advance line for an employee who plainly has one.

## Shared contracts

`packages/shared/src/salary-advances.schema.ts`, exported (values **and** types) from `index.ts`. Four `.strict()` schemas; four new 409 codes in `errors.ts`.

`decimalAmountSchema` and `isoCalendarDateSchema` are reused from `field-formats.ts` rather than re-expressed.

## Mobile

Two new screens under `features/admin/`, neither with a board — same FR-047 precedent as `SalaryEmployeeDetailScreen`.

`AdvancesEmployeeListScreen` copies `ShopsListScreen`'s pagination shape wholesale: `buildQuery(cursor)`, replace-then-append, the three `loadMore` guards, the request-generation counter, and `useFocusEffect` as the only first-page loader.

`AdvanceEmployeeScreen` uses the `ShopFormScreen` validation pattern — `safeParse` with the shared schema, server `{path,message}` pairs mapped back onto field state — **not** `react-hook-form`, which this codebase uses only in the auth screens.

`salaryFormat.ts` was extracted while building this: `formatAmount`/`formatUnits` already existed as two copies across the salary screens, and these screens would have made a third and fourth.

## Also touched

- `tenant.extension.ts` — both models added to `TENANT_MODELS` (Layer 1; a tenant table missing either layer is a CI failure).
- `deep-redact.ts` — `note`, `voidReason`, `void_reason` added to `SENSITIVE_KEYS`.
- `roles.seed.ts` + a data migration — the latter because `ensureGlobalRoles()` skips roles that already exist.
- `company-clock.service.ts` — `periodOf()`, so no service splits a date string itself (Constitution rule 8).

## Deliberately not built

- **Month-to-date earned salary** as the balance ceiling. The user chose contracted `monthly_salary`; the consequence is recorded in `spec.md`.
- **Instalment schedules.** Recovery is whatever the month can afford.
- **Manager visibility**, at any level.
- **Tests** — standing project policy.
