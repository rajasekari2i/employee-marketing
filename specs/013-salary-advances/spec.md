# Feature Specification: Salary Advances

**Feature Branch**: `feat/salary-advances`

**Slice**: `013-salary-advances`

**Created**: 2026-12-09

**Status**: Implemented

**Input**: User description: "Some employees have a habit of taking salary advances. I'm planning a page for the Company Admin to select an employee and enter an advance amount against their salary. On selecting the employee we calculate the total advance they've already collected, list the advances with dates, show the total advance, the total salary, and subtract the total advance to show the remaining. This helps management review how much balance is left that month before giving an advance, and avoid over-advancing."

## Why this slice exists

Advances are already happening; nothing records them. `advance`, `deduction` and `loan` appear in no model, column, endpoint or screen, and this slice's predecessor says so explicitly — `specs/012-monthly-salary-run/spec.md:239`: *"Deductions, advances, bonuses, overtime, tax and net pay are out of scope. This is gross attendance pay."*

**That statement is superseded here**, deliberately and with the user's instruction. `docs/product/01-BRD.md:104` still lists *statutory* deductions, bank payments and accounting integration as out of scope, and they remain so. What enters scope is one thing only: money the company hands an employee ahead of payday, and its recovery from that month's salary run.

The problem it solves is a decision made blind. An admin asked for ₹5,000 today has no way to know the same person already took ₹8,000 this month until the month is closed and the figure is already paid.

## Three decisions taken before building

Recorded here because each had a defensible alternative, and the code reads differently depending on which was chosen.

1. **The salary a balance is measured against is `users.monthly_salary`** — the contracted figure — *not* what attendance has earned month-to-date. Chosen by the user for simplicity. The consequence is stated plainly: an employee absent for half the month still shows the full ceiling as available. Month-to-date earnings can be added later as a second line on the same card, reusing `attendanceForPeriod` / `aggregateUnits` / `splitByRate` in `salary-run.service.ts`.
2. **Recovery happens at finalisation**, and a shortfall carries forward. The alternative — a manually-marked repayment ledger — was rejected as a second thing for the admin to remember.
3. **Over-balance warns; it does not block.** The admin confirms and gives a reason. A hard `409` with no way through was rejected: this product flags exceptions for review and never stops the person doing the job.

---

### User Story 1 - See what an employee has already drawn (Priority: P1)

A Company Admin taps **Advances** on the home screen, finds an employee, and sees in one card how much of this month's salary that person has already taken and what is left — plus, underneath, every advance they have ever taken, with dates, amounts and who recorded each one.

**Why this priority**: It is the whole ask. Recording an advance without this is just data entry; the balance and the history are what make it a review.

**Independent Test**: With an employee who has two advances this month and one last month, open their screen and confirm the available figure equals their monthly salary minus this month's advances, and that the history lists all three with correct dates.

**Acceptance Scenarios**:

1. **Given** an employee with a monthly salary and no advances, **When** their screen opens, **Then** available equals their monthly salary and the history says no advance has ever been recorded.
2. **Given** an employee with advances this month, **When** the card is read, **Then** available = monthly salary − the sum of this month's advances, and the subtraction is shown, not just its result.
3. **Given** an employee with **no** monthly salary on record, **When** the card is read, **Then** it says so and shows **no** available figure — never ₹0, which would read as "fully spent".
4. **Given** an employee with advances across several months, **When** the history is read, **Then** each entry shows its date, amount, the salary month it is recovered from, and how much of it has been recovered.
5. **Given** any employee, **When** the card is read, **Then** it also shows the all-time total advanced and how many advances that is — the habit the feature exists to surface.
6. **Given** an advance voided before 2026-12-11, **When** the history is read, **Then** it is visibly struck through with its reason, and it contributes to no total.

---

### User Story 2 - Record an advance, with a guard-rail (Priority: P1)

