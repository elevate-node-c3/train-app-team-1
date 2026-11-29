import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
} from 'typeorm';

@Entity('refund_retry_audit')
/** Operator retry audit; request_key enforces request-level idempotency. */
export class RefundRetryAuditEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ name: 'refund_id', type: 'uuid' })
  refundId!: string;

  @Column({ name: 'from_attempt_id', type: 'uuid', nullable: true })
  fromAttemptId!: string | null;

  @Column({ name: 'to_attempt_id', type: 'uuid', nullable: true })
  toAttemptId!: string | null;

  @Column({ name: 'operator_account_id', type: 'uuid' })
  operatorAccountId!: string;

  @Column({ name: 'request_key', type: 'text', unique: true })
  requestKey!: string;

  @CreateDateColumn({ name: 'retried_at', type: 'timestamptz' })
  retriedAt!: Date;
}