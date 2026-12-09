import {
  Body,
  Controller,
  Get,
  Param,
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
  voidSalaryAdvanceSchema,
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
class VoidSalaryAdvanceDto extends createZodDto(voidSalaryAdvanceSchema) {}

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
   * `POST /salary-advances/:id/void` — reverse an advance.
   *
   * Not a DELETE, and not only because the row survives: this is a recorded
   * decision with an actor and a reason, which is a different thing from the
   * row going away. Refused outright once a finalised run has recovered
   * against it.
   */
  @Roles('COMPANY_ADMIN')
  @Post(':id/void')
  @UseGuards(RequireIdempotencyKeyGuard)
  @Audited('salary-advance.voided', 'SalaryAdvance')
  async voidAdvance(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: VoidSalaryAdvanceDto,
  ) {
    return this.advances.voidAdvance(
      this.requireCompanyId(request),
      this.requireCallerId(request),
      id,
      body.reason,
    );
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
