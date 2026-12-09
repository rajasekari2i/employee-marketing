/**
 * WU-07 DoD item 1 / Architecture §18 / CLAUDE.md Constitution rule 9: "No
 * secret, token, password, precise coordinate or free-text reason in any
 * log line". The original implementation relied on pino's `redact.paths`
 * option (fast-redact), which only matches a fixed set of exact, literal
 * paths (`req.body.password`, bare top-level `password`, etc.) — adversarial
 * review live-verified this leaves every OTHER nesting depth completely
 * unprotected: `{ user: { credentials: { password } } }` or
 * `{ location: { latitude, longitude } }` logged in plaintext, since
 * fast-redact has no arbitrary-depth/recursive matching mode. That directly
 * contradicts the Constitution rule above, which makes no exception for
 * "as long as the field is nested exactly where we expected."
 *
 * This walks the ENTIRE object pino is about to serialize — regardless of
 * how deeply a sensitive key is nested, under what parent key, or whether
 * it's inside an array — and replaces any property whose *key* exactly
 * matches one of `SENSITIVE_KEYS` with a fixed censor value. Wired in as
 * pino's `formatters.log` hook, which (per pino's own formatter-ordering
 * docs) runs on the fully-assembled log object — after pino-http's own
 * `req`/`res` serializers have already turned those into plain objects —
 * and immediately before final JSON serialization, so this is the last
 * point to redact anything, from any source, before it becomes a log line.
 */
/**
 * User Story 4 (specs/001-company-user-auth/orchestration-plan.md),
 * decision #4b: `resetToken`, `currentPassword`, `newPassword`,
 * `confirmPassword` are genuinely new, unambiguous, sensitive-only key
 * names a future handler could log by accident. Deliberately **not**
 * adding bare `code` (verify-otp's 6-digit-OTP field) — `code` is also
 * this codebase's existing, non-sensitive field name for `Company.code`
 * and every `ProblemDetails.code`, and this matcher has no path-scoping,
 * so adding it would redact those too for no live benefit (pino-http's own
 * `req` serializer never includes `req.body` at all, confirmed repeatedly
 * during WU-07's own adversarial review rounds).
 */
const SENSITIVE_KEYS = new Set<string>([
  'password',
  'token',
  'authorization',
  'latitude',
  'longitude',
  // 007-extra-shops. `GET /shops/nearby?lat=&lng=` is the first endpoint in
  // the product to take a position in the QUERY STRING — every prior one
  // arrived in a body as `latitude`/`longitude`, which the two keys above
  // already cover. Verified live before adding these: pino's own req
  // serializer emits a parsed `query` object
  // (`{ query: { lat: '13.08511', lng: '80.21492' } }`), and with only the
  // long spellings in this set that coordinate was written to the log in
  // plaintext — exactly the leak Constitution rule 9 forbids. The raw
  // query-string copy inside `url` is separately handled by app.module.ts's
  // req serializer, which strips everything after `?`.
  'lat',
  'lng',
  'reasonText',
  'otp',
  'resetToken',
  'currentPassword',
  'newPassword',
  'confirmPassword',
  // Aadhaar (`User.personalIdentity`). A government identity number is
  // exactly the class of value Constitution rule 9 exists for — it must
  // never appear in a request log line, an error payload or an analytics
  // event. Both spellings: the camelCase field name as it travels in
  // request/response bodies, and the snake_case column name as it can
  // appear in a Prisma error or a raw-query log.
  'personalIdentity',
  'personal_identity',
  // 013-salary-advances. Both are free text an admin typed about a named
  // person's money — why they were given more than their balance allowed,
  // why a record was reversed. Constitution rule 9 names "free-text reason"
  // explicitly, and these are exactly that.
  //
  // A bare `note` is safe here in a way a bare `code` was not (see the note
  // above): `SalaryAdvance.note` is the ONLY field of that name in the
  // schema or in any shared contract, so this matcher cannot swallow an
  // unrelated value. `voidReason` carries both spellings for the same
  // reason `personalIdentity` does — camelCase as it travels in a body,
  // snake_case as it can surface in a Prisma error or a raw-query log.
  'note',
  'voidReason',
  'void_reason',
]);

const REDACTED = '[REDACTED]';

export function deepRedact(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => deepRedact(item, seen));
  }

  if (value !== null && typeof value === 'object') {
    // A log object pino hands to `formatters.log` is built fresh per call
    // (not a reference into live application state a caller might reuse),
    // so returning a new object here — rather than mutating `value` in
    // place — cannot have any surprising effect on the caller; the `seen`
    // guard below is purely a defensive safeguard against a pathological
    // circular reference someone logs by accident, not an expected case.
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);

    const result: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(
      value as Record<string, unknown>,
    )) {
      result[key] = SENSITIVE_KEYS.has(key)
        ? REDACTED
        : deepRedact(nestedValue, seen);
    }
    return result;
  }

  return value;
}
