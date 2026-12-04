import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  type AuthenticatedCaller,
  CurrentCaller,
  RequireRole,
  requireIdempotencyKey,
} from '@app/common';

import { ChangeFareDto } from './dto/change-fare.dto.js';
import { ListAuditQueryDto } from './dto/list-audit.dto.js';
import { PublishTimetableDto } from './dto/publish-timetable.dto.js';
import {
  ListDeadLettersQueryDto,
  ListParkedSagasQueryDto,
  ReconciliationReportQueryDto,
  ReplayDeadLetterParamDto,
  ReplayDeadLetterQueueParamDto,
  RunReconciliationBodyDto,
  UnparkSagaBodyDto,
  UnparkSagaParamDto,
} from './dto/reconciliation-operations.dto.js';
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
import { ReconciliationOperationsService } from './services/reconciliation-operations.service.js';
import { DeadLetterOperationsService } from './services/dead-letter-operations.service.js';
/** Check shape, role, and retry keys; catalog owns business rules. */
@Controller('operations')
export class OperationsController {
  constructor(
    private readonly operations: OperationsService,
    private readonly refunds: RefundOperationsService,
    @Optional()
    private readonly reconciliationOps?: ReconciliationOperationsService,
    @Optional()
    private readonly deadLetterOps?: DeadLetterOperationsService,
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

  @Post('reconciliation/run')
  @RequireRole('operator')
  @HttpCode(HttpStatus.OK)
  async runReconciliation(
    @Body() body: RunReconciliationBodyDto,
    @CurrentCaller() caller?: AuthenticatedCaller,
  ) {
    return this.reconciliationOps!.runReconciliation(
      body.window,
      caller?.accountId ?? '',
    );
  }

  @Get('reconciliation/report')
  @RequireRole('operator')
  async getReconciliationReport(
    @Query() query: ReconciliationReportQueryDto,
  ) {
    return this.reconciliationOps!.getReport(query);
  }

  @Post('sagas/sweep')
  @RequireRole('operator')
  @HttpCode(HttpStatus.OK)
  async runSagaSweep(@CurrentCaller() caller?: AuthenticatedCaller) {
    return this.reconciliationOps!.runSagaSweep(caller?.accountId ?? '');
  }

  @Get('sagas/parked')
  @RequireRole('operator')
  async listParkedSagas(@Query() query: ListParkedSagasQueryDto) {
    return this.reconciliationOps!.listParkedSagas(query.limit);
  }

  @Post('sagas/:targetId/unpark')
  @RequireRole('operator')
  @HttpCode(HttpStatus.OK)
  async unparkSaga(
    @Param() params: UnparkSagaParamDto,
    @Body() body: UnparkSagaBodyDto,
    @CurrentCaller() caller?: AuthenticatedCaller,
  ) {
    return this.reconciliationOps!.unparkSaga(
      params.targetId,
      body.targetType,
      caller?.accountId ?? '',
    );
  }

  @Get('dead-letters')
  @RequireRole('operator')
  async listDeadLetters(@Query() query: ListDeadLettersQueryDto) {
    return this.deadLetterOps!.listDeadLetters(query);
  }

  @Post('dead-letters/:service/:id/replay')
  @RequireRole('operator')
  @HttpCode(HttpStatus.OK)
  async replayDeadLetter(
    @Param() params: ReplayDeadLetterParamDto,
    @CurrentCaller() caller?: AuthenticatedCaller,
  ) {
    return this.deadLetterOps!.replayOne(
      params.service,
      params.id,
      caller?.accountId ?? '',
    );
  }

  @Post('dead-letters/:service/queues/:queueName/replay')
  @RequireRole('operator')
  @HttpCode(HttpStatus.OK)
  async replayDeadLetterQueue(
    @Param() params: ReplayDeadLetterQueueParamDto,
    @CurrentCaller() caller?: AuthenticatedCaller,
  ) {
    return this.deadLetterOps!.replayQueue(
      params.service,
      params.queueName,
      caller?.accountId ?? '',
    );
  }
}
