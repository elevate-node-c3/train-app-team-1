import { describe, expect, it } from 'vitest';
import {
  copySafeNotificationParameters,
  messageCodeForEvent,
  NOTIFICATION_MESSAGE_CODES,
  renderNotificationMessage,
} from './message-catalog.js';

describe('notification message catalog', () => {
  it('has a message template in both supported languages for every notification kind', () => {
    const parameters = { accountId: 'account-id', bookingReference: 'AB123' };
    for (const code of NOTIFICATION_MESSAGE_CODES) {
      expect(renderNotificationMessage(code, parameters, 'en').title).not.toBe('');
      expect(renderNotificationMessage(code, parameters, 'ar').title).not.toBe('');
      expect(renderNotificationMessage(code, parameters, 'en').body).not.toBe('');
      expect(renderNotificationMessage(code, parameters, 'ar').body).not.toBe('');
    }
  });

  it('renders the stored bilingual station and class values in the requested language', () => {
    const parameters = {
      accountId: 'account-id',
      bookingReference: 'AB123',
      originStation: { nameEn: 'Cairo', nameAr: 'القاهرة' },
      destinationStation: { nameEn: 'Alexandria', nameAr: 'الإسكندرية' },
      className: { nameEn: 'First class', nameAr: 'الدرجة الأولى' },
    };

    expect(
      renderNotificationMessage('trip_reminder', parameters, 'en').body,
    ).toContain('From Cairo to Alexandria');
    expect(
      renderNotificationMessage('trip_reminder', parameters, 'ar').body,
    ).toContain('من القاهرة إلى الإسكندرية');
  });

  it('excludes verification and reset-code events from inbox message mapping', () => {
    expect(messageCodeForEvent('identity.verification-code.issued')).toBeNull();
    expect(messageCodeForEvent('identity.password.reset')).toBeNull();
  });

  it('copies only allowlisted, lock-screen-safe parameters', () => {
    const result = copySafeNotificationParameters({
      accountId: 'account-id',
      bookingReference: 'AB123',
      code: '123456',
      nationalId: '12345678901234',
      phoneNumber: '+201234567890',
      qrPayload: 'secret',
      shareLink: 'https://example.test/share',
    });

    expect(result).toEqual({
      accountId: 'account-id',
      bookingReference: 'AB123',
    });
  });
});
