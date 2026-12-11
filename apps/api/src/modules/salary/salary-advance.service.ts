import { Injectable } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import { AppError } from '@field-sales/shared';

import type { TransactionClsStore } from '../../common/interceptors/transaction.interceptor';
import { CompanyClock } from '../../infra/time/company-clock.service';

const prisma = new PrismaClient();

type AdvanceTx = Pick<
  PrismaClient,
  | 'salaryAdvance'
  | 'salaryAdvanceSettlement'
  | 'salaryRun'
  | 'salaryRunLine'
  | 'user'
  | 'company'
  | '$executeRaw'
>;

/**
 * The slice of a transaction client the recovery methods need.
 *
 * Narrower than {@link AdvanceTx}, and passed IN rather than read from CLS,
 * because `SalaryRunService.getLineForServing` opens its own transaction for
 * the `@Public()` payslip route — `set_config(..., true)` is transaction-
 * local, so a CLS lookup there would reach a different (or no) transaction
 * and RLS would hide every row.
 */
export type AdvanceLedgerTx = Pick<
  PrismaClient,
  'salaryAdvance' | 'salaryAdvanceSettlement' | 'salaryRun' | 'salaryRunLine'
>;

const MONTH_LABELS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const ZERO = new Prisma.Decimal(0);

interface RecoverableAdvance {
  id: string;
  amount: Prisma.Decimal;
  settled: Prisma.Decimal;
  advanceDate: string;
  note: string | null;
}

/** One `(employee, advance, amount)` decision made by {@link SalaryAdvanceService.allocate}. */
interface Allocation {
  userId: string;
  advanceId: string;
  advanceDate: string;
  note: string | null;
  amount: Prisma.Decimal;
}

export interface AdvancePeriod {
  year: number;
  month: number;
  label: string;
}

export interface AdvanceEmployeeListItem {
  userId: string;
  name: string;
  status: 'ACTIVE' | 'INACTIVE';
  /** `monthlySalary - advancedThisPeriod`; null when there is no salary on record. */
  availableNow: string | null;
  advancedThisPeriod: string;
  /** Still to be recovered, across every period. */
  outstanding: string;
  monthlySalary: string | null;
}

export interface AdvanceEmployeeListResult {
  items: AdvanceEmployeeListItem[];
  nextCursor: string | null;
  period: AdvancePeriod;
  /** Every employee's outstanding, summed — the Advances tile's subtitle. */
  companyOutstanding: string;
  /** How many people that is spread across, so "₹0" and "nobody owes" read differently. */
  employeesWithOutstanding: number;
}

export interface AdvanceHistoryEntry {
  id: string;
  advanceDate: string;
  period: AdvancePeriod;
  amount: string;
  /** How much of this advance has been recovered by a finalised run. */
  settledAmount: string;
  /** `amount - settledAmount`, or `0.00` once voided. */
  outstanding: string;
  note: string | null;
  exceededBalance: boolean;
  monthlySalarySnapshot: string | null;
  status: 'OUTSTANDING' | 'VOIDED';
  recordedByName: string | null;
  recordedAt: Date;
  voidedAt: Date | null;
  voidedByName: string | null;
  voidReason: string | null;
  /**
   * Both false once a finalised run has recovered anything against this
   * advance. Money already taken out of someone's pay cannot be restated by
   * editing or removing the row it came from — the correction is a fresh
   * advance, recorded like any other.
   *
   * `canEdit` is additionally false for a VOIDED row: those predate the move
   * to edit/delete and are kept readable, not re-openable.
   */
  canEdit: boolean;
  canDelete: boolean;
}

/**
 * One advance a run recovered against, as the payslip and the employee
 * detail list it — "which day, how much", the same shape the late-arrival
 * list uses (FR-ADV-032).
 *
 * `amount` is what THIS RUN took from that advance, not the advance's own
 * amount: a ₹6,000 advance a ₹4,000 month could only partly cover appears
 * here as ₹4,000, and the rest shows up against the next month that can
 * afford it.
 */
export interface RunAdvanceItem {
  advanceId: string;
  advanceDate: string;
  amount: string;
  note: string | null;
}

export interface AdvanceEmployeeView {
  userId: string;
  employeeName: string;
  status: 'ACTIVE' | 'INACTIVE';
  period: AdvancePeriod;
  /** `users.monthly_salary` — null means "none on record", which is NOT zero. */
  monthlySalary: string | null;
  advancedThisPeriod: string;
  /** Null exactly when `monthlySalary` is: with no ceiling there is no balance. */
  availableNow: string | null;
  outstandingTotal: string;
  /** Every advance this person has ever taken — the habit, not the month. */
  lifetimeTotal: string;
  lifetimeCount: number;
  /** True when this month's run is already finalised, so nothing may be added to it. */
  periodFinalised: boolean;
  history: { items: AdvanceHistoryEntry[]; nextCursor: string | null };
}

