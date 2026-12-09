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
   */
  render(detail: SalaryLineDetailView, companyName: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const isDraft = detail.run.status === 'DRAFT';

      // The draft watermark goes down FIRST, so the content sits over it and
      // stays readable. A draft payslip must be unmistakable at a glance.
      if (isDraft) {
        doc.save();
        doc
          .fontSize(72)
          .fillColor('#E6EAF1')
          .rotate(-35, { origin: [300, 400] })
          .text('DRAFT', 80, 360, { align: 'center' });
        doc.restore();

        // `save`/`restore` carry the GRAPHICS state — not the text cursor.
        // Writing 72pt "DRAFT" at y=360 left `doc.y` near 450, so every
        // draft payslip began halfway down an otherwise empty page. Putting
        // the cursor back on the top margin is the whole fix; it is
        // unconditional below only to keep one code path.
        doc.x = doc.page.margins.left;
        doc.y = doc.page.margins.top;
      }

      doc.fillColor('#141A26').fontSize(18).text(companyName);
      doc
        .fontSize(13)
        .fillColor('#5A6474')
        .text(`Payslip · ${detail.period.label}`);
      doc.moveDown(1);

      doc.fontSize(16).fillColor('#141A26').text(detail.employeeName);
      doc
        .fontSize(10)
        .fillColor('#5A6474')
        .text(`${isDraft ? 'Draft' : 'Finalised'} · v${detail.run.version}`);
      doc.moveDown(1);

      doc
        .fontSize(11)
        .fillColor('#141A26')
        .text('salary = payable half-days × half-day rate');
      doc.moveDown(0.5);

      for (const entry of detail.breakdown) {
        const rate =
          entry.rate === null ? 'no rate on file' : `${CURRENCY}${entry.rate}`;
        doc
          .fontSize(10)
          .fillColor(entry.rate === null ? '#6B3904' : '#3A4353')
          .text(
            `${entry.from} – ${entry.to}  ·  ${entry.units} half-days × ${rate} = ${CURRENCY}${entry.amount}`,
          );
      }

      doc.moveDown(0.8);

      // The salary calculation, read top to bottom as a subtraction:
      //
      //   Total salary for November 2026       Rs.24,000.00
      //   Less unpaid leave and absence (3)    -Rs.1,200.00
      //   Less sessions not marked (39)       -Rs.15,600.00
      //   Earned                                Rs.7,200.00
      //   Less advance collected               -Rs.4,000.00
      //   Salary to pay                         Rs.3,200.00
      //
      // `Earned` is the run's own `amount` — the figure board 4.13 shows as
      // the gross — and it is kept visible rather than folded away so an
      // admin can reconcile the payslip against the run screen line by line.
      // The two subtractions either side of it are what the employee asks
      // about. It drops out entirely when neither subtraction applies.
      this.calcLine(
        doc,
        `Total salary for ${detail.period.label}`,
        `${CURRENCY}${detail.fullMonthAmount}`,
      );
      if (detail.unpaidLeaveAmount !== '0.00') {
        this.calcLine(
          doc,
          `Less unpaid leave and absence (${formatUnits(detail.unpaidLeaveUnits)} half-days)`,
          `${MINUS}${CURRENCY}${detail.unpaidLeaveAmount}`,
          '#6B3904',
        );
      }
      // Its own line, never folded into the one above. Both reduce pay the
      // same way, but "you were away" and "nobody wrote down whether you
      // were" are different accusations, and only one of them is about the
      // employee. The itemised list further down is what this line points at.
      if (detail.unmarkedAmount !== '0.00') {
        this.calcLine(
          doc,
          `Less sessions not marked (${formatUnits(detail.unmarkedUnits)} half-days)`,
          `${MINUS}${CURRENCY}${detail.unmarkedAmount}`,
          '#6B3904',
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
        this.calcLine(
          doc,
          'Earned',
          `${CURRENCY}${detail.amount}`,
          '#141A26',
          12,
        );
      }

      // Shown only when there is something to show: a payslip for someone
      // who took no advance should look exactly as it did before this
      // feature existed, not carry a row of zeroes.
      if (detail.advanceDeducted !== '0.00') {
        this.calcLine(
          doc,
          'Less advance collected',
          `${MINUS}${CURRENCY}${detail.advanceDeducted}`,
          '#6B3904',
        );
      }

      doc.moveDown(0.2);
      this.calcLine(
        doc,
        'Salary to pay',
        `${CURRENCY}${detail.netAmount}`,
        '#141A26',
        15,
      );

      if (detail.advancesAreProjected && detail.advanceDeducted !== '0.00') {
        // A draft recovers nothing yet, so this figure is what finalising
        // WOULD take. Saying so matters more on a document that leaves the
        // building than anywhere on screen.
        doc
          .fontSize(9)
          .fillColor('#5A6474')
          .text(
            'Advance recovery is provisional until the month is finalised.',
            { align: 'right' },
          );
      }
      doc.moveDown(1);

      // **One line per DAY, not per session.** `2026-11-21 · MORNING ·
      // ABSENT` and `2026-11-21 · EVENING · ABSENT` describe one fact — the
      // person was away that day — and a month of paired lines buries it.
      this.section(doc, 'Unpaid leave and absence', detail.unpaidDays.length);
      for (const day of detail.unpaidDays) {
        doc
          .fontSize(10)
          .fillColor('#3A4353')
          .text(`${day.businessDate} · ${describeUnpaidDay(day)}`);
      }

      // **Holidays only; weekly offs are not listed.** A weekly off is the
      // ordinary shape of the week rather than an event, and four or five of
      // them a month crowded out the lines an employee actually reads. Both
      // are still paid and both still appear on the detail SCREEN, where
      // FR-035 wants the paid non-working days visible — this is the
      // document, not the audit view.
      const holidays = detail.paidNonWorking.filter(
        (row) => row.status === 'HOLIDAY',
      );
      this.section(doc, 'Paid holidays', holidays.length);
      for (const row of holidays) {
        doc
          .fontSize(10)
          .fillColor('#3A4353')
          .text(`${row.businessDate} · ${row.session} · holiday (paid)`);
      }

      // Points at what the "sessions not marked" deduction above charged
      // for — days nobody opened the sheet on AND half-days missing from a
      // day that was partly marked. Listing only the second kind, as this
      // did, left the document deducting for 40 half-days and reporting
      // "none".
      const unmarkedCount =
        detail.unrecordedDays.length * 2 + detail.unmarkedSessions.length;
      this.section(doc, 'Sessions not marked', unmarkedCount);
      if (detail.unrecordedDays.length > 0) {
        doc
          .fontSize(10)
          .fillColor('#3A4353')
          .text(
            `${detail.unrecordedDays.length} ${detail.unrecordedDays.length === 1 ? 'day' : 'days'} with no attendance recorded: ${detail.unrecordedDays.join(', ')}`,
          );
      }
      for (const row of detail.unmarkedSessions) {
        doc
          .fontSize(10)
          .fillColor('#3A4353')
          .text(`${row.businessDate} · ${row.session} · not marked`);
      }

      // Itemised the same way late arrivals are — which day, how much —
      // because "₹4,000 was taken off your pay" is a claim an employee is
      // entitled to see the working for. The calculation above carries only
      // the total.
      if (detail.advancesCollected.length > 0) {
        doc.moveDown(0.5);
        doc.fontSize(11).fillColor('#6B3904').text('Advances collected');
        for (const item of detail.advancesCollected) {
          doc
            .fontSize(10)
            .fillColor('#3A4353')
            .text(`${item.advanceDate} · ${CURRENCY}${item.amount}`);
        }
        doc
          .fontSize(10)
          .fillColor('#3A4353')
          .text(
            `Total advance collected  ${CURRENCY}${detail.advanceDeducted}`,
          );
      }

      if (detail.lateSessions.length > 0) {
        doc.moveDown(0.5);
        doc.fontSize(11).fillColor('#6B3904').text('Late arrivals');
        for (const row of detail.lateSessions) {
          doc
            .fontSize(10)
            .fillColor('#3A4353')
            .text(`${row.businessDate} · ${row.session} · ${row.latenessFlag}`);
        }
        // LOAD-BEARING, not a nicety. This is the one document an employee
        // reads unaided, and seeing a lateness flag beside a pay figure
        // invites exactly the wrong inference (BUS-18, OD-01, FR-018).
        doc
          .fontSize(10)
          .fillColor('#6B3904')
          .text('Lateness is recorded for review and does not reduce pay.');
      }

      doc.end();
    });
  }

  /**
   * One right-aligned row of the salary calculation: a label on the left and
   * a figure on the right, on the same baseline.
   *
   * Drawn as two positioned `text` calls rather than one right-aligned
   * string, because pdfkit right-aligns the WHOLE string — label and all —
   * which left the figures ragged and unreadable as a column. A payslip's
   * numbers have to line up or the subtraction cannot be followed.
   */
  private calcLine(
    doc: PDFKit.PDFDocument,
    label: string,
    value: string,
    color = '#3A4353',
    size = 11,
  ): void {
    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    const y = doc.y;
    doc.fontSize(size).fillColor(color).text(label, left, y, { width });
    doc.fontSize(size).fillColor(color).text(value, left, y, {
      width,
      align: 'right',
    });
  }

  private section(doc: PDFKit.PDFDocument, title: string, count: number): void {
    doc.moveDown(0.5);
    doc
      .fontSize(11)
      .fillColor('#141A26')
      .text(count === 0 ? `${title}: none` : `${title} (${count})`);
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
