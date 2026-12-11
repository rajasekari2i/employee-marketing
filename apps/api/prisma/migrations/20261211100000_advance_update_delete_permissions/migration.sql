-- 013-salary-advances: voiding became editing and deleting.
--
-- `salary-advances:void:company` names a route that no longer exists —
-- `POST /salary-advances/:id/void` was replaced by `PATCH` and `DELETE` on
-- the advance itself. The permission list is the JWT claim's vocabulary, and
-- the reasoning from `20261209090036_company_admin_advance_permissions`
-- applies unchanged: a permission that exists in the seed but not in the
-- database (or vice versa) is a lie about who can do what. `ensureGlobalRoles()`
-- is find-or-create and skips a role that already exists, so editing
-- ROLE_DEFINITIONS alone would change a fresh database and nothing about a
-- deployed one.
--
-- `array_remove` then `array_cat`, in that order, so the stale value is gone
-- rather than sitting alongside its replacements.
--
-- Idempotent: the NOT-contains guard on the DELETE permission means
-- re-running this, or running it against a database freshly seeded from
-- ROLE_DEFINITIONS, changes nothing.
UPDATE "roles"
SET "permissions" = array_cat(
  array_remove("permissions", 'salary-advances:void:company'),
  ARRAY[
    'salary-advances:update:company',
    'salary-advances:delete:company'
  ]::TEXT[]
)
WHERE "key" = 'COMPANY_ADMIN'
  AND NOT ('salary-advances:delete:company' = ANY("permissions"));
