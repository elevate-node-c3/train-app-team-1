/**
 * The traveller a reviewer signs in as (TA-117). Later seed layers — the
 * near-sold-out trip, the tickets, the refunds, the unread notifications —
 * reference these fixed IDs, so they live here rather than in the runner.
 *
 * Every National ID is invented and belongs to nobody (BR-11): structurally
 * valid per `validateNationalId` (century, a real past birth date, a known
 * governorate), with a serial that was never issued.
 */
export const DEMO_TRAVELLER = {
  id: '00000000-0000-4000-8000-0000000000b1',
  email: 'ahmed.hussein@train.local',
  // Arabic, so the inbox and the emails demonstrate BR-56 without a new signup.
  language: 'ar',
  fullName: 'Ahmed Hussein',
  phoneNumber: '01001234567',
  nationalId: '28804120123451',
  profileType: 'Regular',
  nationality: 'Egyptian',
  passwordEnv: 'DEMO_TRAVELLER_SEED_PASSWORD',
  developmentPassword: 'Traveller!Dev123',
} as const;

/** Ahmed plus the two relatives he books for; `isSelf` is his own record. */
export const DEMO_PASSENGERS = [
  {
    id: '00000000-0000-4000-8000-0000000000b2',
    fullName: DEMO_TRAVELLER.fullName,
    nationalId: DEMO_TRAVELLER.nationalId,
    isSelf: true,
  },
  {
    id: '00000000-0000-4000-8000-0000000000b3',
    fullName: 'Mona Hussein',
    nationalId: '29009232134567',
    isSelf: false,
  },
  {
    id: '00000000-0000-4000-8000-0000000000b4',
    fullName: 'Youssef Hussein',
    nationalId: '31602290145678',
    isSelf: false,
  },
] as const;
