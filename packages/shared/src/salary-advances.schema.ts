// 013-salary-advances, contracts/salary-advances.md.
//
// **What is absent from these schemas is the point.** `periodYear`,
// `periodMonth`, `status`, `exceededBalance`, `monthlySalarySnapshot`,
// `recordedByUserId`, and every settlement figure are server-computed, and
// every one of them is missing here. With `.strict()` that makes a client
// sending any of them a `400` rather than a silent strip — the client
// proposes a person, an amount and a date; the server decides which salary
// month that date belongs to, what the balance was, and whether the amount
// cleared it (CLAUDE.md Constitution rule 1).
//
// The one input that looks like it should be required and is not:
// `advanceDate`. Omitting it means "today, as the COMPANY reckons it" —
// resolved from the company's timezone by `CompanyClock`, never from the
// device clock. The device deciding which month an employee's money comes
// out of is exactly the failure Constitution rule 8 exists to prevent.
//
// `acknowledgeExceedsBalance` is NOT the client asserting that the amount is
// within the balance — it is the admin saying "I have seen the warning and I
// am recording it anyway". The server computes the balance itself and sets
// `exceededBalance` from its own arithmetic; this flag only decides whether
// an over-balance amount is refused with `SALARY_ADVANCE_EXCEEDS_BALANCE` or
// recorded with the override marked. A hard block was considered and
// rejected: this product flags exceptions for review and never stops the
// person doing the job.

import { z } from 'zod';

import { decimalAmountSchema, isoCalendarDateSchema } from './field-formats';

/**
 * The reason attached to an advance, or to voiding one.
 *
 * Mandatory in exactly two places and optional everywhere else: when the
 * admin overrides the available balance, and when they reverse a record.
 * Both are moments where the figures alone do not explain what happened, and
 * a month-end reader with no memory of the conversation needs the sentence.
 *
 * Free text, so it is redacted out of every log line (Constitution rule 9).
 */
const reasonTextSchema = z.string().trim().min(3).max(280);

/**
 * `POST /salary-advances` — record an advance against an employee.
 *
 * `amount` is a decimal string rather than a number, matching
 * `salaryRateSchema`: rupee figures cross this boundary as text so no
 * float ever rounds one on the way in.
 */
export const recordSalaryAdvanceSchema = z
  .object({
    userId: z.string().min(1),
    amount: decimalAmountSchema,
    /** Omitted means the company's today — see the header note. */
    advanceDate: isoCalendarDateSchema.optional(),
    note: reasonTextSchema.optional(),
    /** "I have seen the over-balance warning and am recording it anyway." */
    acknowledgeExceedsBalance: z.boolean().optional(),
  })
  .strict()
  .refine((value) => !value.acknowledgeExceedsBalance || !!value.note, {
    path: ['note'],
    message: 'Give a reason for recording more than the available balance.',
  });

/**
 * `POST /salary-advances/:id/void` — reverse an advance.
 *
 * The reason is required, with no optional path. A reversal with no
 * explanation is indistinguishable from a mistake at month end, and this is
 * the one mutation the ledger permits — it has to carry its own account of
 * itself.
 */
export const voidSalaryAdvanceSchema = z
  .object({
    reason: reasonTextSchema,
  })
  .strict();

/** `GET /salary-advances/employees` — the roster, with each person's balance. */
export const listAdvanceEmployeesQuerySchema = z
  .object({
    cursor: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    search: z.string().min(1).max(200).optional(),
  })
  .strict();

/** `GET /salary-advances/employees/:userId` — one person's balance and history. */
export const advanceHistoryQuerySchema = z
  .object({
    cursor: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export type RecordSalaryAdvanceInput = z.infer<
  typeof recordSalaryAdvanceSchema
>;
export type VoidSalaryAdvanceInput = z.infer<typeof voidSalaryAdvanceSchema>;
export type ListAdvanceEmployeesQuery = z.infer<
  typeof listAdvanceEmployeesQuerySchema
>;
export type AdvanceHistoryQuery = z.infer<typeof advanceHistoryQuerySchema>;
