// Zod request-body/query contracts for `/users` (contracts/users.md, User
// Story 3 — specs/001-company-user-auth/orchestration-plan.md). "One
// contract" (Constitution rule 5): both the NestJS API (via `nestjs-zod`'s
// `createZodDto`, wrapped in apps/api/src/modules/users/users.controller.ts
// rather than here, same reasoning as `auth.schema.ts`/`companies.schema.ts`)
// and the mobile app's `react-hook-form` resolvers import these same
// schemas.

import { z } from 'zod';

import { passwordPolicySchema } from './companies.schema';
import { RoleKey, userStatusSchema } from './enums';
import {
  aadhaarSchema,
  decimalAmountSchema,
  emailSchema,
  indianPhoneSchema,
  isoCalendarDateSchema,
  personNameSchema,
  usernameSchema,
} from './field-formats';

/**
 * `role` on `POST /users` is deliberately narrower than the full
 * `roleKeySchema` (apps/api's `@Roles()` vocabulary, which also contains
 * `SYSTEM_ADMIN`) — gap found during plan review: a Company Admin must
 * never be able to mint a System Admin through this endpoint.
 */
export const TENANT_ASSIGNABLE_ROLE_KEYS = [
  RoleKey.COMPANY_ADMIN,
  RoleKey.MANAGER,
  RoleKey.MARKETING_EXECUTIVE,
  RoleKey.EMPLOYEE,
] as const;

export const tenantAssignableRoleKeySchema = z.enum(
  TENANT_ASSIGNABLE_ROLE_KEYS,
);

export type TenantAssignableRoleKey = z.infer<
  typeof tenantAssignableRoleKeySchema
>;

/**
 * `monthlySalary`/`halfDayRate` — "decimal as string" per
 * contracts/users.md, now the shared `decimalAmountSchema` so the digits-
 * only rule and its message are defined once (`field-formats.ts`).
 */
const decimalStringSchema = decimalAmountSchema;

/**
 * `rateEffectiveFrom` — "ISO date" per contracts/users.md (date only, no
 * time component). `isoCalendarDateSchema` checks the date EXISTS, not just
 * that it has the right shape: the previous bare `^\d{4}-\d{2}-\d{2}$`
 * accepted "2026-13-45", which would then have been stored and silently
 * skewed every salary run that reads it.
 */
const isoDateSchema = isoCalendarDateSchema;

/**
 * `halfDayRate` and `rateEffectiveFrom` are a pair — contracts/users.md
 * requires `rateEffectiveFrom` "if halfDayRate is present", and the reverse
 * (a bare `rateEffectiveFrom` with no rate) is equally meaningless. Shared
 * by `createUserSchema` and `updateUserSchema` via `.superRefine()`.
 */
function checkRatePair(
  value: { halfDayRate?: string; rateEffectiveFrom?: string },
  ctx: z.RefinementCtx,
): void {
  const hasRate = value.halfDayRate !== undefined;
  const hasEffectiveFrom = value.rateEffectiveFrom !== undefined;
  if (hasRate !== hasEffectiveFrom) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'halfDayRate and rateEffectiveFrom must be supplied together.',
      path: [hasRate ? 'rateEffectiveFrom' : 'halfDayRate'],
    });
  }
}

/**
 * `POST /users` request body (contracts/users.md).
 *
 * Everything the Company Admin's "New user" form marks with a red asterisk
 * is required HERE, not just in the form — a mandatory marking the server
 * does not enforce is only a suggestion (same reasoning as
 * `createShopSchema`). That is every field below except `photoFileId` and
 * `status`, which has a default.
 *
 * FR-017's cross-field rule, narrowed: `username`/`temporaryPassword` are
 * required when `role != EMPLOYEE` and forbidden when `role == EMPLOYEE`
 * (an Employee never signs in, so a credential on that row would be a
 * credential nobody can use). Checked via `.superRefine()` rather than
 * per-field `.optional()` typing, since it depends on the sibling `role`.
 *
 * `mobile` used to be the third member of that trio and is NOT any more:
 * it is a contact number, not a credential, and an Employee whose
 * attendance someone has to query is exactly the person you need a phone
 * number for. It is now required for every role, Employee included.
 */