The admin enters an amount. If it is within the available balance it is recorded. If it is above, the screen says by how much, requires a reason, and only then records it — marked as an override.

**Why this priority**: The recording and the guard-rail are one action. A form that accepts any number without comment would reproduce on a screen the exact problem the paper register already has.

**Independent Test**: Enter an amount below the balance and confirm it saves; enter one above and confirm the warning names the shortfall, the reason becomes mandatory, and the stored row is marked as an override.

**Acceptance Scenarios**:

1. **Given** an amount within the balance, **When** it is recorded, **Then** it appears in the history and the available figure drops by exactly that amount.
2. **Given** an amount above the balance, **When** save is attempted, **Then** the server refuses with the **server's own** available figure, and the client does not decide for itself that the amount is acceptable.
3. **Given** that refusal, **When** a reason is given and the override is confirmed, **Then** the advance is recorded and marked as exceeding the balance.
4. **Given** the override is confirmed with **no** reason, **Then** it is refused — the reason is what makes the override reviewable.
5. **Given** the same `Idempotency-Key` is replayed, **Then** exactly one advance exists and the second call replays the first response. A double-tap must never cost an employee money twice.
6. **Given** a date in the future, **Then** it is refused.
7. **Given** a deactivated employee, **Then** a new advance is refused, though their existing ones stay visible.

---

### User Story 3 - Recover the advance from the salary run (Priority: P1)

When the admin finalises a month, that month's advances come out of what each employee is paid. The run still shows the gross it always showed; beneath it, what advances took and what is left net. If an employee's gross cannot cover their advances, the remainder carries into the next month rather than producing negative pay.

**Why this priority**: Without recovery the balance degrades every month and the feature stops meaning anything by its third month.

**Independent Test**: Record two advances in a month, finalise it, and confirm net = gross − recovered, that recovery stopped at the employee's gross, and that any remainder is still outstanding next month.

**Acceptance Scenarios**:

1. **Given** a draft run, **When** it is read, **Then** the advance figure is shown as a **projection** of what finalising would recover.
2. **Given** a run is finalised, **When** it is re-read, **Then** the advance figure is read from the settlement rows written at finalisation and never moves again.
3. **Given** an employee whose advances exceed their gross, **When** the month finalises, **Then** recovery stops at their gross, net is never negative, and the remainder stays outstanding.
3a. **Given** a finalised month is regenerated and finalised again as v2, **When** v2 is read, **Then** it restates the full recovery (not merely the remainder), and **When** v1 is re-read, **Then** its own figures are unchanged.
3b. **Given** that v2 while still a draft, **When** its projected recovery is read, **Then** it equals what finalising will produce.
4. **Given** such a remainder, **When** the next month finalises, **Then** it is recovered there — oldest advance first.
5. **Given** a finalised month, **When** an advance is dated into it, **Then** it is refused: that month's net is as frozen as its gross.
6. **Given** a finalised month's attendance is later amended, **Then** the finalised run's gross **and** its recovered figure are both unchanged.

---

### User Story 4 - Correct a mistake (Priority: P2)

An advance recorded in error is **edited** or **deleted** by the admin. Editing rewrites the amount, date and reason in place; deleting removes the row outright. An advance a finalised run has already recovered can be neither.

> **Superseded 2026-12-11.** This story originally specified **voiding** — a struck-through row kept on file with a reason — and FR-ADV-027 forbade deletion outright. The product owner asked for edit and delete instead, and chose a hard delete over a hidden row with both consequences stated: a mistaken delete is unrecoverable, and the month's figures can no longer be reconstructed from the ledger alone. The audit event (actor, timestamp, advance id) is the only surviving trace. Rows voided before this change stay readable and stay excluded from every total; nothing re-opens them.

**Why this priority**: Data entry produces mistakes, and the alternative is an admin asking for a database edit. P2 because the ledger is usable without it.

**Acceptance Scenarios**:

