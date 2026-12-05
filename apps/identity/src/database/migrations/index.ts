import { CreateAccountsVerificationCodesOutbox1761314400000 } from './1761314400000-create-accounts-verification-codes-outbox.js';
import { CreateAuthSessions1761314600000 } from './1761314600000-create-auth-sessions.js';
import { CreateProfilePassengers1761314700000 } from './1761314700000-create-profile-passengers.js';
import { EnforcePassengerLimitAndTypes1761314900000 } from './1761314900000-enforce-passenger-limit-and-types.js';
import { CreateHoldPassengerTripKeys1794764000000 } from './1794764000000-create-hold-passenger-trip-keys.js';
import { EncryptNationalIds1794765000000 } from './1794765000000-encrypt-national-ids.js';
import { CreateIdentityDeadLetter1798100000001 } from './1798100000001-create-identity-dead-letter.js';
import { AddIdentityOutboxTraceparent1798200000001 } from './1798200000001-add-identity-outbox-traceparent.js';

export const migrations = [
  CreateAccountsVerificationCodesOutbox1761314400000,
  CreateAuthSessions1761314600000,
  CreateProfilePassengers1761314700000,
  EnforcePassengerLimitAndTypes1761314900000,
  CreateHoldPassengerTripKeys1794764000000,
  EncryptNationalIds1794765000000,
  CreateIdentityDeadLetter1798100000001,
  AddIdentityOutboxTraceparent1798200000001,
];

export const IDENTITY_MIGRATIONS = migrations;

export {
  CreateAccountsVerificationCodesOutbox1761314400000,
  CreateAuthSessions1761314600000,
  CreateProfilePassengers1761314700000,
  EnforcePassengerLimitAndTypes1761314900000,
  CreateHoldPassengerTripKeys1794764000000,
  EncryptNationalIds1794765000000,
  CreateIdentityDeadLetter1798100000001,
};
