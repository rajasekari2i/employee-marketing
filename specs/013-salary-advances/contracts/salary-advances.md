# API Contract: Salary Advances

**Feature**: `013-salary-advances` | **Date**: 2026-12-09

Four routes, all new — `03-ARCHITECTURE.md` carries none of them, because advances were out of scope until this slice.

All routes are under `/api/v1`. Schemas live in `packages/shared/src/salary-advances.schema.ts` and are wrapped with `createZodDto` in the controller (Constitution rule 5).

**Every route is `@Roles('COMPANY_ADMIN')`, applied per method.** Unlike `salary.controller.ts`, there is no `@Public()` exception here: nothing in this ledger is shareable with the employee, who has no login at all. Four permissions (`salary-advances:create|read|update|delete:company`) are added to the role in `roles.seed.ts` **and** granted to already-seeded databases by `20261209090036_company_admin_advance_permissions`.

**Money is serialised as a decimal string, never a number.** `5000.00` through `JSON.parse` is a float, and the client performs no arithmetic on it.

---

## `GET /salary-advances/employees?cursor=&limit=&search=`

The roster, with each person's balance. Cursor-paginated, ordered by name.

Lists **every non-System-Admin user**, not the salary run's attendance-derived roster: an advance is asked for before any attendance exists for the month. Deactivated people are listed too — someone who left owing money still owes it, and a screen that hid them would hide the debt.

### Response `200`

```jsonc
{
  "items": [
    { "userId": "…", "name": "Karthik R", "status": "ACTIVE",
      "monthlySalary": "24000.00",
      "advancedThisPeriod": "3000.00",
      "availableNow": "21000.00",
      "outstanding": "3000.00" },
    { "userId": "…", "name": "Suresh P", "status": "ACTIVE",
      "monthlySalary": null,
      "advancedThisPeriod": "0.00",
      "availableNow": null,          // NOT "0.00" — see below
      "outstanding": "0.00" }
  ],
  "nextCursor": "…",
  "period": { "year": 2026, "month": 12, "label": "December 2026" },
  "companyOutstanding": "11500.00",
  "employeesWithOutstanding": 3
}
```

**`availableNow: null` and `"0.00"` are different statements** and the client must render them differently: *no monthly salary on record* versus *the whole month's salary is already drawn*. Only one of those is the employee's doing.

**`companyOutstanding` is counted across the whole company**, not summed from `items`. This page is 20 people; the figure speaks for all of them, and summing the page would quietly understate the debt the moment a 21st person owed something.

---

## `GET /salary-advances/employees/:userId?cursor=&limit=`

One person's balance card and their advance history, newest first.

### Response `200`

```jsonc
{
  "userId": "…", "employeeName": "Karthik R", "status": "ACTIVE",
  "period": { "year": 2026, "month": 12, "label": "December 2026" },
  "monthlySalary": "24000.00",
  "advancedThisPeriod": "3000.00",
  "availableNow": "21000.00",
  "outstandingTotal": "3000.00",
  "lifetimeTotal": "47000.00",
  "lifetimeCount": 11,
  "periodFinalised": false,
  "history": {
    "items": [
      { "id": "…", "advanceDate": "2026-12-04",
        "period": { "year": 2026, "month": 12, "label": "December 2026" },
        "amount": "3000.00", "settledAmount": "0.00", "outstanding": "3000.00",
        "note": null, "exceededBalance": false,
        "monthlySalarySnapshot": "24000.00",
        "status": "OUTSTANDING",
        "recordedByName": "Mathivanan", "recordedAt": "…",
        "voidedAt": null, "voidedByName": null, "voidReason": null,
        "canEdit": true, "canDelete": true }
    ],
    "nextCursor": null
  }
}
```

**`advancedThisPeriod` is the FULL amount of this month's advances, not what is left of them.** Recovering an advance later does not grant a fresh allowance for the same month.

**`lifetimeTotal`/`lifetimeCount` are the habit**, which is the question that prompted the feature. They ignore voided rows — a reversal is a record that something did not happen.

**`canEdit`/`canDelete` are false once any settlement exists**, so the client never offers a control the server will refuse. `canEdit` is additionally false on rows voided before 2026-12-11: those stay readable, not re-openable.

