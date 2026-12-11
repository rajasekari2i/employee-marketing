import { createHmac, timingSafeEqual } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { loadEnv } from '@field-sales/shared';

import type { SalaryLineDetailView } from './salary-run.service';

/** Matches `files.service.ts`'s window — long enough to open, short enough not to be a shareable link. */
const TOKEN_TTL_SECONDS = 600;

/**
 * `Rs.`, not `₹`.
 *
 * pdfkit's built-in Helvetica is WinAnsi-encoded and has no rupee glyph: U+20B9
 * silently renders as `¹`, which on a pay document is worse than not showing a
 * symbol at all. Found by extracting the text of a generated payslip rather
 * than by reading the code.
 *
 * The fix that keeps the real symbol is embedding a Unicode TTF, which means
 * shipping a font file for one glyph. `Rs.` is unambiguous in the pilot's own
 * market and costs nothing.
 */
const CURRENCY = 'Rs.';

/**
 * `-`, not `−`.
 *
 * Same trap as {@link CURRENCY} and found the same way — by extracting the
 * text of a generated payslip. U+2212 MINUS SIGN is outside WinAnsi, so
 * Helvetica rendered the advance line as `Less advance recovered "Rs.4000.00`.
 * A stray quotation mark where a minus belongs is not a cosmetic problem on a
 * document that tells someone what they are owed.
 *
 * The typographic minus is kept on the SCREENS, which have no such limit.
 */
const MINUS = '-';

const SESSION_LABEL: Record<string, string> = {
  MORNING: 'morning',
  EVENING: 'evening',
};

const STATUS_LABEL: Record<string, string> = {
  ABSENT: 'absent',
  LEAVE: 'leave',
};

