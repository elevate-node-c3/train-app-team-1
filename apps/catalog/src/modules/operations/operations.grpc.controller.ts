import { Controller, Logger, UseInterceptors, UsePipes } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import { Metadata } from '@grpc/grpc-js';
import {
  CALLER_ACCOUNT_ID_KEY,
  createGrpcValidationPipe,
  GrpcCorrelationInterceptor,
} from '@app/common';
import { ClsService } from 'nestjs-cls';
import {
  CATALOG_SERVICE_NAME,
  civilDateTimeOf,
  ErrorCode,
  type CancelTripRequest,
  type CancelTripResponse,
  type CivilDateTime,
  type DelayTripRequest,
  type DelayTripResponse,
  type GetTripCancellationRequest,
  type GetTripOperationalStateRequest,
  type PublishTimetableRequest,
  type TripCancellationProgressResponse,
  type TripOperationalStateResponse,
  type ValidationIssueRef,
} from '@app/contracts';

import { ListAuditEntriesRequestDto } from './dto/audit-request.dto.js';
import { toRpcException } from '../trips/to-rpc-exception.js';
import { CatalogSearchError } from '../trips/catalog-search-error.js';
import type {
  ChangeFareRequest,
  ChangeFareResult,
} from './services/fare-change.service.js';
import { FareChangeService } from './services/fare-change.service.js';
import type { OperationsAuditEntity } from './entities/operations-audit.entity.js';
import type { OperationsAuditFilter } from './types/operations-audit.types.js';
import { OperationsAuditService } from './services/operations-audit.service.js';
import { TimetablePublishService } from './services/timetable-publish.service.js';
import { TripDisruptionService } from './services/trip-disruption.service.js';

/** The header the operator's `Idempotency-Key` travels as, lower-cased by grpc-js. */
const IDEMPOTENCY_KEY_METADATA_KEY = 'idempotency-key';

/** Used only when a caller sends no `limit` at all, or a non-positive one. */
const DEFAULT_AUDIT_LIST_LIMIT = 50;

export interface PublishTimetableRpcStop {
  stationId: string;
  position: number;
  dayOffset: number;
  /** Absent on the wire at the first stop -- proto has no `null`. */
  arrivalTime?: string;
  /** Absent on the wire at the last stop. */
  departureTime?: string;
}

export interface PublishTimetableRpcCoach {
  position: number;
  coachNumber: number;
  travelClassId: string;
  coachLayoutId: string;
}

export interface PublishTimetableRpcFare {
  travelClassId: string;
  originStationId: string;
  destinationStationId: string;
  amountPiastres: number;
}

export interface PublishTimetableRpcRequest {
  trainNumber: string;
  runningDays: number[];
  effectiveFrom: string;
  stops: PublishTimetableRpcStop[];
  coaches: PublishTimetableRpcCoach[];
  fares: PublishTimetableRpcFare[];
}

export interface PublishTimetableRpcResponse {
  timetableId: string;
  version: number;
  created?: number;
  changed?: number;
  withdrawn?: number;
}

export interface ChangeFareRpcResponse {
  fareId: string;
  previousAmountPiastres?: number;
  newAmountPiastres: number;
  effectiveFrom: string;
}

export interface ListAuditEntriesRpcRequest {
  trainId?: string;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
}

export interface AuditEntryRpc {
  id: string;
  action: string;
  actorAccountId: string;
  trainId: string;
  beforeJson: string;
  afterJson: string;
  ticketsAffected?: number;
  correlationId: string;
  occurredAt: CivilDateTime;
}

export interface ListAuditEntriesRpcResponse {
  entries: AuditEntryRpc[];
  nextCursor?: string;
}

function firstMetadataValue(
  metadata: Metadata | undefined,
  key: string,
): string | undefined {
  if (!metadata || typeof metadata.get !== 'function') return undefined;
  const values = metadata.get(key);
  return values.length > 0 && typeof values[0] === 'string'
    ? values[0]
    : undefined;
}

/** proto's `optional string` arrives absent as `undefined`, never `null`. */
function toPublishRequest(
  request: PublishTimetableRpcRequest,
): PublishTimetableRequest {
  return {
    trainNumber: request.trainNumber,
    runningDays: request.runningDays,
    effectiveFrom: request.effectiveFrom,
    stops: request.stops.map((stop) => ({
      stationId: stop.stationId,
      position: stop.position,
      dayOffset: stop.dayOffset,
      arrivalTime: stop.arrivalTime ?? null,
      departureTime: stop.departureTime ?? null,
    })),
    coaches: request.coaches,
    fares: request.fares,
  };
}

function toAuditEntryRpc(entry: OperationsAuditEntity): AuditEntryRpc {
  return {
    id: entry.id,
    action: entry.action,
    actorAccountId: entry.actorAccountId,
    trainId: entry.trainId,
    beforeJson: JSON.stringify(entry.before),
    afterJson: JSON.stringify(entry.after),
    ticketsAffected: entry.ticketsAffected,
    correlationId: entry.correlationId,
    occurredAt: civilDateTimeOf(entry.occurredAt),
  };
}

/**
 * Writes require an actor and Idempotency-Key so every change is attributable
 * and safe to retry. Unlike search, unidentified writes are refused.
 */
