-- Executive-captured pins are approved on capture.
--
-- `auto_approve_exec_pins` defaulted to false, which routed every first-time
-- pin into PENDING_VERIFICATION — a state `visits.service.ts` refuses to
-- record an outcome in, and which no role in the product could leave: no
-- endpoint set it and no screen listed it. An executive standing at a new
-- shop was blocked with no way forward, in either app.
--
-- The product's answer is that an executive's pin is trusted on capture, not
-- that approval gets built. Quality is still enforced where it belongs: the
-- server refuses any pin coarser than `max_accuracy_meters` (20 m by
-- default), and every pin keeps its source, its accuracy, who captured it
-- and when — so a wrong one can be corrected from the admin's shop form,
-- which writes the before/after history row.
ALTER TABLE "company_settings"
  ALTER COLUMN "auto_approve_exec_pins" SET DEFAULT true;

-- Existing companies move with it. Every company on this deployment is a
-- pilot whose field team is blocked by the old default.
UPDATE "company_settings" SET "auto_approve_exec_pins" = true;

-- The pins ALREADY stranded, which the flag above does NOT reach: it governs
-- what a NEW capture becomes, so without this every shop an executive
-- pinned before today stays PENDING_VERIFICATION, and stays unusable,
-- forever. They were captured by the same executives, at the shop, under
-- the same accuracy gate that now auto-approves — so they are approved on
-- the same terms.
--
-- `location_verified_by` is deliberately left NULL: nobody verified these,
-- and recording a person who did not would be worse than recording no one.
-- That matches what auto-approval already writes on capture.
UPDATE "shops"
   SET "location_status" = 'APPROVED'
 WHERE "location_status" = 'PENDING_VERIFICATION';
