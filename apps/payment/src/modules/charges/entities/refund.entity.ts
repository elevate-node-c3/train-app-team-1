import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { RefundSource } from '@app/contracts';
import { PaymentChargeEntity } from './payment-charge.entity.js';

@Entity('refund')
/** One stable logical refund request; attempts live in refund_attempt. */
export class RefundEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ name: 'charge_id', type: 'uuid' })
  chargeId!: string;

  @ManyToOne(() => PaymentChargeEntity, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'charge_id' })
  charge!: PaymentChargeEntity;

  @Column({ name: 'booking_reference', type: 'uuid' })
  bookingReference!: string;

  @Column({ type: 'varchar', length: 8 })
  scope!: 'ticket' | 'booking';

  @Column({ name: 'ticket_id', type: 'uuid', nullable: true })
  ticketId!: string | null;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId!: string;

  @Column({ name: 'amount_piastres', type: 'integer' })
  amountPiastres!: number;

  @Column({ type: 'varchar', length: 16 })
  status!: 'pending' | 'refunded' | 'failed';

  @Column({ name: 'request_key', type: 'text', unique: true })
  requestKey!: string;

  @Column({ type: 'varchar', length: 32, default: 'ticket_cancellation' })
  source!: RefundSource;

  @Column({ name: 'current_attempt_id', type: 'uuid', nullable: true })
  currentAttemptId!: string | null;

  @Column({ name: 'failure_code', type: 'text', nullable: true })
  failureCode!: string | null;

  @Column({ name: 'failure_message', type: 'text', nullable: true })
  failureMessage!: string | null;

  @Column({ type: 'boolean', default: false })
  retryable!: boolean;

  @Column({ name: 'refunded_at_cairo_date', type: 'date', nullable: true })
  refundedAtCairoDate!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}