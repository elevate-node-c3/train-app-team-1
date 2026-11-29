import { IsInt, IsOptional, IsUUID, Min, Max } from 'class-validator';
import type { ListFailedRefundsRequest, RetryRefundRequest } from '@app/contracts';

export class ListFailedRefundsRequestDto implements ListFailedRefundsRequest {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class RetryRefundRequestDto implements RetryRefundRequest {
  @IsUUID()
  refundId!: string;
}