@Controller()
@UseInterceptors(GrpcCorrelationInterceptor)
@UsePipes(createGrpcValidationPipe())
export class OperationsGrpcController {
  private readonly logger = new Logger(OperationsGrpcController.name);

  constructor(
    private readonly publish: TimetablePublishService,
    private readonly fareChange: FareChangeService,
    private readonly audit: OperationsAuditService,
    private readonly cls: ClsService,
    private readonly disruption: TripDisruptionService,
  ) {}

  @GrpcMethod(CATALOG_SERVICE_NAME, 'PublishTimetable')
  async publishTimetable(
    request: PublishTimetableRpcRequest,
    metadata?: Metadata,
  ): Promise<PublishTimetableRpcResponse> {
    try {
      const { actorAccountId, idempotencyKey } = this.requireActor(metadata);

      return await this.publish.publish(
        toPublishRequest(request),
        idempotencyKey,
        actorAccountId,
      );
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(CATALOG_SERVICE_NAME, 'ChangeFare')
  async changeFare(
    request: ChangeFareRequest,
    metadata?: Metadata,
  ): Promise<ChangeFareRpcResponse> {
    try {
      const { actorAccountId, idempotencyKey } = this.requireActor(metadata);

      const result: ChangeFareResult = await this.fareChange.changeFare(
        request,
        idempotencyKey,
        actorAccountId,
      );
      return {
        ...result,
        previousAmountPiastres: result.previousAmountPiastres ?? undefined,
      };
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  /** Audit reads do not require actor attribution; only writes do. */
  @GrpcMethod(CATALOG_SERVICE_NAME, 'ListAuditEntries')
  async listAuditEntries(
    request: ListAuditEntriesRequestDto,
  ): Promise<ListAuditEntriesRpcResponse> {
    const filter: OperationsAuditFilter = {
      trainId: request.trainId || undefined,
      from: request.from ? new Date(request.from) : undefined,
      to: request.to ? new Date(request.to) : undefined,
      limit:
        request.limit && request.limit > 0
          ? request.limit
          : DEFAULT_AUDIT_LIST_LIMIT,
      cursor: request.cursor || undefined,
    };

    try {
      const page = await this.audit.list(filter);
      return {
        entries: page.entries.map(toAuditEntryRpc),
        nextCursor: page.nextCursor ?? undefined,
      };
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(CATALOG_SERVICE_NAME, 'CancelTrip')
  async cancelTrip(
    request: CancelTripRequest,
    metadata?: Metadata,
  ): Promise<CancelTripResponse> {
    try {
      const { actorAccountId, idempotencyKey } = this.requireActor(metadata);
      return await this.disruption.cancelTrip(
        request,
        idempotencyKey,
        actorAccountId,
      );
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(CATALOG_SERVICE_NAME, 'GetTripCancellation')
  async getTripCancellation(
    request: GetTripCancellationRequest,
  ): Promise<TripCancellationProgressResponse> {
    try {
      return await this.disruption.getTripCancellation(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(CATALOG_SERVICE_NAME, 'DelayTrip')
  async delayTrip(
    request: DelayTripRequest,
    metadata?: Metadata,
  ): Promise<DelayTripResponse> {
    try {
      const { actorAccountId, idempotencyKey } = this.requireActor(metadata);
      return await this.disruption.delayTrip(
        request,
        idempotencyKey,
        actorAccountId,
      );
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(CATALOG_SERVICE_NAME, 'GetTripOperationalState')
  async getTripOperationalState(
    request: GetTripOperationalStateRequest,
  ): Promise<TripOperationalStateResponse> {
    try {
      return await this.disruption.getTripOperationalState(request.tripId);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  /**
   * Catalog does not verify JWTs; the gateway must forward the actor.
   * Refuse missing actors or Idempotency-Key values: attribution and safe retries
   * are mandatory for writes.
   */
  private requireActor(metadata: Metadata | undefined): {
    actorAccountId: string;
    idempotencyKey: string;
  } {
    const actorAccountId = this.cls.get<string>(CALLER_ACCOUNT_ID_KEY);
    const idempotencyKey = firstMetadataValue(
      metadata,
      IDEMPOTENCY_KEY_METADATA_KEY,
    );

    const details: ValidationIssueRef[] = [];
    if (!actorAccountId) {
      this.logger.error(
        'Gateway did not forward a caller account ID for an operator change',
      );
      details.push({
        field: 'callerAccountId',
        rejectedValue: undefined,
        issueKey: 'ISSUE_CALLER_ACCOUNT_MISSING',
        actionKey: 'ACTION_SIGN_IN_AND_RETRY',
      });
    }
    if (!idempotencyKey) {
      details.push({
        field: 'Idempotency-Key',
        rejectedValue: undefined,
        issueKey: 'ISSUE_IDEMPOTENCY_KEY_REQUIRED',
        actionKey: 'ACTION_SEND_IDEMPOTENCY_KEY',
      });
    }

    if (details.length > 0) {
      // Let the caller map the refusal through toRpcException once.
      throw new CatalogSearchError(ErrorCode.VALIDATION_ERROR, details);
    }

    return { actorAccountId: actorAccountId!, idempotencyKey: idempotencyKey! };
  }
}
