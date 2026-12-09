# Phase 1 Data Model: Salary Advances

**Feature**: `013-salary-advances` | **Date**: 2026-12-09

## The migrations

Three, in order. `migrate dev` cannot run in this environment (the role lacks CREATEDB, P3014), so all are hand-written in Prisma's generated style — the precedent is `20261023090000_salary_runs`.

| Migration | What it does |
|---|---|
| `20261209090000_salary_advances` | the enum and both tables |
| `20261209090018_rls_salary_advances` | a policy per table, `ENABLE` + `FORCE` |
| `20261209090036_company_admin_advance_permissions` | grants the three new permissions to the **existing** COMPANY_ADMIN row |
| `20261209140000_settlement_supersession` | `is_active` + `superseded_by_run_id` on the settlement — see "Versions" below |

The third exists because `ensureGlobalRoles()` is find-or-create: it **skips a role that already exists**, so appending to `ROLE_DEFINITIONS` changes what a fresh database gets and nothing about one already seeded. It is idempotent (`array_cat` guarded by a NOT-contains test).

## The shape that decides everything else: two tables, not one

`SalaryAdvance` is the **debit**. `SalaryAdvanceSettlement` is the **credit**. Outstanding is `amount − Σ settlements` — derived on read, stored nowhere.

The alternative was a `settledAmount` column on the advance, updated as recovery happened. It is smaller, and it is wrong for three reasons that only show up later:

1. **Partial recovery stops being an edge case.** A month that can afford ₹3,000 of a ₹5,000 advance writes a ₹3,000 row. The remaining ₹2,000 needs no representation at all; it is what the subtraction already says.
2. **Carry-forward falls out for free.** Nothing was rewritten when the shortfall happened, so nothing has to be un-rewritten next month. Next month's finalisation simply sees an advance that is not fully covered.
3. **A finalised run's deduction is frozen the same way its gross is.** `grossTotal` is frozen as a stored column; the deduction is frozen as stored rows. Neither is recomputed on read, which is the whole of FR-028 and BR-24. A `settledAmount` column would have had to be re-derived or trusted, and "trusted" is what a finalised payslip cannot be.

### `SalaryAdvance`

| Field | Type | Notes |
|---|---|---|
| `id` | uuid | |
| `companyId` | String | tenant column — both isolation layers |
| `userId` | String | FK → users, `ON DELETE RESTRICT` |
| `periodYear` / `periodMonth` | Int / Int | **the salary month this is recovered from**, derived server-side from `advanceDate`. Same two-int addressing `SalaryRun` uses, for the same reason |
| `advanceDate` | `Date` | the company-local business date |
| `amount` | `Decimal(12,2)` | |
| `note` | String? | free text — **redacted from logs** |
| `exceededBalance` | Boolean | set from the **server's** balance, not the client's acknowledgement |
| `monthlySalarySnapshot` | `Decimal(12,2)?` | see below |
| `status` | `SalaryAdvanceStatus` | `OUTSTANDING` / `VOIDED` |
| `voidedByUserId` / `voidedAt` / `voidReason` | String? / DateTime? / String? | set together; `voidReason` redacted |
| `recordedByUserId` | String | from the JWT, never the body |
| `createdAt` | DateTime | |

```prisma
@@index([companyId, userId, periodYear, periodMonth])   // the hot read + finalisation's per-employee walk
@@index([companyId, status])                            // the company-wide outstanding behind the tile
```

**`monthlySalarySnapshot` is not redundancy.** `User.monthlySalary` is a plain mutable field with **no** history — unlike `UserSalaryRate`, which is effective-dated precisely so a past month reproduces. Without the snapshot, editing a user's salary would silently rewrite the ceiling every past advance had been judged against. Null means *no salary on record*, which is **not** zero and must never render as zero.

**The enum has no `SETTLED` member, on purpose.** How much of an advance has been recovered is a sum, and a status column would be a second home for that truth — the two agreeing right up until they didn't. `VOIDED` is a different kind of fact: a decision somebody made, with an actor and a reason, so it earns a column.

### `SalaryAdvanceSettlement`

| Field | Type | Notes |
|---|---|---|
| `id` | uuid | |
| `companyId` | String | tenant column, its own RLS policy |
| `salaryAdvanceId` | String | FK, `ON DELETE RESTRICT` |
| `salaryRunId` | String | FK, `ON DELETE RESTRICT` |
| `userId` | String | denormalised, so the per-employee cap and the run's deduction need no join back |
| `amount` | `Decimal(12,2)` | |
| `isActive` | Boolean | false once a later version of the same month restated the recovery |
| `supersededByRunId` | String? | which run did the restating |
| `createdAt` | DateTime | |

```prisma
@@index([companyId, salaryRunId])
@@index([companyId, salaryAdvanceId])
```

