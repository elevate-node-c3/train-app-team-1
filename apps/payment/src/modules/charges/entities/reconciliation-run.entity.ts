import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('reconciliation_run')
export class ReconciliationRunEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ name: 'window_type', type: 'text' })
  windowType!: 'recent' | 'daily';

  @Column({ name: 'window_from', type: 'timestamptz' })
  windowFrom!: Date;

  @Column({ name: 'window_to', type: 'timestamptz' })
  windowTo!: Date;

  @Column({ name: 'grace_cutoff', type: 'timestamptz' })
  graceCutoff!: Date;

  @Column({ type: 'text' })
  status!: 'running' | 'completed' | 'aborted';

  @Column({ name: 'actor_type', type: 'text' })
  actorType!: 'job' | 'operator';

  @Column({ name: 'actor_account_id', type: 'text', nullable: true })
  actorAccountId!: string | null;

  @Column({ name: 'correlation_id', type: 'text' })
  correlationId!: string;

  @Column({ name: 'stripe_intents_scanned', type: 'integer', default: 0 })
  stripeIntentsScanned!: number;

  @Column({ name: 'stripe_refunds_scanned', type: 'integer', default: 0 })
  stripeRefundsScanned!: number;

  @Column({ name: 'findings_count', type: 'integer', default: 0 })
  findingsCount!: number;

  @Column({ name: 'repairs_count', type: 'integer', default: 0 })
  repairsCount!: number;

  @Column({ name: 'failure_reason', type: 'text', nullable: true })
  failureReason!: string | null;

  @Column({ name: 'started_at', type: 'timestamptz', default: () => 'now()' })
  startedAt!: Date;

  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true })
  finishedAt!: Date | null;
}
