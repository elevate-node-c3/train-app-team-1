import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * Append-only completion count for async disruption fan-outs (BR-52), so
 * `operations_audit`'s immutability trigger is never bypassed.
 */
@Entity('operations_audit_outcome')
export class OperationsAuditOutcomeEntity {
  @PrimaryColumn({ name: 'audit_id', type: 'uuid' })
  auditId!: string;

  @Column({ name: 'tickets_affected', type: 'integer' })
  ticketsAffected!: number;

  @Column({
    name: 'completed_at',
    type: 'timestamptz',
    default: () => 'now()',
  })
  completedAt!: Date;
}

