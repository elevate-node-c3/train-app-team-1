import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * Keyed by the token: the token is the device's identity, so re-registering it
 * under another account moves it rather than duplicating it.
 */
@Entity('device_push_token')
export class DevicePushTokenEntity {
  @PrimaryColumn({ name: 'token', type: 'text' })
  token!: string;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId!: string;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