/** `8.00` -> `8`, `7.50` -> `7.5`. Trailing zeros read as noise on a half-day count. */
function formatUnits(value: string): string {
  return value.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

/**
 * `full day absent`, `morning half day leave`, or — when the two sessions of
 * one day disagree — `full day absent, leave`.
 *
 * The two-status case is rare and deliberately not flattened to one: a
 * morning marked absent and an afternoon marked leave are different claims
 * about the same day, and picking one of them to print would misreport the
 * other on the document the employee argues from.
 */
function describeUnpaidDay(day: {
  span: 'FULL' | 'MORNING' | 'EVENING';
  statuses: string[];
}): string {
  const statuses = day.statuses
    .map((status) => STATUS_LABEL[status] ?? status.toLowerCase())
    .join(', ');
  return day.span === 'FULL'
    ? `full day ${statuses}`
    : `${SESSION_LABEL[day.span] ?? day.span.toLowerCase()} half day ${statuses}`;
}

/**
 * One palette for the whole document.
 *
 * On screen a grey that is slightly off can be explained away by a hover
 * state or a theme; on paper there is nothing to explain it, so the payslip
 * uses a fixed ramp and nothing else.
 */
const INK = '#141A26';
const BODY = '#3A4353';
const MUTED = '#5A6474';
/**
 * The masthead band, and the app's brand blue — `adminDesign.ts`'s `BLUE`,
 * which is itself copied verbatim from the design boards' CSS.
 *
 * It used to be `INK`. That read as deliberate but was really just the body
 * text colour reused as a fill, so the one element a reader sees before
 * anything else carried no brand at all.
 */
const BRAND = '#1D4ED8';
const ON_BRAND = '#FFFFFF';
/**
 * Secondary text on the band. `#E3EBFC` is the design file's own light tint
 * for this blue, and the reason it is that one rather than the `#9DB5F0`
 * sitting beside it: at 8.5pt on paper `#9DB5F0` lands near 3.3:1 against
 * the brand, while this clears 5.5:1. Screen text can get away with the
 * dimmer tint; print has no backlight to rescue it.
 */
const ON_BRAND_MUTED = '#E3EBFC';
const RULE = '#D9DEE7';
const HAIRLINE = '#ECEFF4';
const PANEL = '#F5F7FA';
/** Every figure that reduces pay, so a reader can find the subtractions without reading a word. */
const DEDUCTION = '#6B3904';

/**
 * The width every amount right-aligns inside.
 *
 * The figures used to be right-aligned against the page margin with their
 * labels at the left one, which on A4 puts 400pt of white space between a
 * label and the number it names — two columns that happen to share a
 * baseline rather than a table. Pinning both to one narrow column is what
 * makes the subtraction followable down the page.
 */
const AMOUNT_COLUMN = 120;

const MONTH_LABELS = [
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

/**
 * `2026-11-10` -> `10 Nov 2026`.
 *
 * Deliberately the same transformation as the mobile `formatDate`, so a date
 * an admin reads on the detail screen and the same date on the printed
 * payslip are not two different-looking facts.
 */
function formatDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-');
  if (!year || !month || !day) return isoDate;
  return `${Number(day)} ${MONTH_LABELS[Number(month) - 1] ?? month} ${year}`;
}

/**
 * `15000.00` -> `Rs. 15,000.00`, Indian digit grouping.
 *
 * Grouping is a readability fix, not decoration: ungrouped, `Rs.13500.00`
 * and `Rs.135000.00` differ by one glyph in the middle of a run of digits,
 * which is not a difference anyone catches on a document about their own pay.
 *
 * The decimal arrives as a STRING and is regrouped as text — it is never
 * parsed into a number. The server owns every figure here (Constitution rule
 * 1), and a float round-trip is exactly what a payslip cannot tolerate.
 */
function money(value: string): string {
  const isNegative = value.startsWith('-');
  const unsigned = isNegative ? value.slice(1) : value;
  const [whole = '0', fraction = '00'] = unsigned.split('.');
  const head = whole.length > 3 ? whole.slice(0, -3) : '';
  const tail = whole.length > 3 ? whole.slice(-3) : whole;
  // Indian grouping: the last three digits, then pairs. `12345678.00` ->
  // `1,23,45,678.00`.
  const grouped = head
    ? `${head.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${tail}`
    : tail;
  return `${isNegative ? MINUS : ''}${CURRENCY} ${grouped}.${fraction.padEnd(2, '0').slice(0, 2)}`;
}

/** The same figure written as what it takes away: `-Rs. 1,500.00`. */
function deduction(value: string): string {
  return `${MINUS}${money(value)}`;
}

/** `MORNING` -> `morning half day`, `FULL` -> `full day`. */
function describeSpan(span: string): string {
  return span === 'FULL'
    ? 'full day'
    : `${SESSION_LABEL[span] ?? span.toLowerCase()} half day`;
}

export interface PayslipTokenClaims {
  runId: string;
  userId: string;
  companyId: string;
}

/**
 * The payslip document, and the signed URL that serves it
 * (012-monthly-salary-run, US4).
 *
 * **This file holds the only `pdfkit` import in the codebase, deliberately.**
 * A document format changes independently of money, so the calculation in
 * `salary-run.service.ts` has no opinion about PDFs — which is also what lets
 * a payslip be re-rendered from a frozen line years later without re-entering
 * the calculation path at all.
 *
 * **Rendered from the STORED line, never from live attendance or rates**, so
 * the same request a month apart produces the same document. That is what
 * makes a payslip a record rather than a snapshot of today.
 *
 * The token scheme mirrors `files.service.ts`: an HMAC of
 * `runId|userId|companyId|exp`, not a JWT. The reason it exists at all is
 * that the device hands the URL to Android's own browser via `Linking`, and a
 * browser carries no `Authorization` header — which is what keeps the mobile
 * app free of `react-native-fs`, `react-native-share` and a native rebuild.
 */
@Injectable()
export class PayslipService {
  /**
   * Mints the short-lived URL the detail screen hands to the OS.
   *
   * Scoped to one run and one user: a token for October's payslip cannot be
   * replayed against November's, or against a colleague's.
   */
  signUrl(runId: string, userId: string, companyId: string): string {
    const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
    const payload = `${runId}|${userId}|${companyId}|${exp}`;
    const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
    const token = `${payloadB64}.${this.hmac(payload)}`;
    return `/api/v1/salary-runs/${runId}/payslip/${userId}.pdf?token=${token}`;
  }

  /** Inverse of {@link signUrl}. `null` for anything malformed, signature-invalid or expired — the caller maps every case to one error without saying which. */
  verifyToken(token: string): PayslipTokenClaims | null {
    if (!token) return null;

    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, signature] = parts;

    let payload: string;
    try {
      payload = Buffer.from(payloadB64, 'base64url').toString('utf8');
    } catch {
      return null;
    }

    if (!this.safeEqual(signature, this.hmac(payload))) return null;

    const segments = payload.split('|');
    if (segments.length !== 4) return null;
    const [runId, userId, companyId, expStr] = segments;
    const exp = Number(expStr);
    if (!runId || !userId || !companyId || !Number.isFinite(exp)) return null;
    if (Math.floor(Date.now() / 1000) > exp) return null;

    return { runId, userId, companyId };
  }

  /**
   * The download's filename, e.g. `payslip-krishna-2026-09.pdf`.
   *
   * **Sanitising the name is a security concern here, not a cosmetic one.**
   * `employeeName` is admin-entered free text and it is about to go into an
   * HTTP *header*: a name carrying a double quote would end the quoted
   * string early, and one carrying CR/LF could inject a header outright.
   * Only `[a-z0-9-]` survives, so neither is representable.
   */
  fileName(detail: SalaryLineDetailView): string {
    const period = `${detail.period.year}-${String(detail.period.month).padStart(2, '0')}`;
    const slug = detail.employeeName
      .normalize('NFKD')
      // Strip combining marks, so "José" slugs to "jose" rather than "jos".
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '');

    // A name written wholly in a non-Latin script slugs to nothing. Fall
    // back to the period alone rather than emitting `payslip--2026-09.pdf`;
    // `filename*` below still carries the real name for clients that read it.
    return slug ? `payslip-${slug}-${period}.pdf` : `payslip-${period}.pdf`;
  }

  /**
   * The full `Content-Disposition` value.
   *
   * Two filenames on purpose (RFC 6266): the quoted `filename=` is the
   * ASCII slug every client understands, and `filename*=UTF-8''…` carries
   * the employee's name as actually written — which matters for a Tamil or
   * Devanagari name that the slug cannot represent at all. Clients that
   * understand the second prefer it; the rest fall back to the first.
   *
   * Percent-encoding makes the header injection-proof a second time over.
   */
  contentDisposition(detail: SalaryLineDetailView): string {
    const period = `${detail.period.year}-${String(detail.period.month).padStart(2, '0')}`;
    const full = `payslip-${detail.employeeName}-${period}.pdf`;
    const encoded = encodeURIComponent(full)
      // encodeURIComponent leaves these, and RFC 5987's attr-char does not
      // allow them.
      .replace(
        /['()!*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      );
    return `attachment; filename="${this.fileName(detail)}"; filename*=UTF-8''${encoded}`;
  }

  /**
   * Renders the payslip.
   *
   * **Carries exactly what the detail screen shows and no figure that is not
   * visible there** (FR-041). A draft is watermarked, because a draft handed
   * to an employee must not read as a final statement of pay (FR-042).
   *
   * The shape is a banded header, a panel of the four facts the rest of the
   * page depends on, then one table per thing an employee might dispute.
   * What it replaced was a flat run of `text()` calls: a formula line, a
   * rate-period line that restated the same month in different units, and
   * labels pinned to the left margin with their figures pinned to the right.
   * Every figure was correct and the page was still unreadable, which is the
   * only kind of layout bug that matters on a pay document.
   */
  render(detail: SalaryLineDetailView, companyName: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const isDraft = detail.run.status === 'DRAFT';

      // On EVERY page, not just the first: an itemised month runs to two
      // pages, and an unwatermarked second page is exactly the one that gets
      // photographed and forwarded.
      if (isDraft) {
        doc.on('pageAdded', () => this.watermark(doc));
        this.watermark(doc);
      }

      this.header(doc, companyName, detail, isDraft);

      // The half-day rate, which the removed formula line used to carry.
      // Folded into the facts panel instead of printed as an equation: an
      // employee wants to know what a half-day is worth, not to be shown the
      // multiplication.
      const rates = [
        ...new Set(
          detail.breakdown
            .map((entry) => entry.rate)
            .filter((rate): rate is string => rate !== null),
        ),
      ];
      const firstRate = rates[0];
      const periodFrom = detail.breakdown[0]?.from;
      const periodTo = detail.breakdown[detail.breakdown.length - 1]?.to;
      this.factsPanel(doc, [
        ['Employee', detail.employeeName],
        [
          'Period',
          periodFrom && periodTo
            ? `${formatDate(periodFrom)} - ${formatDate(periodTo)}`
            : detail.period.label,
        ],
        [
          'Half-day rate',
          rates.length === 0
            ? 'No rate on file'
            : rates.length === 1 && firstRate
              ? money(firstRate)
              : 'Changed in month',
        ],
        ['Payable half-days', formatUnits(detail.payableUnits)],
      ]);

      // The salary calculation, read top to bottom as a subtraction:
      //
      //   Total salary for November 2026        Rs. 15,000.00
      //   Less unpaid leave and absence (6)      -Rs. 1,500.00
      //   Less sessions not marked (39)         -Rs. 15,600.00
      //   Earned                                Rs. 13,500.00
      //   Less advance collected (2)             -Rs. 4,000.00
      //   SALARY TO PAY                          Rs. 9,500.00
      //
      // `Earned` is the run's own `amount` — the figure board 4.13 shows as
      // the gross — and it is kept visible rather than folded away so an
      // admin can reconcile the payslip against the run screen line by line.
      // The two subtractions either side of it are what the employee asks
      // about. It drops out entirely when neither subtraction applies.
      this.heading(doc, 'Salary calculation');
      this.amountRow(
        doc,
        `Total salary for ${detail.period.label}`,
        money(detail.fullMonthAmount),
      );
      if (detail.unpaidLeaveAmount !== '0.00') {
        this.amountRow(
          doc,
          `Less unpaid leave and absence (${formatUnits(detail.unpaidLeaveUnits)} half-days)`,
          deduction(detail.unpaidLeaveAmount),
          { color: DEDUCTION },
        );
      }
      // Its own line, never folded into the one above. Both reduce pay the
      // same way, but "you were away" and "nobody wrote down whether you
      // were" are different accusations, and only one of them is about the
      // employee. The itemised table further down is what this line points at.
      if (detail.unmarkedAmount !== '0.00') {
        this.amountRow(
          doc,
          `Less sessions not marked (${formatUnits(detail.unmarkedUnits)} half-days)`,
          deduction(detail.unmarkedAmount),
          { color: DEDUCTION },
        );
      }
      // Suppressed when nothing was deducted above it: for an employee
      // present every session, `Earned` repeats the full-month figure
      // verbatim and the subtraction it belongs to has no terms. Three
      // identical rupee figures in a column read as a mistake.
      if (
        detail.unpaidLeaveAmount !== '0.00' ||
        detail.unmarkedAmount !== '0.00'
      ) {
        this.amountRow(doc, 'Earned', money(detail.amount), {
          bold: true,
          color: INK,
        });
      }

      // Shown only when there is something to show: a payslip for someone
      // who took no advance should look exactly as it did before this
      // feature existed, not carry a row of zeroes.
      if (detail.advanceDeducted !== '0.00') {
        const count = detail.advancesCollected.length;
        this.amountRow(
          doc,
          count > 0
            ? `Less advance collected (${count})`
            : 'Less advance collected',
          deduction(detail.advanceDeducted),
          { color: DEDUCTION },
        );
      }

      this.amountRow(doc, 'Salary to pay', money(detail.netAmount), {
        bold: true,
        color: INK,
        size: 12.5,
        fill: PANEL,
        rule: true,
      });

      if (detail.advancesAreProjected && detail.advanceDeducted !== '0.00') {
        // A draft recovers nothing yet, so this figure is what finalising
        // WOULD take. Saying so matters more on a document that leaves the
        // building than anywhere on screen.
        this.note(
          doc,
          'Advance recovery is provisional until the month is finalised.',
        );
      }

      // Only when the rate actually moved mid-month, or one is missing. The
      // single-rate case is already stated in the facts panel, and repeating
      // it as a one-row table is what made the old document restate the same
      // month twice in two different units.
      if (rates.length > 1 || detail.breakdown.some((e) => e.rate === null)) {
        this.heading(doc, 'Rate periods');
        // One label, not a date column and a description column: a full
        // `1 Nov 2026 - 14 Nov 2026` does not fit the date column the dated
        // tables below use, and squeezing it in wrapped the row into the
        // one under it.
        for (const entry of detail.breakdown) {
          this.amountRow(
            doc,
            entry.rate === null
              ? `${formatDate(entry.from)} - ${formatDate(entry.to)}  ·  ${formatUnits(entry.units)} half-days, no rate on file`
              : `${formatDate(entry.from)} - ${formatDate(entry.to)}  ·  ${formatUnits(entry.units)} half-days at ${money(entry.rate)}`,
            money(entry.amount),
            { color: entry.rate === null ? DEDUCTION : BODY },
          );
        }
      }

      // Itemised the same way the deductions are — which day, how much —
      // because "Rs. 4,000 was taken off your pay" is a claim an employee is
      // entitled to see the working for. The calculation above carries only
      // the total.
      if (detail.advancesCollected.length > 0) {
        this.heading(
          doc,
          'Advances collected',
          detail.advancesCollected.length,
        );
        for (const item of detail.advancesCollected) {
          this.listRow(
            doc,
            formatDate(item.advanceDate),
            item.note ?? 'Advance',
            money(item.amount),
          );
        }
        this.amountRow(
          doc,
          'Total advance collected',
          money(detail.advanceDeducted),
          { bold: true, color: INK },
        );
      }

      // **One row per DAY, not per session.** `2026-11-21 · MORNING ·
      // ABSENT` and `2026-11-21 · EVENING · ABSENT` describe one fact — the
      // person was away that day — and a month of paired lines buries it.
      this.heading(doc, 'Unpaid leave and absence', detail.unpaidDays.length);
      if (detail.unpaidDays.length === 0) {
        this.emptyRow(doc, 'None');
      }
      for (const day of detail.unpaidDays) {
        this.listRow(doc, formatDate(day.businessDate), describeUnpaidDay(day));
      }

      // Points at what the "sessions not marked" deduction above charged
      // for — days nobody opened the sheet on AND half-days missing from a
      // day that was partly marked. Listing only the second kind, as this
      // once did, left the document deducting for 40 half-days and
      // reporting "none".
      //
      // Paid holidays used to follow this and no longer do: they take
      // nothing away, so on a document whose job is explaining what was
      // taken away they were a section reading "none" more often than not.
      // They remain on the detail SCREEN, which is the audit view (FR-035).
      //
      // The count is the number of ROWS below it, not the number of
      // half-days: a heading reading `(3)` above two lines is a figure a
      // reader has to stop and reconcile. The half-day total is already on
      // the deduction line in the calculation, where it is the thing being
      // charged for.
      const unmarkedCount =
        detail.unrecordedDays.length + detail.unmarkedSessions.length;
      this.heading(doc, 'Sessions not marked', unmarkedCount);
      if (unmarkedCount === 0) {
        this.emptyRow(doc, 'None');
      }
      for (const date of detail.unrecordedDays) {
        this.listRow(
          doc,
          formatDate(date),
          'full day - no attendance recorded',
        );
      }
      for (const row of detail.unmarkedSessions) {
        this.listRow(
          doc,
          formatDate(row.businessDate),
          `${describeSpan(row.session)} - not marked`,
        );
      }

      if (detail.lateSessions.length > 0) {
        this.heading(doc, 'Late arrivals', detail.lateSessions.length);
        for (const row of detail.lateSessions) {
          this.listRow(
            doc,
            formatDate(row.businessDate),
            `${describeSpan(row.session)} - ${row.latenessFlag.toLowerCase().replace(/_/g, ' ')}`,
          );
        }
        // LOAD-BEARING, not a nicety. This is the one document an employee
        // reads unaided, and seeing a lateness flag beside a pay figure
        // invites exactly the wrong inference (BUS-18, OD-01, FR-018).
        this.note(
          doc,
          'Lateness is recorded for review and does not reduce pay.',
          { align: 'left', color: DEDUCTION },
        );
      }

      doc.end();
    });
  }

  /**
   * The draft wash, drawn under everything else so the content stays
   * readable over it.
   *
   * `save`/`restore` carry the GRAPHICS state — not the text cursor. Writing
   * 78pt "DRAFT" halfway down the page leaves `doc.y` there, so every draft
   * payslip used to begin halfway down an otherwise empty page. Putting the
   * cursor back on the top margin is the whole fix.
   */
  private watermark(doc: PDFKit.PDFDocument): void {
    doc.save();
    doc
      .font('Helvetica-Bold')
      .fontSize(78)
      .fillColor('#EDF0F5')
      .rotate(-35, { origin: [300, 420] })
      .text('DRAFT', 60, 380, {
        align: 'center',
        width: 480,
        lineBreak: false,
      });
    doc.restore();

    doc.x = doc.page.margins.left;
    doc.y = doc.page.margins.top;
  }

  /** Company and period on a dark band — the one piece of the page that says what the document is before anything is read. */
  private header(
    doc: PDFKit.PDFDocument,
    companyName: string,
    detail: SalaryLineDetailView,
    isDraft: boolean,
  ): void {
    const left = doc.page.margins.left;
    const right = doc.page.width - doc.page.margins.right;
    const top = doc.y;
    const height = 70;

    doc
      .save()
      .rect(left, top, right - left, height)
      .fill(BRAND)
      .restore();

    doc.font('Helvetica-Bold').fontSize(17).fillColor(ON_BRAND);
    doc.text(
      this.fit(doc, companyName, right - left - 230),
      left + 18,
      top + 18,
      {
        lineBreak: false,
      },
    );
    doc
      .font('Helvetica')
      .fontSize(8.5)
      .fillColor(ON_BRAND_MUTED)
      .text('PAYSLIP', left + 18, top + 45, {
        characterSpacing: 1.6,
        lineBreak: false,
      });

    doc
      .font('Helvetica-Bold')
      .fontSize(13)
      .fillColor(ON_BRAND)
      .text(detail.period.label, right - 218, top + 20, {
        width: 200,
        align: 'right',
        lineBreak: false,
      });
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor(ON_BRAND_MUTED)
      .text(
        `${isDraft ? 'Draft' : 'Finalised'} · v${detail.run.version}`,
        right - 218,
        top + 45,
        { width: 200, align: 'right', lineBreak: false },
      );

    doc.x = left;
    doc.y = top + height + 18;
  }

  /**
   * The facts the rest of the page leans on — who, which month, what a
   * half-day is worth, how many were payable — in one bordered panel.
   *
   * Two columns rather than four stacked lines because these are read in
   * pairs: name against period, rate against half-day count.
   */
  private factsPanel(
    doc: PDFKit.PDFDocument,
    pairs: Array<[string, string]>,
  ): void {
    const left = doc.page.margins.left;
    const right = doc.page.width - doc.page.margins.right;
    const columns = 2;
    const rows = Math.ceil(pairs.length / columns);
    const rowHeight = 36;
    const height = rows * rowHeight + 8;
    const top = doc.y;
    const columnWidth = (right - left) / columns;

    doc.save();
    doc
      .roundedRect(left, top, right - left, height, 6)
      .lineWidth(0.8)
      .fillAndStroke(PANEL, RULE);
    doc.restore();

    pairs.forEach(([label, value], index) => {
      const column = index % columns;
      const row = Math.floor(index / columns);
      const x = left + 18 + column * columnWidth;
      const y = top + 12 + row * rowHeight;
      const width = columnWidth - 30;

      doc
        .font('Helvetica')
        .fontSize(7.5)
        .fillColor(MUTED)
        .text(label.toUpperCase(), x, y, {
          characterSpacing: 0.9,
          width,
          lineBreak: false,
        });
      doc.font('Helvetica-Bold').fontSize(11).fillColor(INK);
      doc.text(this.fit(doc, value, width), x, y + 12, {
        width,
        lineBreak: false,
      });
    });

    doc.x = left;
    doc.y = top + height;
  }

  /** A small-caps section label with a rule under it, and the count of what follows. */
  private heading(
    doc: PDFKit.PDFDocument,
    title: string,
    count?: number,
  ): void {
    this.ensureSpace(doc, 60);
    const left = doc.page.margins.left;
    const right = doc.page.width - doc.page.margins.right;
    const y = doc.y + 18;

    doc
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .fillColor(MUTED)
      .text(
        count === undefined
          ? title.toUpperCase()
          : `${title.toUpperCase()} (${count})`,
        left,
        y,
        { characterSpacing: 1, width: right - left, lineBreak: false },
      );

    const ruleY = y + 14;
    doc
      .save()
      .moveTo(left, ruleY)
      .lineTo(right, ruleY)
      .lineWidth(1)
      .strokeColor(RULE)
      .stroke()
      .restore();

    doc.x = left;
    doc.y = ruleY + 7;
  }

  /**
   * One row of the salary calculation: a label on the left, a figure
   * right-aligned inside {@link AMOUNT_COLUMN}, on one baseline, with a
   * hairline under it.
   *
   * Drawn as two positioned `text` calls rather than one right-aligned
   * string, because pdfkit right-aligns the WHOLE string — label and all —
   * which left the figures ragged and unreadable as a column. A payslip's
   * numbers have to line up or the subtraction cannot be followed.
   */
  private amountRow(
    doc: PDFKit.PDFDocument,
    label: string,
    value: string,
    opts: {
      bold?: boolean;
      color?: string;
      size?: number;
      fill?: string;
      rule?: boolean;
    } = {},
  ): void {
    const size = opts.size ?? 10.5;
    const height = size + 15;
    this.ensureSpace(doc, height);

    const left = doc.page.margins.left;
    const right = doc.page.width - doc.page.margins.right;
    const top = doc.y;
    const font = opts.bold ? 'Helvetica-Bold' : 'Helvetica';
    const color = opts.color ?? BODY;

    if (opts.fill) {
      doc
        .save()
        .rect(left, top, right - left, height)
        .fill(opts.fill)
        .restore();
    }
    if (opts.rule) {
      doc
        .save()
        .moveTo(left, top)
        .lineTo(right, top)
        .lineWidth(1)
        .strokeColor(RULE)
        .stroke()
        .restore();
    }

    doc.font(font).fontSize(size);
    const textY = top + (height - doc.currentLineHeight()) / 2;
    doc.fillColor(color).text(label, left + 10, textY, {
      width: right - left - AMOUNT_COLUMN - 22,
      lineBreak: false,
    });
    doc.font(font).fontSize(size).fillColor(color);
    doc.text(value, right - AMOUNT_COLUMN - 10, textY, {
      width: AMOUNT_COLUMN,
      align: 'right',
      lineBreak: false,
    });

    if (!opts.fill) {
      doc
        .save()
        .moveTo(left, top + height)
        .lineTo(right, top + height)
        .lineWidth(0.7)
        .strokeColor(HAIRLINE)
        .stroke()
        .restore();
    }

    doc.x = left;
    doc.y = top + height;
  }

  /** A date, what happened on it, and — for advances and rate periods — what it was worth. */
  private listRow(
    doc: PDFKit.PDFDocument,
    date: string,
    description: string,
    value?: string,
    opts: { color?: string } = {},
  ): void {
    const size = 10;
    const height = 19;
    this.ensureSpace(doc, height);

    const left = doc.page.margins.left;
    const right = doc.page.width - doc.page.margins.right;
    const top = doc.y;
    const dateWidth = 96;
    const descriptionX = left + 10 + dateWidth + 8;
    const descriptionWidth =
      right - descriptionX - (value === undefined ? 10 : AMOUNT_COLUMN + 14);

    doc.font('Helvetica').fontSize(size);
    const textY = top + (height - doc.currentLineHeight()) / 2;

    // `fit` on the date too, not just the description: `lineBreak: false`
    // is not a guarantee — pdfkit still broke an over-wide date column onto
    // a second line, which then ran through the row under it.
    doc.fillColor(INK).text(this.fit(doc, date, dateWidth), left + 10, textY, {
      width: dateWidth,
      lineBreak: false,
    });
    doc
      .font('Helvetica')
      .fontSize(size)
      .fillColor(opts.color ?? BODY);
    doc.text(
      this.fit(doc, description, descriptionWidth),
      descriptionX,
      textY,
      {
        width: descriptionWidth,
        lineBreak: false,
      },
    );
    if (value !== undefined) {
      doc
        .font('Helvetica')
        .fontSize(size)
        .fillColor(opts.color ?? INK)
        .text(value, right - AMOUNT_COLUMN - 10, textY, {
          width: AMOUNT_COLUMN,
          align: 'right',
          lineBreak: false,
        });
    }

    doc
      .save()
      .moveTo(left, top + height)
      .lineTo(right, top + height)
      .lineWidth(0.7)
      .strokeColor(HAIRLINE)
      .stroke()
      .restore();

    doc.x = left;
    doc.y = top + height;
  }

  /** `None` under a section heading — said once, quietly, rather than glued to the heading as `Paid holidays: none`. */
  private emptyRow(doc: PDFKit.PDFDocument, text: string): void {
    const height = 19;
    this.ensureSpace(doc, height);
    const left = doc.page.margins.left;
    const top = doc.y;

    doc.font('Helvetica').fontSize(10).fillColor(MUTED);
    doc.text(text, left + 10, top + (height - doc.currentLineHeight()) / 2, {
      lineBreak: false,
    });

    doc.x = left;
    doc.y = top + height;
  }

  /** A qualification on the figures above it — smaller, muted, and never mistakable for a line of the calculation. */
  private note(
    doc: PDFKit.PDFDocument,
    text: string,
    opts: { align?: 'left' | 'right'; color?: string } = {},
  ): void {
    this.ensureSpace(doc, 20);
    const left = doc.page.margins.left;
    const right = doc.page.width - doc.page.margins.right;
    const top = doc.y + 5;

    doc
      .font('Helvetica')
      .fontSize(8.5)
      .fillColor(opts.color ?? MUTED)
      .text(text, left + 10, top, {
        width: right - left - 20,
        align: opts.align ?? 'right',
        lineBreak: false,
      });

    doc.x = left;
    doc.y = top + 12;
  }

  /**
   * Breaks the page before a block rather than after it.
   *
   * pdfkit adds pages on its own when `text()` overflows, but a row here is
   * a fill, a rule and two positioned strings — left to itself it would
   * split a filled row across the fold, or orphan a section heading at the
   * bottom of a page.
   */
  private ensureSpace(doc: PDFKit.PDFDocument, height: number): void {
    const bottom = doc.page.height - doc.page.margins.bottom;
    if (doc.y + height > bottom) doc.addPage();
  }

  /**
   * Trims a string to a width, with an ASCII ellipsis.
   *
   * Every string here is positioned with `lineBreak: false`, which makes
   * pdfkit draw straight past the column rather than wrap — so an
   * admin-entered name or advance note long enough to collide with the
   * figures column has to be cut before it is drawn. `...` rather than `…`
   * for the same WinAnsi reason as {@link CURRENCY}.
   *
   * The caller must have set the font and size already: the measurement is
   * only true for the font it will actually be drawn in.
   */
  private fit(doc: PDFKit.PDFDocument, text: string, width: number): string {
    if (doc.widthOfString(text) <= width) return text;
    let trimmed = text;
    while (trimmed.length > 1 && doc.widthOfString(`${trimmed}...`) > width) {
      trimmed = trimmed.slice(0, -1);
    }
    return `${trimmed.trimEnd()}...`;
  }

  private hmac(payload: string): string {
    const secret = loadEnv().FILE_URL_SECRET;
    return createHmac('sha256', secret).update(payload).digest('base64url');
  }

  /** Constant-time comparison — a timing side-channel would otherwise leak how many leading bytes of a forged signature are right. */
  private safeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
  }
}
