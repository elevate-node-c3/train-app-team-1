import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('notification_account')
export class AccountContactEntity {
  @PrimaryColumn('uuid', { name: 'account_id' })
  accountId!: string;

  @Column({ type: 'text' })
  email!: string;

  @Column({ type: 'text' })
  language!: 'ar' | 'en';

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;

  @Column({ name: 'unread_version', type: 'bigint', default: 0 })
  unreadVersion!: string;
}
