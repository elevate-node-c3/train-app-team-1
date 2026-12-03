import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { RequireRole, requireIdempotencyKey } from '@app/common';

import { ChangeFareDto } from './dto/change-fare.dto.js';
import { ListAuditQueryDto } from './dto/list-audit.dto.js';
import { PublishTimetableDto } from './dto/publish-timetable.dto.js';
import {
  CancelTripDto,
  CancellationIdParamDto,
  DelayTripDto,
  TripIdParamDto,
} from './dto/trip-disruption.dto.js';
import {
  OperationsService,
  type ChangeFareResult,
  type ListAuditResult,
  type PublishTimetableResult,
} from './services/operations.service.js';
import { RefundOperationsService } from './services/refund-operations.service.js';
/** Check shape, role, and retry keys; catalog owns business rules. */
@Controller('operations')
export class OperationsController {
  constructor(
    private readonly operations: OperationsService,
    private readonly refunds: RefundOperationsService,
  ) {}

  @Post('timetables')
  @RequireRole('operator')
  @HttpCode(HttpStatus.CREATED)
  async publishTimetable(
    @Body() body: PublishTimetableDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<PublishTimetableResult> {
    return this.operations.publishTimetable(
      body,
      requireIdempotencyKey(idempotencyKey),
    );
  }

  @Post('fares')
  @RequireRole('operator')
  @HttpCode(HttpStatus.CREATED)
  async changeFare(
    @Body() body: ChangeFareDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<ChangeFareResult> {
    return this.operations.changeFare(
      body,
      requireIdempotencyKey(idempotencyKey),
    );
  }

  @Get('audit')
  @RequireRole('operator')
  async listAudit(@Query() query: ListAuditQueryDto): Promise<ListAuditResult> {
    return this.operations.listAudit(query);
  }

  @Post('trips/cancel')
  @RequireRole('operator')
  @HttpCode(HttpStatus.ACCEPTED)
  async cancelTrip(
    @Body() body: CancelTripDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.operations.cancelTrip(body, idempotencyKey?.trim() || undefined);
  }

  @Get('trips/:tripId/cancellation')
  @RequireRole('operator')
  async getTripCancellationByTrip(@Param() params: TripIdParamDto) {
    return this.operations.getTripCancellation({ tripId: params.tripId });
  }

  @Get('cancellations/:cancellationId')
  @RequireRole('operator')
  async getTripCancellationById(@Param() params: CancellationIdParamDto) {
    return this.operations.getTripCancellation({
      cancellationId: params.cancellationId,
    });
  }

  @Post('trips/delay')
  @RequireRole('operator')
  @HttpCode(HttpStatus.OK)
  async delayTrip(
    @Body() body: DelayTripDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.operations.delayTrip(body, idempotencyKey?.trim() || undefined);
  }

  @Get('refunds')
  @RequireRole('operator')
  async listFailedRefunds(@Query('limit') limit?: string) {
    return this.refunds.listFailedRefunds(limit ? Number(limit) : undefined);
  }

  @Post('refunds/:refundId/retry')
  @RequireRole('operator')
  @HttpCode(HttpStatus.CREATED)
  async retryRefund(
    @Param('refundId') refundId: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.refunds.retryRefund(
      refundId,
      requireIdempotencyKey(idempotencyKey),
    );
  }
}
