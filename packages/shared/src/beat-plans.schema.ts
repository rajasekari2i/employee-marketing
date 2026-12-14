// Zod request-body/query contracts for `/beat-plans` (contracts/beat-plans.md,
// 003-beat-plans-crud). "One contract" (Constitution rule 5): both the
// NestJS API (via `nestjs-zod`'s `createZodDto`, wrapped in
// apps/api/src/modules/beat-plans/beat-plans.controller.ts rather than here,
// same reasoning as `shops.schema.ts`) and the mobile app's
// `BeatPlanFormScreen` import these same schemas.
//
// `sequence` never appears anywhere below — it's server-only, always derived
// from `shopIds`' array position (data-model.md's Validation rules,
// CLAUDE.md Constitution rule 1). The only client-facing shop-list input is
// the plain ordered `shopIds: string[]`.

import { z } from 'zod';

/**
 * 1 = Mon … 7 = Sun (Architecture's own convention). Distinct values only — a
 * day can't be selected twice.
 *
 * **At least one day is required**, and it is required HERE rather than in the
 * form, so the rule holds for the API too (Constitution rule 5). A plan with
 * no working days is accepted by every layer and then silently produces
 * nothing: `assignments.service.ts` builds a day from "the active plan whose
 * `workingDays` has today's weekday", so a plan covering no weekday never
 * matches, on any day, forever. The admin sees a saved plan assigned to an
 * executive and the executive's Today's Beat screen says there is no beat —
 * with nothing anywhere to explain why. An empty selection is a mistake, not
 * a configuration, so it is refused at the point it is made.
 */
const workingDaysSchema = z
  .array(z.number().int().min(1).max(7))
  .min(1, 'Select at least one working day for this beat.')
  .refine((days) => new Set(days).size === days.length, {
    message: 'workingDays must not contain duplicate values.',
  });

/**
 * The plan's ordered shop list. **At least one shop**, for the same reason as
 * `workingDays`: a plan with no shops does produce a daily assignment, but one
 * with zero stops — a beat the executive can start and immediately end, having
 * been given nowhere to go.
 *
 * A plan that should stop producing days is deactivated (`isActive: false`),
 * which is what that flag is for; emptying it is never the way to do it.
 */
const shopIdsSchema = z
  .array(z.string().min(1))
  .min(1, 'Add at least one shop to this beat.');

/** Fields common to create and update. */
const beatPlanFieldsSchema = {
  code: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  isActive: z.boolean().default(true),
  executiveId: z.string().min(1).optional(),
  // No `.default([])` on either any more: an omitted list used to mean "a
  // plan with no days / no shops", which is exactly the state above refuses.
  // Both are now required on create and must be non-empty when sent.
  workingDays: workingDaysSchema,
  shopIds: shopIdsSchema,
};

/** `POST /beat-plans` request body (contracts/beat-plans.md). */
export const createBeatPlanSchema = z.object(beatPlanFieldsSchema);

export type CreateBeatPlanInput = z.infer<typeof createBeatPlanSchema>;

/**
 * `PATCH /beat-plans/:id` request body — every field optional
 * (contracts/beat-plans.md). Omitting `shopIds` entirely means "leave the
 * shop list untouched", distinguished by `'shopIds' in input` in the service,
 * not by this schema. An explicit `[]` used to be the second valid form —
 * "clear the list" — and no longer is: an empty plan is the silently-broken
 * state `shopIdsSchema` exists to refuse, and `isActive: false` is how a plan
 * is taken out of service. The same now goes for `workingDays`.
 * `executiveId` additionally accepts an explicit `null` (unlike create's
 * create-only-ever-sets shape) so an edit can unassign a plan's executive
 * entirely, not just reassign it to someone else.
 */
export const updateBeatPlanSchema = z.object({
  code: beatPlanFieldsSchema.code.optional(),
  name: beatPlanFieldsSchema.name.optional(),
  isActive: z.boolean().optional(),
  executiveId: z.string().min(1).nullable().optional(),
  workingDays: workingDaysSchema.optional(),
  shopIds: shopIdsSchema.optional(),
});

export type UpdateBeatPlanInput = z.infer<typeof updateBeatPlanSchema>;

/** `GET /beat-plans` query string (contracts/beat-plans.md). */
export const listBeatPlansQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().min(1).max(200).optional(),
  assignment: z.enum(['ALL', 'UNASSIGNED']).optional(),
  // NOT `z.coerce.boolean()` — 002-shops-crud found live that
  // `Boolean("false")` is `true` (any non-empty string coerces truthy), so
  // `?isActive=false` would silently filter for ACTIVE plans instead of
  // inactive ones. Only the two literal query-string values are accepted.
  isActive: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});

export type ListBeatPlansQuery = z.infer<typeof listBeatPlansQuerySchema>;
