import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

@Entity('trip_reminder')
export class TripReminderEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ name: 'booking_reference', type: 'uuid' })
  bookingReference!: string;

  // Kept as a legacy representative; the schedule is unique per leg and lead.
  @Column({ name: 'ticket_id', type: 'uuid' })
  ticketId!: string;

  @Column({ name: 'trip_id', type: 'uuid' })
  tripId!: string;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId!: string;

  @Column({ name: 'boarding_station_id', type: 'uuid' })
  boardingStationId!: string;

  @Column({ name: 'destination_station_id', type: 'uuid' })
  destinationStationId!: string;

  @Column({ name: 'train_number', type: 'integer', nullable: true })
  trainNumber!: number | null;

  @Column({ name: 'scheduled_departure_at', type: 'timestamptz' })
  scheduledDepartureAt!: Date;

  @Column({ name: 'effective_departure_at', type: 'timestamptz' })
  effectiveDepartureAt!: Date;

  @Column({ name: 'boarding_delay_minutes', type: 'integer', default: 0 })
  boardingDelayMinutes!: number;

  @Column({ name: 'remind_at', type: 'timestamptz' })
  remindAt!: Date;

  @Column({ name: 'lease_until', type: 'timestamptz', nullable: true })
  leaseUntil!: Date | null;

  @Column({ name: 'lead_hours', type: 'integer', default: 24 })
  leadHours!: 24 | 2;

  /** Leased attempts so far; past the cap the reminder is retired as failed. */
  @Column({ name: 'attempts', type: 'integer', default: 0 })
  attempts!: number;

  /** Denormalised from booking.confirmed: a reminder calls no other service. */
  @Column({ name: 'booking_code', type: 'text', nullable: true })
  bookingCode!: string | null;

  @Column({ name: 'origin_name_en', type: 'text', nullable: true })
  originNameEn!: string | null;

  @Column({ name: 'origin_name_ar', type: 'text', nullable: true })
  originNameAr!: string | null;

  @Column({ name: 'destination_name_en', type: 'text', nullable: true })
  destinationNameEn!: string | null;

  @Column({ name: 'destination_name_ar', type: 'text', nullable: true })
  destinationNameAr!: string | null;

  @Column({ name: 'departure_local_date', type: 'text', nullable: true })
  departureLocalDate!: string | null;

  @Column({ name: 'departure_local_time', type: 'text', nullable: true })
  departureLocalTime!: string | null;

  @Column({ type: 'varchar', length: 16, default: 'scheduled' })
  status!: 'scheduled' | 'sent' | 'cancelled' | 'failed' | 'dropped';

  @Column({ name: 'drop_reason', type: 'text', nullable: true })
  dropReason!: string | null;

  @Column({ name: 'sent_at', type: 'timestamptz', nullable: true })
  sentAt!: Date | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
