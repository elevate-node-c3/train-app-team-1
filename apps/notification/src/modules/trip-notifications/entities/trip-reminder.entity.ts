import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

@Entity('trip_reminder')
export class TripReminderEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ name: 'booking_reference', type: 'uuid' })
  bookingReference!: string;

  @Column({ name: 'ticket_id', type: 'uuid', unique: true })
  ticketId!: string;

  @Column({ name: 'trip_id', type: 'uuid' })
  tripId!: string;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId!: string;

  @Column({ name: 'boarding_station_id', type: 'uuid' })
  boardingStationId!: string;

  @Column({ name: 'scheduled_departure_at', type: 'timestamptz' })
  scheduledDepartureAt!: Date;

  @Column({ name: 'effective_departure_at', type: 'timestamptz' })
  effectiveDepartureAt!: Date;

  @Column({ name: 'boarding_delay_minutes', type: 'integer', default: 0 })
  boardingDelayMinutes!: number;

  @Column({ name: 'remind_at', type: 'timestamptz' })
  remindAt!: Date;

  @Column({ type: 'varchar', length: 16, default: 'scheduled' })
  status!: 'scheduled' | 'sent' | 'cancelled';

  @Column({ name: 'sent_at', type: 'timestamptz', nullable: true })
  sentAt!: Date | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}

