import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

@Entity('notification_device')
@Unique('uq_notification_device_token', ['pushToken'])
export class NotificationDeviceEntity {
  @PrimaryColumn('text', { name: 'device_id' })
  deviceId!: string;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId!: string;

  @Column({ name: 'session_id', type: 'uuid' })
  sessionId!: string;

  @Column({ name: 'push_token', type: 'text' })
  pushToken!: string;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
