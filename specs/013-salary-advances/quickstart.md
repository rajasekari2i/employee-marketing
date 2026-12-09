# Quickstart: Salary Advances

**Feature**: `013-salary-advances` | **Date**: 2026-12-09

Walk these by hand against a running API and the dev APK. No automated tests — standing project policy (`CLAUDE.md`).

## Before you start

```bash
pnpm lint && pnpm build
pnpm --filter api exec tsc --noEmit
pnpm --filter mobile exec tsc --noEmit
cd apps/api && sh scripts/prepare-dev-db.sh      # migrate + seed
```

> **Never pass a real database URL as `--shadow-database-url`.** Prisma *resets* a shadow database before replaying migrations into it. Doing so during this slice's development dropped every row in the local `field_sales`. Use a throwaway database, or skip the drift check.

You need: a company, a Company Admin login, and at least two employees — one **with** `monthlySalary` set and one **without**. The second is not an optional nicety; scenario 4 is the one most likely to regress.

---

### 1 · Tenancy — both layers

Create an advance under company A. Sign in as company B's admin and confirm the roster shows none of A's figures and `companyOutstanding` is B's alone.

Then, with no transaction open, confirm RLS fails **closed**:

```sql
SELECT count(*) FROM salary_advances;              -- 0 rows, not an error
SELECT count(*) FROM salary_advance_settlements;   -- 0 rows
```

Both tables must be `relrowsecurity` **and** `relforcerowsecurity`:

```sql
SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
WHERE relname IN ('salary_advances','salary_advance_settlements');
```

### 2 · Record within the balance

Home → **Advances** → an employee with a ₹24,000 monthly salary. Record ₹3,000.

- Available drops to exactly ₹21,000, and the card shows the subtraction, not just the result.
- The history gains one entry with today's date, the current month as its period, and your name as recorder.
- The roster row and the home tile both reflect it on return.

### 3 · Over-balance — warn, reason, override

With ₹21,000 available, type ₹25,000.

- The amber warning names the shortfall (**₹4,000**) *before* you press save.
- Pressing save is refused by the **server** with `SALARY_ADVANCE_EXCEEDS_BALANCE`; the message carries the server's available figure.
- The button becomes **Record anyway** and the reason is now mandatory. Saving with an empty reason is refused.
- With a reason it saves, and the history entry reads *"Recorded above the available balance"* with the reason beneath it.
- In the database, `exceeded_balance` is `true` on that row and `false` on the one from step 2.

### 4 · No monthly salary on record

Open the employee with no `monthlySalary`.

- The card says **"No monthly salary on record"** and shows **no** figure. It must never show ₹0 — that reads as "fully spent", which is a different and false statement.
- Recording still works, and no over-balance warning appears (there is no ceiling to exceed).

### 5 · Idempotency

Replay the same `Idempotency-Key` on `POST /salary-advances`:

```bash
curl -X POST .../api/v1/salary-advances \
  -H "Idempotency-Key: 01J..." -H "Authorization: Bearer …" \
  -d '{"userId":"…","amount":"500"}'
```

Exactly one row exists; the second call replays the first response. This matters more here than on any other route in the app — every other command would duplicate a *record*, this one would duplicate a *debit* against someone's pay.

### 6 · Recovery, the cap, and carry-forward

Give an employee advances totalling **more** than their month will earn (e.g. ₹20,000 of advances against a ₹12,000 gross). Finalise that month.

- Before finalising, the run shows the deduction marked **Provisional**.
- After finalising it is no longer marked provisional, and `net = gross − recovered`.
- Recovery stopped at the gross: `netAmount` is `"0.00"`, **never negative**.
- The remaining ₹8,000 is still `outstanding` on the employee's screen.
- Finalise the following month and confirm the ₹8,000 is recovered there, oldest advance first.

### 6a · Re-versioning a finalised month

Regenerate the month you just finalised, and finalise it again as v2.

- The **draft** of v2 projects the same recovery its finalisation produces — not merely the remainder v1 left. (Projecting ₹2,000 and then settling ₹4,000 is the bug this checks for.)
- v2 finalised shows the **full** recovery for the month, so paying against v2 pays the right amount.
- Re-read **v1** (`?year=&month=&version=1`): gross, recovered and net are exactly what they were. A superseded recovery is still what v1 did.
- The ledger shows the advance settled **once**, not twice: `settledAmount` must not exceed what a single month's gross could cover.

### 7 · The lock holds

Try to record an advance dated into the finalised month → `SALARY_ADVANCE_PERIOD_FINALISED`.

Re-read the finalised run and confirm **every** figure — `grossTotal`, each line's `amount`, `totalAdvanceDeducted`, `netTotal` — is byte-identical to before. Then amend an attendance record inside that month and check again: still identical.

### 8 · Void

- Void an **outstanding** advance with a reason. It strikes through, stops counting towards every total, and the balance returns.
- Voiding with a reason under 3 characters is refused.
- The **Void** control is absent on an advance a finalised run recovered; calling the route directly returns `SALARY_ADVANCE_ALREADY_SETTLED`.
- Voiding the same advance twice returns `SALARY_ADVANCE_ALREADY_VOIDED`.

### 9 · Logs carry no reasons

Record an advance whose note is a distinctive string, then grep the API log for it. It must not appear — `note` and `voidReason` are in `deep-redact.ts`'s `SENSITIVE_KEYS` (Constitution rule 9).

### 10 · The payslip

Export a PDF for an employee with a recovered advance. **Extract its text rather than eyeballing it** — pdfkit's built-in Helvetica is WinAnsi-encoded, and a character outside that set renders as something else entirely without any error. `₹` became `¹` in slice 012; `−` (U+2212) became `"` here. Both were found this way and nowhere else.

```bash
pdftotext payslip.pdf -
```

- It begins at the **top of the page**. A draft's watermark sits behind the text; if the content starts halfway down, the text cursor was not reset after the watermark.
- The calculation reads: total salary for the month → less unpaid leave and absence → less sessions not marked → earned → less advance collected → salary to pay, and `full − leave − unmarked` equals the run's gross exactly.
- A day with both sessions unpaid appears **once**, as "full day"; one session reads as a half day naming the session.
- **No weekly offs are listed** — only holidays. They remain on the detail screen.
- The "sessions not marked" deduction names the days it refers to; it must never say "none" while deducting.
- Each advance is listed with its date and amount, and they sum to the figure subtracted.
- Export for an employee present **every** session with no advance: no zero rows, and no repeated intermediate total.
- Every figure matches the detail screen exactly.
- From a **draft** run it additionally reads *"Advance recovery is provisional until the month is finalised"*.
- For an employee with **no** advance, the payslip is unchanged from before this slice — no row of zeroes.

### 11 · Nothing regressed for a company with no advances

On a company where no advance has ever been recorded, board 4.13 and the employee detail must look exactly as they did: no advance line, no net line, no provisional notice.
