import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { TravellerNotificationPayloadV1 } from '@app/contracts';

@Entity('notification')
@Index('uq_notification_event_account', ['eventId', 'accountId'], {
  unique: true,
})
@Index('idx_notification_account_occurred', ['accountId', 'occurredAt', 'id'])
export class NotificationEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ name: 'event_id', type: 'uuid' })
  eventId!: string;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId!: string;

  @Column({ name: 'message_code', type: 'text' })
  messageCode!: string;

  @Column({ type: 'jsonb' })
  parameters!: TravellerNotificationPayloadV1;

  @Column({ name: 'occurred_at', type: 'timestamptz' })
  occurredAt!: Date;

  @Column({ name: 'read_at', type: 'timestamptz', nullable: true })
  readAt!: Date | null;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