1. **Given** an outstanding advance, **When** its amount is edited, **Then** every total reflects the new amount and the old one is gone from the screen.
2. **Given** an edit that would exceed the available balance, **Then** it is refused unless the admin acknowledges it with a reason — and the balance it is weighed against EXCLUDES the advance being edited.
3. **Given** an outstanding advance, **When** it is deleted, **Then** it disappears from the history and from every total.
4. **Given** an advance a finalised run has recovered, **When** an edit or a delete is attempted, **Then** it is refused — recovered money cannot be un-recovered by changing the row it came from.
5. **Given** an edit that moves an advance into or out of a finalised month, **Then** it is refused.

---

---

### User Story 5 - A payslip an employee can argue from (Priority: P2)

The admin exports the PDF and hands it over. It opens at the **top of the page**, states the month's full salary, subtracts what absence cost and what was never marked, shows what was earned, subtracts the advances, and ends with what is actually payable — then itemises each of those deductions underneath, including which day each advance was taken on.

**Why this priority**: it is the only document the employee sees, and they have no login to check it against. A figure they cannot follow is a dispute.

**Acceptance Scenarios**:

1. **Given** any payslip, **When** it is opened, **Then** its content begins at the top margin — a draft's watermark sits behind the text, never pushing it down the page.
2. **Given** a month with deductions, **When** the calculation is read, **Then** it runs: total salary for the month → less unpaid leave and absence → less sessions not marked → earned → less advance collected → salary to pay, and each line's figures reconcile.
3. **Given** an employee present every session with no advance, **When** the payslip is read, **Then** no zero rows and no repeated intermediate total appear.
4. **Given** a day where both sessions were unpaid, **When** the list is read, **Then** it is **one** "full day" entry, not two half-day lines.
5. **Given** a day where only one session was unpaid, **When** the list is read, **Then** it reads as a half day and names which session.
6. **Given** advances were recovered, **When** the payslip is read, **Then** each one's date and amount is listed and they sum to the figure the calculation subtracted.
7. **Given** weekly offs in the month, **When** the payslip is read, **Then** they are **not** listed — only holidays are.
8. **Given** a deduction for unmarked sessions, **When** the list beneath is read, **Then** the days it refers to are named, so the figure is never unaccountable.

### Edge Cases

- **An employee with no monthly salary on record.** No ceiling, therefore no balance and no over-balance warning. The advance can still be recorded; the card says why there is no figure.
- **Two admins recording for the same person at once.** Each gets its own row; the second sees the first in its response. The balance is read inside the same transaction as the write, so neither overwrites the other's.
- **An advance dated in a month with no salary run at all.** Allowed — most advances are taken before the month has been run.
- **An advance larger than the employee's entire gross.** Recorded (with the override), recovered up to the gross, remainder carried.
- **An employee deactivated while still owing.** They stay on the roster with their outstanding visible; no new advance can be recorded. A screen that hid them would hide the debt.
- **The System Admin.** Never appears — they are not a member of any company's staff.
- **A year boundary.** "Every period up to and including this one" is compared as a single ordinal (`year × 12 + month`), so December→January carries forward correctly.

## Requirements

### Reaching the ledger

- **FR-ADV-001**: An **Advances** tile on the Company Admin home screen MUST open the advance roster. It is a sibling of Salary, not a control inside it: the salary run opens on the **previous** month and advances concern the **current** one.
- **FR-ADV-002**: Only a Company Admin MUST reach any advance screen or route. Not the Manager, at any level, including read.
- **FR-ADV-003**: An admin MUST see only their own company's advances, enforced by both isolation layers.

### The roster

- **FR-ADV-004**: The roster MUST list every non-System-Admin user in the company, including deactivated ones, cursor-paginated and searchable by name.
- **FR-ADV-005**: Each row MUST show the available balance, what has been advanced this month, and what is still outstanding across all months.
- **FR-ADV-006**: The company-wide outstanding and the number of employees it is spread across MUST be computed by the server across the whole company, **never** summed from the page on screen.