---

## `POST /salary-advances`

Record an advance. **Requires `Idempotency-Key`.** Audited as `salary-advance.recorded`.

### Body

```ts
export const recordSalaryAdvanceSchema = z
  .object({
    userId: z.string().min(1),
    amount: decimalAmountSchema,                    // > 0
    advanceDate: isoCalendarDateSchema.optional(),  // omitted = the COMPANY's today
    note: z.string().trim().min(3).max(280).optional(),
    acknowledgeExceedsBalance: z.boolean().optional(),
  })
  .strict()
  .refine((v) => !v.acknowledgeExceedsBalance || !!v.note, { path: ['note'] });
```

**`periodYear`, `periodMonth`, `exceededBalance`, `monthlySalarySnapshot` and every settlement field are absent, and `.strict()` makes that a `400`** rather than a silent strip. The client proposes a person, an amount and a date; the server decides which salary month the date belongs to, what the balance was, and whether the amount cleared it.

**`acknowledgeExceedsBalance` is not an assertion that the amount fits.** It means *"I have seen the warning and am recording it anyway"*. The server computes the balance itself and sets `exceededBalance` from its own arithmetic — acknowledging an override that was not needed does not mark the row.

### Response `200`

The same shape as `GET /salary-advances/employees/:userId`, refreshed. The client replaces its state wholesale rather than patching a figure it computed.

### Refusals

| Code | Status | When |
|---|---|---|
| `SALARY_ADVANCE_EXCEEDS_BALANCE` | 409 | above the balance with no acknowledgement — `details[0].message` names the server's available figure and the shortfall |
| `SALARY_ADVANCE_PERIOD_FINALISED` | 409 | the latest run for that month is already finalised |
| `VALIDATION_FAILED` | 400 | future date, non-positive amount, acknowledgement without a reason |
| `ACCOUNT_INACTIVE` | 403 | the employee is deactivated |
| `NOT_FOUND` | 404 | no such employee in this company |

**`SALARY_ADVANCE_EXCEEDS_BALANCE` is one half of a conversation, not a dead end.** It is the only `SALARY_*` code that expects the client to come back. The figure travels in the message because the screen's copy of the balance may be stale — another admin may have recorded an advance since it loaded — and the admin must confirm against the server's number, not theirs.

---

## `PATCH /salary-advances/:id`

Correct an advance. **No `Idempotency-Key`.** Audited as `salary-advance.updated`.

```ts
export const updateSalaryAdvanceSchema = z
  .object({
    amount: decimalAmountSchema,
    advanceDate: isoCalendarDateSchema.optional(),
    note: reasonTextSchema.nullable().optional(),
    acknowledgeExceedsBalance: z.boolean().optional(),
  })
  .strict();
```

**No key, unlike `POST`.** The guard exists for commands a retry would DUPLICATE; this body is the whole corrected record, so replaying it writes the same values. `POST /salary-advances` keeps the guard precisely because a replay there costs somebody money twice.

**No `userId`.** An advance against the wrong PERSON is not a correction but two separate facts — delete it and record it against the right employee, so neither ledger silently gains or loses money.

**The balance check EXCLUDES this advance.** Raising ₹100 to ₹150 is weighed as ₹150 drawn against the month, not ₹250.

**`note: null` clears the note.** Every field is sent rather than patch-style optional, so clearing is expressible.

| Code | Status | When |
|---|---|---|
| `SALARY_ADVANCE_ALREADY_SETTLED` | 409 | a finalised run has already recovered against it |
| `SALARY_ADVANCE_ALREADY_VOIDED` | 409 | the row was voided before 2026-12-11; delete it instead |
| `SALARY_ADVANCE_PERIOD_FINALISED` | 409 | the edit would move it into, or out of, a finalised month |
| `SALARY_ADVANCE_EXCEEDS_BALANCE` | 409 | over balance without `acknowledgeExceedsBalance` + a reason |

---

## `DELETE /salary-advances/:id`

Remove an advance. **No `Idempotency-Key`.** Audited as `salary-advance.deleted`.

