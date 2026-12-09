/**
 * Money and half-day formatting for every salary-facing admin screen.
 *
 * Extracted in 013-salary-advances, where `SalaryRunScreen` and
 * `SalaryEmployeeDetailScreen` already carried a copy each and the advances
 * screens would have made a third and fourth. Four copies of the Indian
 * digit-grouping rule is four places for it to drift.
 *
 * **These format; they never calculate.** Every figure arrives from the
 * server as a decimal STRING and is rendered as given — the whole number is
 * never parsed into a float, because a float round-trip is exactly what
 * SC-004 and SC-005 cannot tolerate, and the server is the only thing
 * allowed to know what a salary is (Constitution rule 1).
 */

/** `81700.00` → `₹81,700` — Indian grouping, display only. */
export function formatAmount(decimalString: string): string {
  const whole = decimalString.split('.')[0] ?? '0';
  const negative = whole.startsWith('-');
  const digits = negative ? whole.slice(1) : whole;
  if (digits.length <= 3) return `${negative ? '-' : ''}₹${digits}`;
  const last3 = digits.slice(-3);
  const rest = digits.slice(0, -3);
  const grouped = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}₹${grouped},${last3}`;
}

/** `8.00` → `8`, `7.50` → `7.5` — trailing zeros read as noise on a half-day count. */
export function formatUnits(decimalString: string): string {
  return decimalString.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

/** `2026-12-09` → `9 Dec 2026`. Display only; the string stays the wire format. */
export function formatDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-');
  if (!year || !month || !day) return isoDate;
  const labels = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  return `${Number(day)} ${labels[Number(month) - 1] ?? month} ${year}`;
}
