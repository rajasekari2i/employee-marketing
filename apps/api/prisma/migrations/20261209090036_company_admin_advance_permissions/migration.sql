-- 013-salary-advances: grant the three new permissions to the existing
-- COMPANY_ADMIN role.
--
-- WHY THIS MIGRATION HAS TO EXIST. `ensureGlobalRoles()`
-- (apps/api/src/modules/roles/roles.seed.ts) is find-or-create: it SKIPS a
-- role that already exists, so appending a permission to ROLE_DEFINITIONS
-- changes what a fresh database gets and nothing at all about a database
-- that has already been seeded — which is every deployed one. Without this
-- step the seed and the live row drift apart silently, and the drift only
-- shows up the first time something reads the permission instead of the
-- role.
--
-- Idempotent on purpose: `array_cat` guarded by a NOT-contains check, so
-- re-running this (or running it against a database freshly seeded from
-- ROLE_DEFINITIONS, which already has the values) adds nothing and
-- duplicates nothing.
--
-- Note these permissions are not what currently GATES the routes —
-- salary-advances.controller.ts uses @Roles('COMPANY_ADMIN'), as the sibling
-- salary controller does. They are the JWT claim's vocabulary, and they are
-- kept correct for the same reason the rest of the list is: a permission
-- that exists in the seed but not in the database is a lie about who can do
-- what.
UPDATE "roles"
SET "permissions" = array_cat(
  "permissions",
  ARRAY[
    'salary-advances:create:company',
    'salary-advances:read:company',
    'salary-advances:void:company'
  ]::TEXT[]
)
WHERE "key" = 'COMPANY_ADMIN'
  AND NOT ('salary-advances:read:company' = ANY("permissions"));
