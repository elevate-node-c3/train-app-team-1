import { describe, expect, it, vi } from 'vitest';
import type { Repository } from 'typeorm';
import type { BookingConfirmedTicketV1 } from '@app/contracts';

import { TripReminderEntity } from './entities/trip-reminder.entity.js';
import { NotificationInboxRepository } from './notification-inbox.repository.js';

const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOOKING_REFERENCE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DEPARTURE = '2027-01-10T08:20:00.000Z';

function ticket(
  id: string,
  overrides: Partial<BookingConfirmedTicketV1> = {},
): BookingConfirmedTicketV1 {
  const endpoint = (
    stationId: string,
    en: string,
    ar: string,
    iso: string,
  ) => ({
    stationId,
    name: { en, ar },
    at: {
      localDate: '2027-01-10',
      localTime: '10:20',
      utcOffset: '+02:00',
      iso,
      timeZone: 'Africa/Cairo',
    },
  });

  return {
    ticketNumber: `T-${id}`,
    passengerRef: `passenger-${id}`,
    tripId: 'trip-outbound',
    coachNumber: 5,
    seatNumber: id === '1' ? '44' : '45',
    ticketId: `00000000-0000-4000-8000-00000000000${id}`,
    passengerName: id === '1' ? 'Mina' : 'Nour',
    trainNumber: 916,
    travelClass: { en: 'First class', ar: 'الدرجة الأولى' },
    boarding: endpoint('station-banha', 'Banha', 'بنها', DEPARTURE),
    alighting: endpoint(
      'station-alexandria',
      'Alexandria',
      'الإسكندرية',
      '2027-01-10T11:00:00.000Z',
    ),
    durationMinutes: 160,
    farePiastres: 10000,
    qr: `signed-${id}`,
    ...overrides,
  };
}

function harness() {
  const calls: Array<{ sql: string; parameters: unknown[] }> = [];
  const reminders = {
    query: vi.fn(async (sql: string, parameters: unknown[] = []) => {
      calls.push({ sql, parameters });
      return sql.includes('INSERT INTO trip_reminder (')
        ? [{ id: 'reminder-leg-1' }]
        : [];
    }),
    manager: {
      query: vi.fn(async (sql: string, parameters: unknown[] = []) => {
        calls.push({ sql, parameters });
        return [];
      }),
    },
  };
  const repository = new NotificationInboxRepository(
    {} as Repository<never>,
    {} as Repository<never>,
    reminders as unknown as Repository<TripReminderEntity>,
    {} as Repository<never>,
    {} as Repository<never>,
  );
  return { repository, reminders, calls };
}

function reminderScheduleCalls(
  calls: Array<{ sql: string; parameters: unknown[] }>,
) {
  return calls.filter((call) =>
    call.sql.includes('INSERT INTO trip_reminder ('),
  );
}

describe('NotificationInboxRepository reminders', () => {
  it('creates one schedule per leg and lead with all ticket holders attached', async () => {
    const { repository, calls } = harness();

    await repository.seedRemindersForBooking(
      BOOKING_REFERENCE,
      ACCOUNT_ID,
      [ticket('1'), ticket('2')],
      'K7MQ2X',
      new Date('2027-01-07T08:20:00.000Z'),
    );

    expect(reminderScheduleCalls(calls)).toHaveLength(2);
    expect(
      calls.filter((call) =>
        call.sql.includes('INSERT INTO trip_reminder_ticket'),
      ),
    ).toHaveLength(4);
    expect(reminderScheduleCalls(calls)[0].sql).toContain(
      'destination_station_id, lead_hours',
    );
    expect(reminderScheduleCalls(calls)[0].sql).toContain(
      'trip_reminder_leg_cancellation',
    );
    expect(
      calls.find((call) =>
        call.sql.includes('INSERT INTO trip_reminder_ticket'),
      )?.sql,
    ).toContain('trip_reminder_ticket_cancellation');
  });

  it('does not create a reminder whose lead time passed before ticket issuance', async () => {
    const { repository, calls } = harness();

    await repository.seedRemindersForBooking(
      BOOKING_REFERENCE,
      ACCOUNT_ID,
      [ticket('1'), ticket('2')],
      'K7MQ2X',
      new Date('2027-01-09T22:20:00.000Z'),
    );

    expect(reminderScheduleCalls(calls)).toHaveLength(1);
    expect(reminderScheduleCalls(calls)[0].parameters[10]).toBe(2);
    expect(
      calls.filter((call) =>
        call.sql.includes('INSERT INTO trip_reminder_ticket'),
      ),
    ).toHaveLength(2);
  });

  it('creates no reminder when tickets are issued one hour before boarding', async () => {
    const { repository, calls } = harness();

    await repository.seedRemindersForBooking(
      BOOKING_REFERENCE,
      ACCOUNT_ID,
      [ticket('1'), ticket('2')],
      'K7MQ2X',
      new Date('2027-01-10T07:20:00.000Z'),
    );

    expect(calls).toHaveLength(0);
  });

  it('uses a database lease and skips a 24-hour reminder when both leads are overdue', async () => {
    const { repository, reminders } = harness();

    await repository.claimDueReminders(
      new Date('2027-01-10T07:00:00.000Z'),
      50,
    );

    const sql = reminders.query.mock.calls[0][0];
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(sql).toContain('lease_until');
    expect(sql).toContain('superseded_by_2h');
    expect(sql).toContain('effective_departure_at > $1');
  });

  it('records ticket cancellation before updating existing schedules', async () => {
    const { repository, calls } = harness();

    await repository.cancelRemindersForTicket(
      BOOKING_REFERENCE,
      'trip-outbound',
      '00000000-0000-4000-8000-000000000001',
    );

    expect(calls[0].sql).toContain(
      'INSERT INTO trip_reminder_ticket_cancellation',
    );
    expect(calls[1].sql).toContain('UPDATE trip_reminder_ticket passenger');
  });
});