### The balance

- **FR-ADV-007**: `availableNow` MUST be `users.monthly_salary − (this period's non-voided advances)`.
- **FR-ADV-008**: When `monthly_salary` is null, `availableNow` MUST be null and MUST be rendered as "no monthly salary on record" — **never** as ₹0.
- **FR-ADV-009**: `advancedThisPeriod` MUST count the **full** amount of this period's advances, not what is left of them: recovering an advance later does not grant a fresh allowance for the same month.
- **FR-ADV-010**: `outstandingTotal` MUST be `Σ (amount − recovered)` over every non-voided advance in every period.
- **FR-ADV-011**: The lifetime total and count MUST be shown — they are the habit the feature exists to surface.
- **FR-ADV-012**: Every figure MUST be computed and stored by the server and travel as a decimal **string**. The client MUST perform no monetary arithmetic.

### Recording

- **FR-ADV-013**: The salary month an advance is recovered from MUST be derived server-side from its date via `CompanyClock`, never sent by the client.
- **FR-ADV-014**: An omitted date MUST mean the company's today, in the company's timezone, never the device's.
- **FR-ADV-015**: An amount above the available balance MUST be refused with `SALARY_ADVANCE_EXCEEDS_BALANCE`, carrying the **server's** available figure, unless the request carries an explicit acknowledgement **and** a reason.
- **FR-ADV-016**: An acknowledged override MUST be stored with `exceededBalance: true`, set from the server's own arithmetic — an acknowledgement on an amount that did not exceed anything MUST NOT mark the row.
- **FR-ADV-017**: Recording MUST require an `Idempotency-Key`.
- **FR-ADV-018**: A future date, a non-positive amount, a deactivated employee, or a period whose latest run is finalised MUST each be refused.

### Recovery

- **FR-ADV-019**: Finalising a salary run MUST recover advances **inside the same transaction** that locks it.
- **FR-ADV-020**: Recovery MUST consider every period **up to and including** the run's, oldest advance first — that is the carry-forward.
- **FR-ADV-021**: Recovery MUST be capped at each employee's `SalaryRunLine.amount`. Net pay MUST never be negative, and an uncovered remainder MUST stay outstanding rather than failing the run.
- **FR-ADV-022**: A recovery MUST be written as a row, never as an update to the advance. Outstanding is `amount − Σ settlements`, derived on read.
- **FR-ADV-023**: A **finalised** run's deduction MUST be read from those rows; a **draft** run's MUST be projected from current outstanding advances and MUST be labelled as provisional on every screen and on the payslip.
- **FR-ADV-024**: `SalaryRun.grossTotal` and every `SalaryRunLine` MUST be unchanged by this feature. Advances subtract **beside** the gross, never from it (FR-028, BR-24).
- **FR-ADV-024a**: Finalising a **new version** of a month MUST supersede the recoveries its earlier versions made, so the versions' recoveries **replace** rather than sum. An earlier version MUST still read with the figures it was finalised with.
- **FR-ADV-024b**: A draft's projected recovery MUST equal what finalising that draft will actually recover, including for a month being re-versioned.

### Correction

- **FR-ADV-025**: Editing an advance MUST re-derive its salary month from the edited date, and MUST re-check the available balance with that advance EXCLUDED from the month's drawn total.
- **FR-ADV-026**: An advance with any settlement against it MUST NOT be editable or deletable.
- **FR-ADV-026b**: An edit MUST be refused when it would move an advance into, or out of, a finalised month.
- **FR-ADV-027**: Deleting an advance MUST remove the row. Nothing MUST delete a settlement row. *(Superseded 2026-12-11 — see User Story 4.)*

### Record-keeping

