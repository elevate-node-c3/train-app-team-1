import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CancelTripDto {
  @IsOptional()
  @IsUUID('4')
  tripId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  trainNumber?: number;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'serviceDate must be YYYY-MM-DD',
  })
  serviceDate?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

export class DelayTripDto {
  @IsOptional()
  @IsUUID('4')
  tripId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  trainNumber?: number;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'serviceDate must be YYYY-MM-DD',
  })
  serviceDate?: string;

  @IsUUID('4')
  fromStationId!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1440)
  delayMinutes!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class TripIdParamDto {
  @IsUUID('4')
  tripId!: string;
}

export class CancellationIdParamDto {
  @IsUUID('4')
  cancellationId!: string;
}

