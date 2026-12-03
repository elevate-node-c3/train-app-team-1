import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity('notification_delivery')
@Index('uq_notification_delivery_email', ['eventId', 'accountId'], {
  unique: true,
  where: '"channel" = \'email\'',
})
@Index(
  'uq_notification_delivery_push',
  ['eventId', 'accountId', 'deviceId'],
  { unique: true, where: '"channel" = \'push\'' },
)
export class NotificationDeliveryEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ name: 'event_id', type: 'uuid' })
  eventId!: string;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId!: string;

  @Column({ type: 'text' })
  channel!: 'email' | 'push';

  @Column({ name: 'device_id', type: 'text', nullable: true })
  deviceId!: string | null;

  @Column({ type: 'text' })
  status!: 'pending' | 'sent' | 'failed';

  @Column({ name: 'attempt_count', type: 'integer', default: 0 })
  attemptCount!: number;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError!: string | null;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