export const createUserSchema = z
  .object({
    name: personNameSchema,
    email: emailSchema,
    /**
     * Aadhaar (`personal_identity`), stored as 12 bare digits whatever
     * grouping was typed. Required for every role — it was optional on the
     * grounds that an Employee row may not have one on file yet, which the
     * pilot reversed: a salary-bearing row with no identity on it is the
     * thing they do not want created.
     */
    personalIdentity: aadhaarSchema,
    role: tenantAssignableRoleKeySchema,
    status: userStatusSchema.default('ACTIVE'),
    // From a prior POST /files/avatars upload (contracts/files.md gap #1) —
    // never a bare multipart field on this JSON endpoint.
    photoFileId: z.string().min(1).optional(),
    monthlySalary: decimalStringSchema,
    // Required as a PAIR on create (`checkRatePair` below still guards the
    // update path, where both are optional): a user created with a salary
    // but no half-day rate earns nothing in a salary run, because the run
    // multiplies payable half-day units by the rate effective on the date.
    halfDayRate: decimalStringSchema,
    rateEffectiveFrom: isoDateSchema,
    mobile: indianPhoneSchema,
    // Required only when role != EMPLOYEE (FR-017):
    username: usernameSchema.optional(),
    temporaryPassword: passwordPolicySchema.optional(),
  })
  .superRefine((value, ctx) => {
    checkRatePair(value, ctx);

    const isEmployee = value.role === RoleKey.EMPLOYEE;
    // `mobile` is deliberately not in this list — see the doc comment
    // above. Only the two things you sign in WITH are role-gated.
    const loginFields: Array<
      ['username' | 'temporaryPassword', string | undefined]
    > = [
      ['username', value.username],
      ['temporaryPassword', value.temporaryPassword],
    ];

    for (const [field, fieldValue] of loginFields) {
      const present = fieldValue !== undefined && fieldValue.length > 0;
      if (isEmployee && present) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${field} must not be set when role is EMPLOYEE.`,
          path: [field],
        });
      }
      if (!isEmployee && !present) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${field} is required when role is not EMPLOYEE.`,
          path: [field],
        });
      }
    }
  });

export type CreateUserInput = z.infer<typeof createUserSchema>;

/**
 * `PATCH /users/:id` request body — every field optional (contracts/users
 * .md).
 *
 * `role` and `username` ARE patchable (they were not in slice 001, whose
 * comment here read "not patchable in this slice"). `role` reuses
 * `tenantAssignableRoleKeySchema`, not the full `roleKeySchema`, for the
 * same reason `createUserSchema` does: a Company Admin must never be able
 * to promote anyone — themselves included — to `SYSTEM_ADMIN` through this
 * endpoint.
 *
 * Unlike `createUserSchema`, there is deliberately NO cross-field rule
 * tying `username` to `role` here. On create, FR-017 forbids a username on
 * an `EMPLOYEE` row because that row has never had credentials. On update,
 * a role change leaves the existing `username`/`passwordHash` in place and
 * dormant, so that demoting someone to `EMPLOYEE` and later restoring
 * their old role gives back the login they already had. What makes that
 * dormancy safe is a role check at sign-in (see `auth.service.ts`'s
 * `login`/`refresh`/`forgotPassword`/`verifyOtp`), NOT the absence of a
 * stored credential.
 */
export const updateUserSchema = z
  .object({
    name: personNameSchema.optional(),
    email: emailSchema.optional(),
    personalIdentity: aadhaarSchema.optional(),
    role: tenantAssignableRoleKeySchema.optional(),
    status: userStatusSchema.optional(),
    username: usernameSchema.optional(),
    photoFileId: z.string().min(1).optional(),
    monthlySalary: decimalStringSchema.optional(),
    halfDayRate: decimalStringSchema.optional(),
    rateEffectiveFrom: isoDateSchema.optional(),
  })
  .superRefine(checkRatePair);

export type UpdateUserInput = z.infer<typeof updateUserSchema>;

/**
 * `POST /users/:id/password` request body — a Company Admin setting another
 * user's password (contracts/users.md).
 *
 * The field is named `newPassword`, not `temporaryPassword` (which is what
 * `createUserSchema` calls the same thing), for one concrete reason:
 * `newPassword` is already in `deep-redact.ts`'s `SENSITIVE_KEYS`, so the
 * value is censored out of every request log line by the logger that is
 * already wired up, with nothing further to remember (Constitution rule 9).
 * It also matches `/auth/change-password`'s own field name.
 *
 * Reuses `passwordPolicySchema` so an admin-set password has to clear
 * exactly the same FR-013 bar as one the user picks themself.
 */
export const setUserPasswordSchema = z.object({
  newPassword: passwordPolicySchema,
});

export type SetUserPasswordInput = z.infer<typeof setUserPasswordSchema>;

/** `POST /users/:id/salary-rates` request body — both fields required (contracts/users.md). */
export const salaryRateSchema = z.object({
  halfDayRate: decimalStringSchema,
  rateEffectiveFrom: isoDateSchema,
});

export type SalaryRateInput = z.infer<typeof salaryRateSchema>;

/** `GET /users` query string (contracts/users.md). */
export const listUsersQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().min(1).max(200).optional(),
  role: tenantAssignableRoleKeySchema.optional(),
  status: userStatusSchema.optional(),
});

export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