/**
 * Backs the four `/salary-advances` routes (013-salary-advances), and owns
 * the recovery half of `SalaryRunService.finalise`.
 *
 * **A two-table ledger, and that shape is the whole design.** `SalaryAdvance`
 * is the debit; `SalaryAdvanceSettlement` is the credit. Outstanding is
 * `amount - sum(settlements)` — derived on read, never stored, never
 * overwritten. Everything awkward about advances falls out of that for free:
 * a month that can only afford part of an advance, a remainder that carries
 * into the next month, and a finalised run whose deduction is as frozen as
 * its gross, because it is frozen as rows rather than recomputed.
 *
 * Three invariants hold this file together:
 *
 * 1. **The server owns the balance.** `availableNow` is computed here, from
 *    `users.monthly_salary` and this period's advances. The client never
 *    sends a balance and can never assert that an amount clears one — it can
 *    only acknowledge the warning this service raised
 *    (Constitution rule 1).
 * 2. **Recovery is capped at the run's gross, never at `monthlySalary`.**
 *    Those are two different numbers — a contracted salary and what
 *    attendance actually earned — and only the second is money the run has
 *    to pay out. Capping at the first would let a run pay negative.
 * 3. **Nothing here rewrites a figure.** A settlement is inserted, never
 *    updated. A correction is a void plus a new advance, never an edit
 *    (Constitution rule 4).
 */
@Injectable()
export class SalaryAdvanceService {
  constructor(
    private readonly cls: ClsService<TransactionClsStore>,
    private readonly clock: CompanyClock,
  ) {}

  private tx(): AdvanceTx {
    const store = this.cls.get();
    return (store?.tx as AdvanceTx | undefined) ?? prisma;
  }

  private async scopeToCaller(companyId: string): Promise<AdvanceTx> {
    const tx = this.tx();
    await tx.$executeRaw`SELECT set_config('app.company_id', ${companyId}, true)`;
    this.cls.set('companyId', companyId);
    return tx;
  }

