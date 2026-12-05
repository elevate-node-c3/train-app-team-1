import { CreateProcessedEventEmailDelivery1761314500000 } from './1761314500000-create-processed-event-email-delivery.js';
import { CreateTravellerProfile1761314800000 } from './1761314800000-create-traveller-profile.js';
import { AddTravellerProfileEmail1797300000001 } from './1797300000001-add-traveller-profile-email.js';
import { AddTravellerProfileLanguage1797500000001 } from './1797500000001-add-traveller-profile-language.js';
import { NotificationInboxPushReminders1798000000005 } from './1798000000005-notification-inbox-push-reminders.js';
import { Ta113PushTokensAndInboxKinds1798000000006 } from './1798000000006-ta113-push-tokens-and-inbox-kinds.js';
import { Ta113ReminderDispatch1798000000007 } from './1798000000007-ta113-reminder-dispatch.js';
import { Ta113DeliveryFailures1798000000008 } from './1798000000008-ta113-delivery-failures.js';
import { Ta113ReminderLegs1798000000009 } from './1798000000009-ta113-reminder-legs.js';
import { Ta113ReminderCancellationTombstones1798000000010 } from './1798000000010-ta113-reminder-cancellation-tombstones.js';
import { CreateNotificationDeadLetter1798000000011 } from './1798000000011-create-notification-dead-letter.js';
import { CreateNotificationCancelledTrip1798100000012 } from './1798100000012-create-notification-cancelled-trip.js';
import { AddNotificationOutboxTraceparent1798200000001 } from './1798200000001-add-notification-outbox-traceparent.js';

/**
 * Explicit ordering. TypeORM also sorts by the class-name timestamp, but an
 * explicit array is what the migration test inspects and what a reviewer reads.
 */
export const migrations = [
  CreateProcessedEventEmailDelivery1761314500000,
  CreateTravellerProfile1761314800000,
  AddTravellerProfileEmail1797300000001,
  AddTravellerProfileLanguage1797500000001,
  NotificationInboxPushReminders1798000000005,
  Ta113PushTokensAndInboxKinds1798000000006,
  Ta113ReminderDispatch1798000000007,
  Ta113DeliveryFailures1798000000008,
  Ta113ReminderLegs1798000000009,
  Ta113ReminderCancellationTombstones1798000000010,
  CreateNotificationDeadLetter1798000000011,
  CreateNotificationCancelledTrip1798100000012,
  AddNotificationOutboxTraceparent1798200000001,
];

export {
  CreateProcessedEventEmailDelivery1761314500000,
  CreateTravellerProfile1761314800000,
  AddTravellerProfileEmail1797300000001,
  AddTravellerProfileLanguage1797500000001,
  NotificationInboxPushReminders1798000000005,
  Ta113PushTokensAndInboxKinds1798000000006,
  Ta113ReminderDispatch1798000000007,
  Ta113DeliveryFailures1798000000008,
  Ta113ReminderLegs1798000000009,
  Ta113ReminderCancellationTombstones1798000000010,
  CreateNotificationDeadLetter1798000000011,
  CreateNotificationCancelledTrip1798100000012,
};
