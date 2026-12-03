import { ErrorCode } from './error-codes.enum.js';

export const HTTP_STATUS_BY_ERROR_CODE: Partial<Record<ErrorCode, number>> = {
  // Transport-level codes. Without these a refusal naming one fell back to
  // 500, so an unavailable dependency read as our own bug.
  [ErrorCode.ROUTE_NOT_FOUND]: 404,
  [ErrorCode.SERVICE_UNAVAILABLE]: 503,
  [ErrorCode.SERVICE_DEGRADED]: 503,
  [ErrorCode.GATEWAY_TIMEOUT]: 504,
  [ErrorCode.NOT_IMPLEMENTED]: 501,
  [ErrorCode.INTERNAL_SERVER_ERROR]: 500,

  [ErrorCode.VALIDATION_ERROR]: 400,
  [ErrorCode.BAD_REQUEST]: 400,
  [ErrorCode.INVALID_PAYLOAD]: 400,
  [ErrorCode.UNAUTHORIZED]: 401,
  [ErrorCode.FORBIDDEN]: 403,
  [ErrorCode.RESOURCE_NOT_FOUND]: 404,
  [ErrorCode.CONFLICT]: 409,
  [ErrorCode.EMAIL_ALREADY_REGISTERED]: 409,
  [ErrorCode.EMAIL_NOT_VERIFIED]: 409,
  [ErrorCode.VERIFICATION_REQUIRED]: 409,
  [ErrorCode.INVALID_VERIFICATION_CODE]: 400,
  [ErrorCode.VERIFICATION_CODE_EXPIRED]: 400,
  [ErrorCode.VERIFICATION_CODE_ATTEMPTS_EXHAUSTED]: 429,
  [ErrorCode.RESEND_TOO_SOON]: 429,
  [ErrorCode.INVALID_CREDENTIALS]: 401,
  [ErrorCode.ACCOUNT_LOCKED]: 429,
  [ErrorCode.ACCOUNT_DISABLED]: 403,
  [ErrorCode.TOKEN_EXPIRED]: 401,
  [ErrorCode.TOKEN_INVALID]: 401,
  [ErrorCode.TOKEN_REVOKED]: 401,
  [ErrorCode.INVALID_REFRESH_TOKEN]: 401,
  [ErrorCode.REFRESH_TOKEN_REUSE_DETECTED]: 401,
  [ErrorCode.SESSION_REVOKED]: 401,
  [ErrorCode.PASSWORD_REUSE]: 400,
  [ErrorCode.PASSWORD_RESET_INVALID]: 400,
  [ErrorCode.RATE_LIMITED]: 429,
  // Dependency and service outages both return 503.
  [ErrorCode.DEPENDENCY_UNAVAILABLE]: 503,
  [ErrorCode.PROFILE_INCOMPLETE]: 403,

  // Profile completion
  [ErrorCode.PROFILE_ALREADY_COMPLETE]: 409,
  [ErrorCode.INVALID_FULL_NAME]: 400,
  [ErrorCode.INVALID_NATIONAL_ID_LENGTH]: 400,
  [ErrorCode.INVALID_NATIONAL_ID_CENTURY]: 400,
  [ErrorCode.INVALID_NATIONAL_ID_BIRTH_DATE]: 400,
  [ErrorCode.INVALID_NATIONAL_ID_GOVERNORATE]: 400,
  [ErrorCode.NATIONAL_ID_ALREADY_REGISTERED]: 409,
  [ErrorCode.INVALID_PHONE_FORMAT]: 400,
  [ErrorCode.PHONE_ALREADY_REGISTERED]: 409,
  [ErrorCode.INVALID_PROFILE_TYPE]: 400,
  [ErrorCode.INVALID_NATIONALITY]: 400,

  // Saved passengers
  [ErrorCode.PASSENGER_NOT_FOUND]: 404,
  [ErrorCode.PASSENGER_LIMIT_REACHED]: 422,
  [ErrorCode.CANNOT_DELETE_SELF_PASSENGER]: 422,
  [ErrorCode.NATIONAL_ID_LOCKED]: 422,

  // Atomic hold lifecycle: a retryable ownership/state conflict is 409.
  [ErrorCode.INSUFFICIENT_SEATS]: 409,
  [ErrorCode.SEAT_ALREADY_TAKEN]: 409,
  [ErrorCode.SEAT_TAKEN]: 409,
  [ErrorCode.PASSENGER_OVERLAP]: 409,
  [ErrorCode.SALES_CLOSED]: 409,
  [ErrorCode.HOLD_TERMINAL]: 409,
  [ErrorCode.EXTENSION_NOT_ALLOWED]: 409,
  [ErrorCode.BOOKING_KEY_CONFLICT]: 409,
  [ErrorCode.HOLD_NOT_FOUND]: 404,

  // Booking draft: a bad passenger set is unprocessable, a clash is a conflict.
  [ErrorCode.PASSENGERS_REQUIRED]: 422,
  [ErrorCode.TOO_MANY_PASSENGERS]: 422,
  [ErrorCode.DUPLICATE_PASSENGER]: 422,
  [ErrorCode.TERMS_REQUIRED]: 422,
  [ErrorCode.PASSENGER_ALREADY_BOOKED]: 409,

  [ErrorCode.TICKET_NOT_ACTIVE]: 409,
  [ErrorCode.TICKET_ALREADY_CANCELLED]: 409,
  [ErrorCode.CANCELLATION_WINDOW_CLOSED]: 409,
  [ErrorCode.CANCELLATION_OUTCOME_CHANGED]: 409,

  [ErrorCode.REFUND_LIMIT_EXCEEDED]: 409,
  [ErrorCode.REFUND_NOT_FOUND]: 404,
  [ErrorCode.REFUND_NOT_RETRYABLE]: 409,

  [ErrorCode.TRIP_CANCELLED]: 409,
  [ErrorCode.TRIP_ALREADY_CANCELLED]: 409,
  [ErrorCode.TRIP_ALREADY_DEPARTED]: 409,
  [ErrorCode.TRIP_ALREADY_ARRIVED]: 409,
};
