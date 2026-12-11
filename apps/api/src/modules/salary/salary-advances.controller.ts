import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import {
  advanceHistoryQuerySchema,
  AppError,
  listAdvanceEmployeesQuerySchema,
  recordSalaryAdvanceSchema,
  updateSalaryAdvanceSchema,
} from '@field-sales/shared';

import { Audited } from '../../common/decorators/audited.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { AuthenticatedRequest } from '../../common/guards/jwt-auth.guard';
import { RequireIdempotencyKeyGuard } from '../../common/guards/require-idempotency-key.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { SalaryAdvanceService } from './salary-advance.service';

class ListAdvanceEmployeesQueryDto extends createZodDto(
  listAdvanceEmployeesQuerySchema,
) {}
class AdvanceHistoryQueryDto extends createZodDto(advanceHistoryQuerySchema) {}
class RecordSalaryAdvanceDto extends createZodDto(recordSalaryAdvanceSchema) {}
class UpdateSalaryAdvanceDto extends createZodDto(updateSalaryAdvanceSchema) {}

/**
 * 013-salary-advances / contracts/salary-advances.md.
 *
 * **Company Admin only, on every route, with no exception** — unlike
 * `salary.controller.ts`, whose payslip route is `@Public()` behind a signed
 * token. Nothing here is shareable with the employee: the balance screen
 * exists so management can see a drawing habit before approving the next
 * request, and the person it describes has no login at all.
 *
 * Roles stay per-method anyway, matching the sibling controller and the
 * reasoning `shops.controller.ts` records: a class-level gate is what has to
 * be unpicked the first time one route needs a second role.
 */
@ApiTags('salary-advances')
@Controller('salary-advances')
@UseGuards(RolesGuard)
export class SalaryAdvancesController {
  constructor(private readonly advances: SalaryAdvanceService) {}

  /**
   * `GET /salary-advances/employees` — the roster with each balance. A read:
   * no key, no audit.
   */
  @Roles('COMPANY_ADMIN')
  @Get('employees')
  async listEmployees(
    @Req() request: AuthenticatedRequest,
    @Query() query: ListAdvanceEmployeesQueryDto,
  ) {
    return this.advances.listEmployees(this.requireCompanyId(request), query);
  }

  /** `GET /salary-advances/employees/:userId` — the balance card and history. */
  @Roles('COMPANY_ADMIN')
  @Get('employees/:userId')
  async getEmployee(
    @Req() request: AuthenticatedRequest,
    @Param('userId') userId: string,
    @Query() query: AdvanceHistoryQueryDto,
  ) {
    return this.advances.getEmployee(
      this.requireCompanyId(request),
      userId,
      query,
    );
  }

  /**
   * `POST /salary-advances` — record an advance.
   *
   * The idempotency key matters more here than on any other route in the
   * app: every other command is idempotent because repeating it would
   * duplicate a *record*, and this one would duplicate a *debit* against a
   * person's pay. A double-tapped button must not cost somebody money.
   *
   * `periodYear`, `periodMonth`, `exceededBalance` and
   * `monthlySalarySnapshot` are absent from the schema and `.strict()`, so a
   * client sending any of them gets a `400` rather than a silent strip
   * (Constitution rule 1).
   */
  @Roles('COMPANY_ADMIN')
  @Post()
  @UseGuards(RequireIdempotencyKeyGuard)
  @Audited('salary-advance.recorded', 'SalaryAdvance')
  async record(
    @Req() request: AuthenticatedRequest,
    @Body() body: RecordSalaryAdvanceDto,
  ) {
    return this.advances.record(
      this.requireCompanyId(request),
      this.requireCallerId(request),
      body,
    );
  }

  /**
   * `PATCH /salary-advances/:id` — correct an advance entered wrongly.
   *
   * No `Idempotency-Key`. The guard exists for commands a retry would
   * DUPLICATE, and this one is naturally idempotent: the body is the whole
   * corrected record, so replaying it writes the same values a second time.
   * `POST /salary-advances` keeps the guard precisely because a replay there
   * would cost somebody money twice.
   */
  @Roles('COMPANY_ADMIN')
  @Patch(':id')
  @Audited('salary-advance.updated', 'SalaryAdvance')
  async update(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: UpdateSalaryAdvanceDto,
  ) {
    return this.advances.updateAdvance(
      this.requireCompanyId(request),
      id,
      body,
    );
  }

  /**
   * `DELETE /salary-advances/:id` — remove an advance entirely.
   *
   * A hard delete, replacing the struck-through reversal this ledger shipped
   * with: an entry that should never have existed stops cluttering the
   * admin's history. The `@Audited` entry naming the actor is the only trace
   * that survives, which is the accepted cost of the decision.
   *
   * Refused once a finalised run has recovered against it — settlement rows
   * point at this one and a payslip already deducted the money.
   */
  @Roles('COMPANY_ADMIN')
  @Delete(':id')
  @Audited('salary-advance.deleted', 'SalaryAdvance')
  async remove(@Req() request: AuthenticatedRequest, @Param('id') id: string) {
    return this.advances.deleteAdvance(this.requireCompanyId(request), id);
  }

  /** Every route's own `@Roles` already guarantees a tenant companyId exists — defensive, same posture as `salary.controller.ts`. */
  private requireCompanyId(request: AuthenticatedRequest): string {
    const companyId = request.user?.companyId;
    if (!companyId) {
      throw new AppError(
        'FORBIDDEN_ROLE',
        'This action requires a company-scoped account.',
      );
    }
    return companyId;
  }

  private requireCallerId(request: AuthenticatedRequest): string {
    const sub = request.user?.sub;
    if (!sub) {
      throw new AppError(
        'INVALID_CREDENTIALS',
        'Missing authenticated user context.',
      );
    }
    return sub;
  }
}