- **FR-ADV-028**: Recording, editing and deleting MUST each be audited with the actor and the advance id. For a delete this audit event is the ONLY surviving record.
- **FR-ADV-029**: `note` and `voidReason` MUST be redacted from every log line (Constitution rule 9).

#### The payslip's salary calculation

- **FR-ADV-033**: The payslip MUST begin at the top of the page. The draft watermark MUST sit behind the content and MUST NOT displace it.
- **FR-ADV-034**: The calculation MUST read **total salary for the month → less unpaid leave and absence → less sessions not marked → earned → less advance collected → salary to pay**.
- **FR-ADV-035**: The month's full salary MUST be computed from the half-day rate **effective on each date** — every calendar day of the period at two sessions — not read from `User.monthlySalary`. This is what makes `full − unpaid = earned` land exactly on the figure the run stored, so the payslip and board 4.13 can never fail to reconcile.
- **FR-ADV-036**: Unpaid leave/absence and never-marked sessions MUST be **separate lines**. Both reduce pay identically, but they are different claims about a person and only one is about the employee.
- **FR-ADV-037**: A line whose figure is zero MUST be omitted, and the intermediate "earned" line MUST be omitted when no attendance deduction precedes it.
- **FR-ADV-038**: Unpaid sessions MUST be listed **one line per day** — both sessions of a date collapse to a single full-day entry, one session reads as a half day naming the session.
- **FR-ADV-039**: **Weekly offs MUST NOT be listed on the payslip**; holidays MUST be. A weekly off is the ordinary shape of the week, and five a month crowd out what the employee reads. Both remain on the detail screen, where FR-035 requires them.
- **FR-ADV-040**: Days with **no attendance row at all** MUST be named, so the "sessions not marked" deduction always points at something. Listing only partially-marked days left the document deducting for 40 half-days and reporting "none".
- **FR-ADV-041**: Advances MUST be itemised with the date and amount of each, the same way late arrivals are, and MUST sum to the total the calculation subtracted. The calculation itself carries only the total.
- **FR-ADV-042**: Every figure on the payslip MUST also be visible on the employee detail screen (FR-041).

### Fidelity

- **FR-ADV-030**: Neither screen has a board. Both MUST be built in the visual language of board 4.13 and the admin screens around it, inventing no new style — the precedent FR-047 set for the salary employee detail.
- **FR-ADV-031**: The salary run, the employee detail and the payslip MUST show Gross / less advance / Net **only when there is a deduction**, so a company that gives no advances sees board 4.13 exactly as it was.

## Key Entities

- **Salary advance** *(created)*: one company, one employee, one salary month, a date, an amount, an optional reason, whether it overrode the balance, the monthly salary as it stood, and who recorded it. Editable and deletable while unrecovered; frozen once a finalised run has taken money against it.
- **Salary advance settlement** *(created)*: this much of this advance came out of this run. Written once by finalisation, never updated, never deleted.
- **Salary run** *(referenced; never modified by this feature)*: supplies the per-employee gross that caps recovery, and the lock that closes a month to new advances.
- **User** *(referenced)*: `monthly_salary` is the ceiling; it has no history, which is why each advance snapshots it.

## Success Criteria

- **SC-ADV-001**: An admin can go from the home screen to any employee's advance balance in two taps.
- **SC-ADV-002**: For 100% of employees, available = monthly salary − this month's advances, reconcilable by hand from the history.
- **SC-ADV-003**: Zero advances can be recorded above the balance without a reason on the record.
- **SC-ADV-004**: Zero finalised runs change any figure — gross or net — after any later attendance, rate or advance activity.
- **SC-ADV-005**: Zero salary runs produce a negative net for any employee, at any ratio of advance to gross.
- **SC-ADV-006**: A remainder uncovered in one month is recovered in the next, in 100% of cases, without any manual step.
- **SC-ADV-007**: A replayed `Idempotency-Key` produces exactly one advance, 100% of the time.
- **SC-ADV-008**: Zero free-text reasons appear in any log line.