  /** The company-LOCAL calendar date — never a client-supplied or device date. */
  private async todayFor(tx: AdvanceTx, companyId: string): Promise<string> {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { timezone: true },
    });
    return this.clock.businessDate(company?.timezone ?? 'Asia/Kolkata');
  }

  private period(year: number, month: number): AdvancePeriod {
    return { year, month, label: `${MONTH_LABELS[month - 1]} ${year}` };
  }

  /**
   * A period as a single comparable integer.
   *
   * Carry-forward needs "every period up to and including this one", and
   * comparing `(year, month)` pairs in application code is where off-by-one
   * bugs at a year boundary live. One number has no boundary.
   */
  private periodOrdinal(year: number, month: number): number {
    return year * 12 + month;
  }

  // ───────────────────────────────────────────────────────────────────────
  // Reads
  // ───────────────────────────────────────────────────────────────────────

  /**
   * `GET /salary-advances/employees` — the roster with each person's balance.
   *
   * The roster is **every non-system user in the company**, not the salary
   * run's attendance-derived roster. An advance is asked for before any
   * attendance exists for the month, and a new joiner asking in their first
   * week must be findable.
   *
   * Inactive people are listed rather than filtered out: someone who has left
   * owing money still owes it, and a screen that hides them hides the debt.
   * {@link record} refuses to give them a *new* advance.
   */
  async listEmployees(
    companyId: string,
    query: { cursor?: string; limit: number; search?: string },
  ): Promise<AdvanceEmployeeListResult> {
    const tx = await this.scopeToCaller(companyId);
    const today = await this.todayFor(tx, companyId);
    const { year, month } = this.clock.periodOf(today);

    const where: Prisma.UserWhereInput = {
      role: { key: { not: 'SYSTEM_ADMIN' } },
      ...(query.search
        ? { name: { contains: query.search, mode: 'insensitive' } }
        : {}),
    };

    const rows = await tx.user.findMany({
      where,
      take: query.limit,
      ...(query.cursor ? { skip: 1, cursor: { id: query.cursor } } : {}),
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        name: true,
        status: true,
        monthlySalary: true,
      },
    });

    const balances = await this.balancesFor(
      tx,
      rows.map((row) => row.id),
      year,
      month,
    );

    const items = rows.map((row) => {
      const balance = balances.get(row.id);
      const advancedThisPeriod = balance?.advancedThisPeriod ?? ZERO;
      return {
        userId: row.id,
        name: row.name,
        status: row.status,
        monthlySalary: row.monthlySalary?.toFixed(2) ?? null,
        advancedThisPeriod: advancedThisPeriod.toFixed(2),
        availableNow:
          row.monthlySalary === null
            ? null
            : row.monthlySalary.minus(advancedThisPeriod).toFixed(2),
        outstanding: (balance?.outstanding ?? ZERO).toFixed(2),
      };
    });

    // The company-wide figure is deliberately NOT a sum of `items`: this page
    // is 20 people and the tile speaks for the whole company. Summing the
    // page would quietly understate the debt the moment a 21st person owes.
    const companyTotals = await this.companyOutstanding(tx);

    return {
      items,
      nextCursor:
        rows.length === query.limit
          ? (rows[rows.length - 1]?.id ?? null)
          : null,
      period: this.period(year, month),
      companyOutstanding: companyTotals.total.toFixed(2),
      employeesWithOutstanding: companyTotals.employees,
    };
  }

  /** `GET /salary-advances/employees/:userId` — the balance card and history. */
  async getEmployee(
    companyId: string,
    userId: string,
    query: { cursor?: string; limit: number },
  ): Promise<AdvanceEmployeeView> {
    const tx = await this.scopeToCaller(companyId);
    const today = await this.todayFor(tx, companyId);
    const { year, month } = this.clock.periodOf(today);

    const user = await tx.user.findFirst({
      where: { id: userId, role: { key: { not: 'SYSTEM_ADMIN' } } },
      select: { id: true, name: true, status: true, monthlySalary: true },
    });
    if (!user) {
      throw new AppError('NOT_FOUND', 'Employee not found.');
    }

    const balance = await this.balanceFor(tx, userId, year, month);
    const history = await this.historyFor(tx, userId, query);
    const periodFinalised = await this.isPeriodFinalised(tx, year, month);

    return {
      userId: user.id,
      employeeName: user.name,
      status: user.status,
      period: this.period(year, month),
      monthlySalary: user.monthlySalary?.toFixed(2) ?? null,
      advancedThisPeriod: balance.advancedThisPeriod.toFixed(2),
      availableNow:
        user.monthlySalary === null
          ? null
          : user.monthlySalary.minus(balance.advancedThisPeriod).toFixed(2),
      outstandingTotal: balance.outstanding.toFixed(2),
      lifetimeTotal: balance.lifetimeTotal.toFixed(2),
      lifetimeCount: balance.lifetimeCount,
      periodFinalised,
      history,
    };
  }

  // ───────────────────────────────────────────────────────────────────────
  // Commands
  // ───────────────────────────────────────────────────────────────────────

  /**
   * `POST /salary-advances` — record an advance.
   *
   * The over-balance path is the interesting one. The server computes the
   * balance, and an amount above it is refused with
   * `SALARY_ADVANCE_EXCEEDS_BALANCE` **carrying the available figure in the
   * message**, so the admin sees the server's number rather than the possibly
   * stale one on their screen. Re-sending with `acknowledgeExceedsBalance`
   * and a reason records it with `exceededBalance: true`.
   *
   * A hard block was considered and rejected: this product flags exceptions
   * for review and never stops the person doing the job. What it does insist
   * on is that the override leaves a trace.
   */
  async record(
    companyId: string,
    actorId: string,
    input: {
      userId: string;
      amount: string;
      advanceDate?: string;
      note?: string;
      acknowledgeExceedsBalance?: boolean;
    },
  ): Promise<AdvanceEmployeeView> {
    const tx = await this.scopeToCaller(companyId);
    const today = await this.todayFor(tx, companyId);
    const advanceDate = input.advanceDate ?? today;

    if (advanceDate > today) {
      throw new AppError(
        'VALIDATION_FAILED',
        'An advance cannot be dated in the future.',
        [
          {
            path: 'advanceDate',
            message: 'An advance cannot be dated in the future.',
          },
        ],
      );
    }

    const amount = new Prisma.Decimal(input.amount);
    if (amount.lessThanOrEqualTo(ZERO)) {
      throw new AppError('VALIDATION_FAILED', 'Enter an amount above zero.', [
        { path: 'amount', message: 'Enter an amount above zero.' },
      ]);
    }

    const user = await tx.user.findFirst({
      where: { id: input.userId, role: { key: { not: 'SYSTEM_ADMIN' } } },
      select: { id: true, status: true, monthlySalary: true },
    });
    if (!user) {
      throw new AppError('NOT_FOUND', 'Employee not found.');
    }
    if (user.status === 'INACTIVE') {
      throw new AppError(
        'ACCOUNT_INACTIVE',
        'This employee is deactivated, so a new advance cannot be recorded against them.',
      );
    }

    const { year, month } = this.clock.periodOf(advanceDate);

    // FR-028 reaches this far. A finalised run's net pay is as frozen as its
    // gross, so an advance cannot be back-dated into the month it paid —
    // there is no longer a run that could recover it.
    if (await this.isPeriodFinalised(tx, year, month)) {
      throw new AppError(
        'SALARY_ADVANCE_PERIOD_FINALISED',
        `${this.period(year, month).label} has already been finalised. Record this against the current month instead.`,
      );
    }

    const balance = await this.balanceFor(tx, user.id, year, month);
    const available =
      user.monthlySalary === null
        ? null
        : user.monthlySalary.minus(balance.advancedThisPeriod);

    const exceeds = available !== null && amount.greaterThan(available);
    if (exceeds && input.acknowledgeExceedsBalance !== true) {
      const over = amount.minus(available);
      throw new AppError(
        'SALARY_ADVANCE_EXCEEDS_BALANCE',
        `Only ₹${available.toFixed(2)} is available this month — this is ₹${over.toFixed(2)} more. Give a reason to record it anyway.`,
        [
          {
            path: 'amount',
            message: `Exceeds the available balance of ₹${available.toFixed(2)} by ₹${over.toFixed(2)}.`,
          },
        ],
      );
    }

    await tx.salaryAdvance.create({
      data: {
        companyId,
        userId: user.id,
        periodYear: year,
        periodMonth: month,
        advanceDate: this.clock.toDateColumn(advanceDate),
        amount,
        note: input.note ?? null,
        // From the balance the SERVER computed, never from the client's
        // acknowledgement — a client that acknowledges an override that was
        // not needed does not get one recorded.
        exceededBalance: exceeds,
        monthlySalarySnapshot: user.monthlySalary,
        recordedByUserId: actorId,
      },
    });

    return this.getEmployee(companyId, user.id, { limit: 20 });
  }

  /**
   * `PATCH /salary-advances/:id` — correct an advance entered wrongly.
   *
   * Permitted only while nothing has been recovered against it. Money a
   * finalised run already took out of someone's pay cannot be restated by
   * editing the row it came from — the correction for that is a fresh
   * advance in the other direction, recorded like any other.
   *
   * The edited date can move the advance into a different salary month, so
   * the period is recomputed from it and the destination month is checked for
   * finalisation exactly as recording does. Both months matter: a row cannot
   * leave a finalised month either, or that month's figures would change
   * after the fact.
   */
  async updateAdvance(
    companyId: string,
    advanceId: string,
    input: {
      amount: string;
      advanceDate?: string;
      note?: string | null;
      acknowledgeExceedsBalance?: boolean;
    },
  ): Promise<AdvanceEmployeeView> {
    const tx = await this.scopeToCaller(companyId);

    const advance = await tx.salaryAdvance.findFirst({
      where: { id: advanceId },
      select: {
        id: true,
        userId: true,
        status: true,
        advanceDate: true,
        periodYear: true,
        periodMonth: true,
        monthlySalarySnapshot: true,
        _count: { select: { settlements: true } },
      },
    });
    if (!advance) {
      throw new AppError('NOT_FOUND', 'Advance not found.');
    }
    if (advance.status === 'VOIDED') {
      throw new AppError(
        'SALARY_ADVANCE_ALREADY_VOIDED',
        'This advance was voided, so it can no longer be edited. Delete it, or record a new advance.',
      );
    }
    if (advance._count.settlements > 0) {
      throw new AppError(
        'SALARY_ADVANCE_ALREADY_SETTLED',
        'This advance has already been recovered from a finalised salary run, so it cannot be edited. Record a new advance to correct it.',
      );
    }

    const today = await this.todayFor(tx, companyId);
    const advanceDate =
      input.advanceDate ?? advance.advanceDate.toISOString().slice(0, 10);

    if (advanceDate > today) {
      throw new AppError(
        'VALIDATION_FAILED',
        'An advance cannot be dated in the future.',
        [
          {
            path: 'advanceDate',
            message: 'An advance cannot be dated in the future.',
          },
        ],
      );
    }

    const amount = new Prisma.Decimal(input.amount);
    if (amount.lessThanOrEqualTo(ZERO)) {
      throw new AppError('VALIDATION_FAILED', 'Enter an amount above zero.', [
        { path: 'amount', message: 'Enter an amount above zero.' },
      ]);
    }

    const { year, month } = this.clock.periodOf(advanceDate);

    // The month it is LEAVING, when the edit moves it. A finalised month's
    // net pay is as frozen as its gross, so a row cannot be taken out of one
    // any more than it can be put into one.
    if (
      (advance.periodYear !== year || advance.periodMonth !== month) &&
      (await this.isPeriodFinalised(
        tx,
        advance.periodYear,
        advance.periodMonth,
      ))
    ) {
      throw new AppError(
        'SALARY_ADVANCE_PERIOD_FINALISED',
        `${this.period(advance.periodYear, advance.periodMonth).label} has already been finalised, so this advance cannot be moved out of it.`,
      );
    }

    // And the month it is MOVING INTO — the same check recording makes.
    if (await this.isPeriodFinalised(tx, year, month)) {
      throw new AppError(
        'SALARY_ADVANCE_PERIOD_FINALISED',
        `${this.period(year, month).label} has already been finalised. Record this against the current month instead.`,
      );
    }

    const user = await tx.user.findFirst({
      where: { id: advance.userId },
      select: { id: true, monthlySalary: true },
    });
    if (!user) {
      throw new AppError('NOT_FOUND', 'Employee not found.');
    }

    // THIS advance left out: the new amount is weighed against the month
    // without the amount it replaces, so raising ₹100 to ₹150 is measured as
    // ₹150 drawn, not ₹250.
    const balance = await this.balanceFor(tx, user.id, year, month, advance.id);
    const available =
      user.monthlySalary === null
        ? null
        : user.monthlySalary.minus(balance.advancedThisPeriod);

    const exceeds = available !== null && amount.greaterThan(available);
    if (exceeds && input.acknowledgeExceedsBalance !== true) {
      const over = amount.minus(available);
      throw new AppError(
        'SALARY_ADVANCE_EXCEEDS_BALANCE',
        `Only ₹${available.toFixed(2)} is available this month — this is ₹${over.toFixed(2)} more. Give a reason to record it anyway.`,
        [
          {
            path: 'amount',
            message: `Exceeds the available balance of ₹${available.toFixed(2)} by ₹${over.toFixed(2)}.`,
          },
        ],
      );
    }

    await tx.salaryAdvance.update({
      where: { id: advance.id },
      data: {
        advanceDate: this.clock.toDateColumn(advanceDate),
        periodYear: year,
        periodMonth: month,
        amount,
        note: input.note ?? null,
        exceededBalance: exceeds,
        // The snapshot stays as it was recorded ONLY while the advance stays
        // in its own month. Moved to another month it is answering a
        // different question — "what was the salary this was drawn against" —
        // so it is retaken.
        monthlySalarySnapshot:
          advance.periodYear === year && advance.periodMonth === month
            ? advance.monthlySalarySnapshot
            : user.monthlySalary,
      },
    });

    return this.getEmployee(companyId, advance.userId, { limit: 20 });
  }

  /**
   * `DELETE /salary-advances/:id` — remove an advance entirely.
   *
   * A hard delete: the row goes, and the audit entry naming the actor is the
   * only trace left. Chosen deliberately over the struck-through reversal
   * this ledger shipped with, so an entry that should never have existed
   * stops cluttering the admin's history list.
   *
   * Refused once anything has been recovered against it. That is not a
   * policy preference — `SalaryAdvanceSettlement` rows point at this one, a
   * finalised payslip already deducted the money, and removing the row would
   * leave that run unable to account for a deduction it made.
   */
  async deleteAdvance(
    companyId: string,
    advanceId: string,
  ): Promise<AdvanceEmployeeView> {
    const tx = await this.scopeToCaller(companyId);

    const advance = await tx.salaryAdvance.findFirst({
      where: { id: advanceId },
      select: {
        id: true,
        userId: true,
        _count: { select: { settlements: true } },
      },
    });
    if (!advance) {
      throw new AppError('NOT_FOUND', 'Advance not found.');
    }
    if (advance._count.settlements > 0) {
      throw new AppError(
        'SALARY_ADVANCE_ALREADY_SETTLED',
        'This advance has already been recovered from a finalised salary run, so it cannot be deleted. Record a new advance to correct it.',
      );
    }

    await tx.salaryAdvance.delete({ where: { id: advance.id } });

    return this.getEmployee(companyId, advance.userId, { limit: 20 });
  }

  // ───────────────────────────────────────────────────────────────────────
  // Recovery — called by SalaryRunService.finalise, inside its transaction
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Recover what this run can, and write the settlement rows that freeze it.
   *
   * Runs **inside `finalise`'s transaction**, so either the run locks and the
   * advances are recovered or neither happens.
   *
   * Two rules, and both matter:
   *
   * - **Every period up to and including this one is in scope**, not just this
   *   one. That is what makes carry-forward work: last month's unrecovered
   *   remainder is picked up here without a single row having been rewritten
   *   when it was left behind.
   * - **The cap is the employee's `SalaryRunLine.amount`** — what attendance
   *   actually earned them — so a run can never pay negative. Whatever is not
   *   covered simply stays outstanding for next month.
   *
   * Oldest advance first, so the debt an employee has carried longest is the
   * one that clears first.
   */
  async settleForRun(
    tx: AdvanceLedgerTx,
    companyId: string,
    runId: string,
  ): Promise<void> {
    const run = await tx.salaryRun.findFirst({
      where: { id: runId },
      select: { id: true, periodYear: true, periodMonth: true },
    });
    if (!run) {
      return;
    }

    const lines = await tx.salaryRunLine.findMany({
      where: { salaryRunId: runId },
      select: { userId: true, amount: true },
    });
    if (lines.length === 0) {
      return;
    }

    // **Supersede what an earlier VERSION of this same month recovered,
    // before computing anything.** A run is versioned: finalising v2 of
    // November restates the month and v1 stays readable. Without this step
    // the two versions' recoveries would SUM rather than replace — v1 takes
    // ₹4,000 of a ₹6,000 advance, v2 then takes only the remaining ₹2,000,
    // and an admin paying against v2 hands over money the month's gross had
    // already been consumed by. The advance ledger never over-recovers
    // either way (the per-advance cap holds), which is precisely why this is
    // invisible from the ledger side and only wrong on the run.
    //
    // Append-only, as `attendance` amendments are: nothing is deleted and no
    // amount changes — the flag flips and the superseding run is recorded.
    await this.supersedeEarlierVersions(
      tx,
      runId,
      run.periodYear,
      run.periodMonth,
    );

    const advances = await this.recoverableAdvances(
      tx,
      lines.map((line) => line.userId),
      run.periodYear,
      run.periodMonth,
    );

    const rows = this.allocate(lines, advances).map((item) => ({
      companyId,
      salaryAdvanceId: item.advanceId,
      salaryRunId: runId,
      userId: item.userId,
      amount: item.amount,
    }));

    if (rows.length > 0) {
      await tx.salaryAdvanceSettlement.createMany({ data: rows });
    }
  }

  /**
   * Decide what each employee's gross can recover, advance by advance.
   *
   * **The single implementation of that decision**, used by
   * {@link settleForRun} to write settlement rows and by
   * {@link advanceItemsForRun} to project a draft. They used to walk their
   * own loops and agree only on the total — the draft summed what was owed
   * and capped once, which gives the same figure but cannot say WHICH
   * advances it came from. One function removes the chance of the forecast
   * and the fact itemising differently.
   *
   * Oldest advance first, so the debt an employee has carried longest is the
   * one that clears first. Partial recovery is a first-class outcome rather
   * than an edge case: whatever this month cannot afford simply stays
   * outstanding, with nothing rewritten.
   */
  private allocate(
    lines: Array<{ userId: string; amount: Prisma.Decimal }>,
    advances: Map<string, RecoverableAdvance[]>,
  ): Allocation[] {
    const allocations: Allocation[] = [];

    for (const line of lines) {
      // `remaining` is this employee's gross, spent down advance by advance.
      // It is the cap that makes negative pay unrepresentable.
      let remaining = line.amount;
      for (const advance of advances.get(line.userId) ?? []) {
        if (remaining.lessThanOrEqualTo(ZERO)) {
          break;
        }
        const owed = advance.amount.minus(advance.settled);
        if (owed.lessThanOrEqualTo(ZERO)) {
          continue;
        }
        const take = Prisma.Decimal.min(owed, remaining);
        allocations.push({
          userId: line.userId,
          advanceId: advance.id,
          advanceDate: advance.advanceDate,
          note: advance.note,
          amount: take,
        });
        remaining = remaining.minus(take);
      }
    }

    return allocations;
  }

  /**
   * What each employee on a run has deducted from them, and what they net.
   *
   * **Two different questions depending on the run's status**, and conflating
   * them is the trap this method exists to avoid:
   *
   * - A **FINALISED** run reads its frozen `SalaryAdvanceSettlement` rows.
   *   This is a fact, and it reproduces identically forever.
   * - A **DRAFT** run has no settlement rows — a draft recovers nothing — so
   *   this projects what finalising *would* recover, from the advances
   *   outstanding right now. It is a forecast, it moves when an advance is
   *   recorded, and every screen showing it must say so.
   */
  async advanceItemsForRun(
    tx: AdvanceLedgerTx,
    runId: string,
    status: 'DRAFT' | 'FINALISED',
  ): Promise<Map<string, RunAdvanceItem[]>> {
    const items = new Map<string, RunAdvanceItem[]>();
    const push = (userId: string, item: RunAdvanceItem): void => {
      const bucket = items.get(userId) ?? [];
      bucket.push(item);
      items.set(userId, bucket);
    };

    if (status === 'FINALISED') {
      // **No `isActive` filter, deliberately.** This answers "what did THIS
      // run recover", and a finalised run's figures must not move once
      // written (FR-028, BR-24). A superseded settlement is still what v1
      // did, so reading v1 must still show it — only the ledger's view of
      // what is *currently* outstanding drops superseded rows.
      const settled = await tx.salaryAdvanceSettlement.findMany({
        where: { salaryRunId: runId },
        orderBy: { createdAt: 'asc' },
        select: {
          userId: true,
          amount: true,
          salaryAdvanceId: true,
          advance: { select: { advanceDate: true, note: true } },
        },
      });
      for (const row of settled) {
        push(row.userId, {
          advanceId: row.salaryAdvanceId,
          advanceDate: row.advance.advanceDate.toISOString().slice(0, 10),
          amount: row.amount.toFixed(2),
          note: row.advance.note,
        });
      }
      return items;
    }

    const run = await tx.salaryRun.findFirst({
      where: { id: runId },
      select: { periodYear: true, periodMonth: true },
    });
    if (!run) {
      return items;
    }

    const lines = await tx.salaryRunLine.findMany({
      where: { salaryRunId: runId },
      select: { userId: true, amount: true },
    });
    const advances = await this.recoverableAdvances(
      tx,
      lines.map((line) => line.userId),
      run.periodYear,
      run.periodMonth,
    );

    // The SAME allocation finalisation will perform, so the projection and
    // the eventual fact cannot disagree — not about the total, and not about
    // which advances it came from.
    for (const allocation of this.allocate(lines, advances)) {
      push(allocation.userId, {
        advanceId: allocation.advanceId,
        advanceDate: allocation.advanceDate,
        amount: allocation.amount.toFixed(2),
        note: allocation.note,
      });
    }

    return items;
  }

  /**
   * The same answer, totalled per employee.
   *
   * Derived from {@link advanceItemsForRun} rather than queried separately,
   * so a payslip's itemised advances always sum to the figure its salary
   * calculation subtracts.
   */
  async deductionsForRun(
    tx: AdvanceLedgerTx,
    runId: string,
    status: 'DRAFT' | 'FINALISED',
  ): Promise<Map<string, Prisma.Decimal>> {
    const items = await this.advanceItemsForRun(tx, runId, status);
    const deductions = new Map<string, Prisma.Decimal>();
    for (const [userId, bucket] of items) {
      deductions.set(
        userId,
        bucket.reduce(
          (total, item) => total.plus(new Prisma.Decimal(item.amount)),
          ZERO,
        ),
      );
    }
    return deductions;
  }

  // ───────────────────────────────────────────────────────────────────────
  // Internals
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Deactivate every settlement written by an earlier version of this month.
   *
   * Scoped to the **period**, not to the advance: it is the month's statement
   * that is being replaced, so every recovery that statement performed goes
   * with it, including recoveries of advances carried in from earlier months.
   *
   * Only ever called from {@link settleForRun}, i.e. at finalisation — never
   * at generation. That ordering matters: between regenerating a month and
   * finalising the new version, the previous version's recovery is still the
   * truth, and deactivating it early would briefly show money as unrecovered
   * that nobody had given back.
   */
  private async supersedeEarlierVersions(
    tx: AdvanceLedgerTx,
    runId: string,
    year: number,
    month: number,
  ): Promise<void> {
    const earlier = await tx.salaryRun.findMany({
      where: { periodYear: year, periodMonth: month, id: { not: runId } },
      select: { id: true },
    });
    if (earlier.length === 0) {
      return;
    }

    await tx.salaryAdvanceSettlement.updateMany({
      where: { salaryRunId: { in: earlier.map((r) => r.id) }, isActive: true },
      data: { isActive: false, supersededByRunId: runId },
    });
  }

  /**
   * Non-voided advances for these users in any period up to and including
   * `(year, month)`, each with how much of it is already recovered, oldest
   * first.
   *
   * The `<=` is the carry-forward: an earlier month's remainder is as
   * recoverable as this month's own advance, and ordering by date means the
   * oldest debt clears first.
   */
  private async recoverableAdvances(
    tx: AdvanceLedgerTx,
    userIds: string[],
    year: number,
    month: number,
  ): Promise<Map<string, RecoverableAdvance[]>> {
    const result = new Map<string, RecoverableAdvance[]>();
    if (userIds.length === 0) {
      return result;
    }

    // **Every run of this same period is excluded from "already recovered",
    // and that is what keeps a draft's projection honest.** Finalising
    // supersedes those settlements anyway (see supersedeEarlierVersions), so
    // excluding them here makes the forecast agree with the fact by
    // construction rather than by coincidence. Without it, regenerating a
    // finalised month projects only the remainder — "net 2,000" on the
    // draft, "net 0" the moment it is finalised, which is exactly the
    // surprise a provisional figure exists to avoid.
    //
    // For settleForRun this is a no-op: it supersedes first, so nothing of
    // this period is active by the time it asks.
    const periodRuns = await tx.salaryRun.findMany({
      where: { periodYear: year, periodMonth: month },
      select: { id: true },
    });
    const periodRunIds = periodRuns.map((run) => run.id);

    const rows = await tx.salaryAdvance.findMany({
      where: {
        userId: { in: userIds },
        status: 'OUTSTANDING',
        OR: [
          { periodYear: { lt: year } },
          { periodYear: year, periodMonth: { lte: month } },
        ],
      },
      orderBy: [{ advanceDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        userId: true,
        amount: true,
        advanceDate: true,
        note: true,
        // ACTIVE only, and never this period's own: the first keeps a
        // superseded recovery from counting twice, the second keeps the
        // projection and the eventual settlement in step (see above).
        settlements: {
          where: { isActive: true, salaryRunId: { notIn: periodRunIds } },
          select: { amount: true },
        },
      },
    });

    for (const row of rows) {
      const settled = row.settlements.reduce(
        (total, settlement) => total.plus(settlement.amount),
        ZERO,
      );
      const bucket = result.get(row.userId) ?? [];
      bucket.push({
        id: row.id,
        amount: row.amount,
        settled,
        advanceDate: row.advanceDate.toISOString().slice(0, 10),
        note: row.note,
      });
      result.set(row.userId, bucket);
    }

    return result;
  }

  /** One person's figures for the balance card. */
  private async balanceFor(
    tx: AdvanceTx,
    userId: string,
    year: number,
    month: number,
    /** See `balancesFor` — set only when editing, to leave that row out. */
    excludeAdvanceId?: string,
  ): Promise<{
    advancedThisPeriod: Prisma.Decimal;
    outstanding: Prisma.Decimal;
    lifetimeTotal: Prisma.Decimal;
    lifetimeCount: number;
  }> {
    const balances = await this.balancesFor(
      tx,
      [userId],
      year,
      month,
      excludeAdvanceId,
    );
    return (
      balances.get(userId) ?? {
        advancedThisPeriod: ZERO,
        outstanding: ZERO,
        lifetimeTotal: ZERO,
        lifetimeCount: 0,
      }
    );
  }

  /**
   * The same figures for a page of people, in one query rather than N.
   *
   * Voided advances count towards nothing — not this month's total, not the
   * outstanding balance, and not the lifetime tally. A reversed record is a
   * record that something did not happen.
   */
  private async balancesFor(
    tx: AdvanceTx,
    userIds: string[],
    year: number,
    month: number,
    /**
     * Left out of every figure when set. Editing an advance has to weigh the
     * new amount against the month WITHOUT the amount it replaces — otherwise
     * raising ₹100 to ₹150 is measured as ₹250 drawn and trips the
     * over-balance warning on money the employee never received.
     */
    excludeAdvanceId?: string,
  ): Promise<
    Map<
      string,
      {
        advancedThisPeriod: Prisma.Decimal;
        outstanding: Prisma.Decimal;
        lifetimeTotal: Prisma.Decimal;
        lifetimeCount: number;
      }
    >
  > {
    const result = new Map<
      string,
      {
        advancedThisPeriod: Prisma.Decimal;
        outstanding: Prisma.Decimal;
        lifetimeTotal: Prisma.Decimal;
        lifetimeCount: number;
      }
    >();
    if (userIds.length === 0) {
      return result;
    }

    const rows = await tx.salaryAdvance.findMany({
      where: {
        userId: { in: userIds },
        status: 'OUTSTANDING',
        ...(excludeAdvanceId ? { id: { not: excludeAdvanceId } } : {}),
      },
      select: {
        userId: true,
        amount: true,
        periodYear: true,
        periodMonth: true,
        // ACTIVE only — this is the balance as it stands now.
        settlements: { where: { isActive: true }, select: { amount: true } },
      },
    });

    const thisPeriod = this.periodOrdinal(year, month);

    for (const row of rows) {
      const entry = result.get(row.userId) ?? {
        advancedThisPeriod: ZERO,
        outstanding: ZERO,
        lifetimeTotal: ZERO,
        lifetimeCount: 0,
      };
      const settled = row.settlements.reduce(
        (total, settlement) => total.plus(settlement.amount),
        ZERO,
      );

      entry.lifetimeTotal = entry.lifetimeTotal.plus(row.amount);
      entry.lifetimeCount += 1;
      entry.outstanding = entry.outstanding.plus(row.amount.minus(settled));
      if (this.periodOrdinal(row.periodYear, row.periodMonth) === thisPeriod) {
        // The FULL amount, not what is left of it: this is "how much have
        // they drawn against this month's salary", and recovering it later
        // does not give them a fresh allowance for the same month.
        entry.advancedThisPeriod = entry.advancedThisPeriod.plus(row.amount);
      }

      result.set(row.userId, entry);
    }

    return result;
  }

  /** The company-wide outstanding behind the Advances tile. */
  private async companyOutstanding(
    tx: AdvanceTx,
  ): Promise<{ total: Prisma.Decimal; employees: number }> {
    const rows = await tx.salaryAdvance.findMany({
      where: { status: 'OUTSTANDING' },
      select: {
        userId: true,
        amount: true,
        // ACTIVE only — as above.
        settlements: { where: { isActive: true }, select: { amount: true } },
      },
    });

    let total = ZERO;
    const owing = new Set<string>();
    for (const row of rows) {
      const settled = row.settlements.reduce(
        (sum, settlement) => sum.plus(settlement.amount),
        ZERO,
      );
      const outstanding = row.amount.minus(settled);
      if (outstanding.greaterThan(ZERO)) {
        total = total.plus(outstanding);
        owing.add(row.userId);
      }
    }

    return { total, employees: owing.size };
  }

  /** One person's advances, newest first, cursor-paginated. */
  private async historyFor(
    tx: AdvanceTx,
    userId: string,
    query: { cursor?: string; limit: number },
  ): Promise<{ items: AdvanceHistoryEntry[]; nextCursor: string | null }> {
    const rows = await tx.salaryAdvance.findMany({
      where: { userId },
      take: query.limit,
      ...(query.cursor ? { skip: 1, cursor: { id: query.cursor } } : {}),
      orderBy: [{ advanceDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        advanceDate: true,
        periodYear: true,
        periodMonth: true,
        amount: true,
        note: true,
        exceededBalance: true,
        monthlySalarySnapshot: true,
        status: true,
        recordedByUserId: true,
        createdAt: true,
        voidedAt: true,
        voidedByUserId: true,
        voidReason: true,
        // Both flags are needed here: `settledAmount` counts ACTIVE rows
        // (what has actually been recovered and not since restated), while
        // `canEdit`/`canDelete` count EVERY row — see below.
        settlements: { select: { amount: true, isActive: true } },
      },
    });

    const names = await this.namesFor(
      tx,
      rows.flatMap((row) =>
        [row.recordedByUserId, row.voidedByUserId].filter(
          (id): id is string => id !== null,
        ),
      ),
    );

    const items = rows.map((row) => {
      const settled = row.settlements.reduce(
        (total, settlement) =>
          settlement.isActive ? total.plus(settlement.amount) : total,
        ZERO,
      );
      const voided = row.status === 'VOIDED';
      return {
        id: row.id,
        advanceDate: row.advanceDate.toISOString().slice(0, 10),
        period: this.period(row.periodYear, row.periodMonth),
        amount: row.amount.toFixed(2),
        settledAmount: settled.toFixed(2),
        outstanding: voided
          ? ZERO.toFixed(2)
          : row.amount.minus(settled).toFixed(2),
        note: row.note,
        exceededBalance: row.exceededBalance,
        monthlySalarySnapshot: row.monthlySalarySnapshot?.toFixed(2) ?? null,
        status: row.status,
        recordedByName: names.get(row.recordedByUserId) ?? null,
        recordedAt: row.createdAt,
        voidedAt: row.voidedAt,
        voidedByName: row.voidedByUserId
          ? (names.get(row.voidedByUserId) ?? null)
          : null,
        voidReason: row.voidReason,
        // EVERY settlement, active or superseded. Once a finalised run has
        // taken money out of someone's pay against this advance, the record
        // is not reversible by editing it — the correction is a new advance.
        // That a later version restated the recovery does not un-pay the
        // first one.
        canEdit: !voided && row.settlements.length === 0,
        canDelete: row.settlements.length === 0,
      };
    });

    return {
      items,
      nextCursor:
        rows.length === query.limit
          ? (rows[rows.length - 1]?.id ?? null)
          : null,
    };
  }

  /** Whether the latest run for a period is finalised. */
  private async isPeriodFinalised(
    tx: AdvanceTx,
    year: number,
    month: number,
  ): Promise<boolean> {
    const latest = await tx.salaryRun.findFirst({
      where: { periodYear: year, periodMonth: month },
      orderBy: { version: 'desc' },
      select: { status: true },
    });
    return latest?.status === 'FINALISED';
  }

  private async namesFor(
    tx: AdvanceTx,
    userIds: string[],
  ): Promise<Map<string, string>> {
    const unique = [...new Set(userIds)];
    if (unique.length === 0) {
      return new Map();
    }
    const rows = await tx.user.findMany({
      where: { id: { in: unique } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((row) => [row.id, row.name]));
  }
}
