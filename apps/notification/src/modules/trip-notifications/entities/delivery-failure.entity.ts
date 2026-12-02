import { Column, Entity, PrimaryColumn } from 'typeorm';

export type DeliveryChannel = 'email' | 'push' | 'inbox';

/**
 * One channel that gave up for one recipient. Keyed by the same `dedup_key`
 * the inbox and push use, so a repeated failure bumps `attempts`.
 */
@Entity('notification_delivery_failure')
export class DeliveryFailureEntity {
  @PrimaryColumn('uuid', { name: 'id' })
  id!: string;

  @Column({ name: 'dedup_key', type: 'text' })
  dedupKey!: string;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId!: string;

  @Column({ name: 'channel', type: 'text' })
  channel!: DeliveryChannel;

  @Column({ name: 'kind', type: 'text' })
  kind!: string;

  @Column({ name: 'attempts', type: 'integer' })
  attempts!: number;

  @Column({ name: 'error_message', type: 'text' })
  errorMessage!: string;

  @Column({ name: 'first_failed_at', type: 'timestamptz' })
  firstFailedAt!: Date;

  @Column({ name: 'last_failed_at', type: 'timestamptz' })
  lastFailedAt!: Date;
}
