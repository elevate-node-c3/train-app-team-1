import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('saga_sweep_audit')
export class SagaSweepAuditEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ name: 'sweep_run_id', type: 'uuid' })
  sweepRunId!: string;

  @Column({ name: 'target_type', type: 'text' })
  targetType!: 'booking_draft' | 'trip_cancellation_run';

  @Column({ name: 'target_id', type: 'uuid' })
  targetId!: string;

  @Column({ name: 'flow_state_before', type: 'text' })
  flowStateBefore!: string;

  @Column({ name: 'saga_step_before', type: 'text', nullable: true })
  sagaStepBefore!: string | null;

  @Column({ name: 'flow_state_after', type: 'text' })
  flowStateAfter!: string;

  @Column({ name: 'saga_step_after', type: 'text', nullable: true })
  sagaStepAfter!: string | null;

  @Column({ type: 'text' })
  action!: 'resumed' | 'compensated' | 'parked' | 'unparked';

  @Column({ type: 'text' })
  reason!: string;

  @Column({ type: 'integer', default: 0 })
  attempts!: number;

  @Column({ name: 'actor_type', type: 'text' })
  actorType!: 'job' | 'operator';

  @Column({ name: 'actor_account_id', type: 'text', nullable: true })
  actorAccountId!: string | null;

  @Column({ name: 'correlation_id', type: 'text' })
  correlationId!: string;

  @Column({ name: 'occurred_at', type: 'timestamptz', default: () => 'now()' })
  occurredAt!: Date;
}