**No `ON DELETE CASCADE`, unlike `SalaryRunLine` from `SalaryRun`.** A draft run is replaceable, so its lines may die with it. A settlement records money that actually came out of someone's pay at finalisation; nothing in this system may delete one.

## Versions: why a settlement can be superseded

A salary run is versioned, and a new version **restates** the month rather than adding to it. Recovery was first written per run with no relationship between versions, and the two versions' recoveries therefore summed instead of replacing:

```
v1: gross 4000, recovered 4000, net    0     <- correct
v2: gross 4000, recovered 2000, net 2000     <- wrong
```

The advance ledger never over-recovered — settlements against one advance stayed capped at its amount — which is exactly why this was invisible from the ledger side and wrong only on the run. An admin paying against v2 would hand over ₹2,000 the month's gross had already been consumed by.

`isActive` + `supersededByRunId` fix it with the pattern `Attendance` already uses: the row is never deleted and its `amount` never changes; the flag flips and the superseding run is recorded. `SalaryAdvanceService.supersedeEarlierVersions` runs at the **start of settlement**, scoped to the *period* rather than to an advance — it is the month's statement being replaced, so every recovery that statement made goes with it, including recoveries of advances carried in from earlier months.

**Two reads, split on the flag, and the split is the whole point:**

| Question | Filter | Why |
|---|---|---|
| What is outstanding *now*? What can a future run recover? | `isActive: true` | a superseded recovery is no longer true of the ledger |
| What did *this run* recover? | **no filter** | a finalised run's figures must not move once written (FR-028, BR-24) — v1 must still read as 4000 forever |

`recoverableAdvances` additionally ignores settlements belonging to **any run of the period being computed**. For settlement that is a no-op (supersession already ran); for a *draft* projection it is what makes the forecast equal the eventual fact, instead of projecting only the remainder and then jumping when the month is finalised.

## The invariant that matters most

> **A settlement is inserted and never updated; an advance is written once and mutated only to void it.**

Two caps are enforced in `SalaryAdvanceService.settleForRun` rather than in SQL, because each is a sum over a set the writer already holds inside the transaction:

- Settlements against one advance never exceed that advance's `amount`.
- Settlements against one employee within one run never exceed that employee's `SalaryRunLine.amount`.

The second is what makes **negative pay unrepresentable**, and what turns an unrecovered remainder into a carry-forward instead of an error.

## What is deliberately *not* here

- **No change to `SalaryRun` or `SalaryRunLine`.** The line stays written-once. Net pay is gross minus settlements, computed in the read projection; the stored gross never moves.
- **No `Attendance` or `UserSalaryRate` change.** Neither is read by this feature at all.
- **No repayment-instalment schedule.** Recovery is whatever the month can afford; a schedule would be a second plan for the same money.
- **No backfill.** Advances given before this slice were recorded on paper, if at all. Inventing rows would fabricate a financial record and — worse — make the next run recover money the system has no evidence was ever paid.

## Read projections

### The roster (`GET /salary-advances/employees`)

| Field | Source |
|---|---|
| `items[].availableNow` | `monthlySalary − advancedThisPeriod`; **null** when `monthlySalary` is |
| `items[].advancedThisPeriod` | Σ **full** amounts of this period's non-voided advances |
| `items[].outstanding` | Σ `(amount − settled)` over all periods |
| `companyOutstanding` / `employeesWithOutstanding` | computed across the **whole company**, never summed from the page |

### The run, extended (`GET /salary-runs`)

| Field | DRAFT | FINALISED |
|---|---|---|
| `grossTotal` | the stored header figure — **unchanged by this feature** | same |
| `lines[].advanceDeducted` | projected from current outstanding, capped at the line | summed from settlement rows |
| `netTotal` | `grossTotal − totalAdvanceDeducted` | same |
| `advancesAreProjected` | `true` | `false` |

**The two are not blended, and `advancesAreProjected` is why.** A draft's figure moves whenever an advance is recorded; a finalised one cannot move at all. Every screen showing the figure states which it is holding.

## Validation rules

| Rule | Where enforced |
|---|---|
| Only a Company Admin may read or act | per-method `@Roles('COMPANY_ADMIN')` |
| Visible only within its own company | tenant extension + Postgres RLS (both layers) |
| The salary month comes from `advanceDate`, never the client | `CompanyClock.periodOf` in `salary-advance.service.ts` |
| The balance is the server's | `balanceFor()`, read in the same transaction as the write |
| Over-balance needs an acknowledgement **and** a reason | `recordSalaryAdvanceSchema`'s refine + the service's `409` |
| A finalised month takes no new advance | `isPeriodFinalised()` → `SALARY_ADVANCE_PERIOD_FINALISED` |
| A recovered advance cannot be voided | settlement count check → `SALARY_ADVANCE_ALREADY_SETTLED` |
| Recovery never exceeds the line's gross | `Decimal.min(owed, remaining)` in `settleForRun` |