**A hard delete**, replacing the struck-through reversal this ledger shipped with (see spec User Story 4, superseded 2026-12-11). The row goes; the audit event — actor, timestamp, advance id — is the only trace that survives, and a mistaken delete is not recoverable from the ledger.

Refused once anything has been recovered against it: `SalaryAdvanceSettlement` rows point at this one and a finalised payslip already deducted the money.

| Code | Status | When |
|---|---|---|
| `SALARY_ADVANCE_ALREADY_SETTLED` | 409 | a finalised run has already recovered against it |

Correcting a recovered advance is a **new advance**, recorded like any other — never an edit.

---

## Changes to existing salary routes

`GET /salary-runs` and `GET /salary-runs/:id/lines/:userId` gain, additively:

```jsonc
// on the run
"totalAdvanceDeducted": "3000.00",
"netTotal": "78700.00",
"advancesAreProjected": true,
// on each line, and on the employee detail
"advanceDeducted": "3000.00",
"netAmount": "16700.00"
```

**`grossTotal` and every `SalaryRunLine` are untouched.** Advances subtract *beside* the gross, never from it, which is how FR-028 survives this feature.

**`advancesAreProjected` distinguishes a forecast from a fact.** A `DRAFT` run has no settlement rows — a draft recovers nothing — so its figure is what finalising *would* recover from the advances outstanding right now, and it moves when one is recorded. A `FINALISED` run reads the frozen rows and never moves again. Every screen and the payslip state which they are showing.

`POST /salary-runs/:id/finalise` now also writes the settlement rows, **inside the same transaction** that sets the status. A run that locked without recovering, or settlements against a run that never locked, are both unrepresentable.

**Finalising a new version supersedes what earlier versions recovered.** A version restates the month, so the recoveries replace rather than sum — v2 of a month shows the *full* recovery, not merely the remainder v1 left. v1 keeps the figures it was finalised with, forever: the per-run read deliberately does not filter on the supersession flag, while every ledger read does.

A **draft** of a re-versioned month projects the same figure its finalisation will produce, because the projection ignores settlements from any run of the period it is computing — otherwise it would show "net ₹2,000" and then jump to "net ₹0" the moment it was finalised.

### The employee detail, extended

`GET /salary-runs/:id/lines/:userId` additionally returns the terms of the payslip's calculation and the lists that account for them:

```jsonc
"fullMonthAmount":   "24000.00",   // every day of the month at the rate effective on it
"unpaidLeaveAmount": "1200.00",    // what ABSENT and LEAVE cost
"unpaidLeaveUnits":  "3.00",
"unmarkedAmount":    "16000.00",   // what never-marked sessions cost — the residual
"unmarkedUnits":     "40.00",
"unrecordedDays":    ["2026-11-01", "2026-11-07"],   // dates with NO attendance row at all
"unpaidDays": [
  { "businessDate": "2026-11-21", "span": "FULL",    "statuses": ["ABSENT"] },
  { "businessDate": "2026-11-23", "span": "MORNING", "statuses": ["LEAVE"] }
],
"advancesCollected": [
  { "advanceId": "…", "advanceDate": "2026-11-10", "amount": "6000.00", "note": "…" }
]
```

**`fullMonthAmount − unpaidLeaveAmount − unmarkedAmount === amount`, always.** The first is computed from the employee's effective-dated rate and the last is the residual, so no rounding gap can open between the lines of a payslip. `User.monthlySalary` is deliberately not used: it has no history and no guarantee of equalling rate × sessions, and a payslip whose subtraction misses the run's gross is worse than one with no subtraction at all.

**`unpaidLeaveAmount` and `unmarkedAmount` are separate and must stay separate.** Both reduce pay identically; "you were away" and "nobody recorded whether you were" are different claims, and only one of them is about the employee.

**`unrecordedDays` exists because `unmarkedSessions` cannot see a day nobody opened.** Without it the payslip deducted for 40 unmarked half-days and then listed "none" underneath.

**`advancesCollected[].amount` is what THIS RUN took**, not the advance's own amount — a ₹6,000 advance a ₹4,000 month could only partly cover appears as ₹4,000 here, and the rest against the next month that can afford it.
