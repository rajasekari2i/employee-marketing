import { Module } from '@nestjs/common';

import { AssignmentsModule } from '../assignments/assignments.module';

import { PayslipService } from './payslip.service';
import { SalaryController } from './salary.controller';
import { SalaryAdvancesController } from './salary-advances.controller';
import { SalaryAdvanceService } from './salary-advance.service';
import { SalaryRunService } from './salary-run.service';

/**
 * 012-monthly-salary-run. Salary is its own aggregate — it does not merely
 * report over attendance, it WRITES records that must outlive the data they
 * were computed from, with their own versioning and lock rules. That is the
 * whole difference between this module and `reports`.
 *
 * Two providers, split on a real seam: `SalaryRunService` owns the arithmetic
 * and the state machine, `PayslipService` owns rendering and holds the only
 * `pdfkit` import. A document format changes independently of money.
 *
 * `CompanyClock` comes from `AssignmentsModule`, which exports it, as
 * `VisitsModule`, `ReportsModule` and `AttendanceModule` all do.
 *
 * 013-salary-advances lives HERE rather than in a module of its own, and
 * that is deliberate. Finalising a run has to recover advances inside the
 * same transaction that locks it — one commit, or neither thing happened —
 * so `SalaryRunService` depends on `SalaryAdvanceService` directly. Two
 * modules would mean two-way imports between them for no gain: advances are
 * salary, and the seam between the ledger and the run is a service boundary,
 * not a module one.
 */
@Module({
  imports: [AssignmentsModule],
  controllers: [SalaryController, SalaryAdvancesController],
  providers: [SalaryRunService, PayslipService, SalaryAdvanceService],
})
export class SalaryModule {}
