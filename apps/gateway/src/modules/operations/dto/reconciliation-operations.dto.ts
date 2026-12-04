import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

import {
  ALL_DEAD_LETTER_SERVICES,
  type DeadLetterServiceName,
} from '../types/reconciliation-operations.types.js';

export class RunReconciliationBodyDto {
  @IsOptional()
  @IsIn(['recent', 'daily'])
  window?: 'recent' | 'daily';
}

export class ReconciliationReportQueryDto {
  @IsOptional()
  @IsISO8601()
  fromIso?: string;

  @IsOptional()
  @IsISO8601()
  toIso?: string;

  @IsOptional()
  @IsString()
  category?: string;

  @IsOptional()
  @IsString()
  action?: string;

  @IsOptional()
  @IsIn(['job', 'operator'])
  actorType?: 'job' | 'operator';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

export class ListParkedSagasQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

export class UnparkSagaParamDto {
  @IsUUID()
  targetId!: string;
}

export class UnparkSagaBodyDto {
  @IsOptional()
  @IsIn(['booking_draft', 'trip_cancellation_run'])
  targetType?: 'booking_draft' | 'trip_cancellation_run';
}

export class ListDeadLettersQueryDto {
  @IsOptional()
  @IsIn(ALL_DEAD_LETTER_SERVICES)
  service?: DeadLetterServiceName;

  @IsOptional()
  @IsString()
  queueName?: string;

  @IsOptional()
  @IsIn(['dead_lettered', 'replayed', 'all'])
  status?: 'dead_lettered' | 'replayed' | 'all';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

export class ReplayDeadLetterParamDto {
  @IsIn(ALL_DEAD_LETTER_SERVICES)
  service!: DeadLetterServiceName;

  @IsUUID()
  id!: string;
}

export class ReplayDeadLetterQueueParamDto {
  @IsIn(ALL_DEAD_LETTER_SERVICES)
  service!: DeadLetterServiceName;

  @IsString()
  @IsNotEmpty()
  queueName!: string;
}
