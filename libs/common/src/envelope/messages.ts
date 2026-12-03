import { ErrorCode, type SupportedLanguage } from '@app/contracts';

/**
 * Date refusal with lastBookableDate, not SearchEmptyReason: the request is
 * rejected rather than answered with an empty list.
 */
export const CATALOG_SEARCH_DATE_OUT_OF_WINDOW =
  'CATALOG_SEARCH_DATE_OUT_OF_WINDOW';

/**
 * Saved passenger CRUD events (add, update, delete) are intentionally NOT published
 * to the message broker / outbox. The booking service reads passenger details
 * directly from identity during hold creation in Sprint 3, eliminating unnecessary
 * event fan-out and companion roster duplication.
 */

export const MESSAGE: Record<string, { ar: string; en: string }> = {
  [ErrorCode.SUCCESS]: {
    ar: 'تمت العملية بنجاح',
    en: 'Operation completed successfully',
  },
  [ErrorCode.ALL_SERVICES_READY]: {
    ar: 'جميع الخدمات جاهزة وتعمل بشكل سليم',
    en: 'All services are ready and operational',
  },
  [ErrorCode.SERVICE_DEGRADED]: {
    ar: 'الخدمة تعمل في وضع متدهور (خدمة التخزين المؤقت غير متوفرة)',
    en: 'Service is operating in degraded mode (cache service is unavailable)',
  },
  [ErrorCode.VALIDATION_ERROR]: {
    ar: 'بيانات الطلب غير صالحة، يرجى تصحيح الأخطاء والمحاولة مرة أخرى',
    en: 'The request payload is invalid, please correct the errors and try again',
  },
  [ErrorCode.ROUTE_NOT_FOUND]: {
    ar: 'المسار المطلوب غير موجود',
    en: 'The requested route was not found',
  },
  [ErrorCode.SERVICE_UNAVAILABLE]: {
    ar: 'الخدمة غير متوفرة حالياً، يرجى المحاولة لاحقاً',
    en: 'Service is temporarily unavailable, please try again later',
  },
  [ErrorCode.DEPENDENCY_UNAVAILABLE]: {
    ar: 'لم تتمكن إحدى الخدمات المطلوبة من الرد، يرجى إعادة المحاولة بعد قليل',
    en: 'A service this request depends on could not answer, please try again shortly',
  },
  [ErrorCode.BAD_REQUEST]: {
    ar: 'طلب غير صالح، يرجى التحقق من المدخلات',
    en: 'Bad request, please verify your input',
  },
  [ErrorCode.INVALID_PAYLOAD]: {
    ar: 'بيانات الطلب غير صالحة',
    en: 'The request payload is invalid',
  },
  [ErrorCode.UNAUTHORIZED]: {
    ar: 'غير مصرح لك بالوصول، يرجى تسجيل الدخول',
    en: 'Unauthorized access, please authenticate',
  },
  [ErrorCode.FORBIDDEN]: {
    ar: 'ليس لديك صلاحية لتنفيذ هذا الإجراء',
    en: 'You do not have permission to perform this action',
  },
  [ErrorCode.INTERNAL_SERVER_ERROR]: {
    ar: 'حدث خطأ غير متوقع في الخادم، يرجى المحاولة لاحقاً',
    en: 'An unexpected internal server error occurred, please try again later',
  },
  [ErrorCode.RESOURCE_NOT_FOUND]: {
    ar: 'العنصر المطلوب غير موجود',
    en: 'The requested resource was not found',
  },
  [ErrorCode.CONFLICT]: {
    ar: 'تعارض في حالة المورد، يرجى إعادة المحاولة',
    en: 'The resource is in a conflicting state, please retry',
  },
  [ErrorCode.GATEWAY_TIMEOUT]: {
    ar: 'استغرق الطلب وقتاً أطول من المسموح، يرجى إعادة المحاولة',
    en: 'The request took longer than allowed, please try again',
  },
  [ErrorCode.NOT_IMPLEMENTED]: {
    ar: 'هذه العملية غير مدعومة حالياً',
    en: 'This operation is not supported yet',
  },
  [ErrorCode.RATE_LIMITED]: {
    ar: 'تم تجاوز الحد المسموح من المحاولات، يرجى المحاولة لاحقاً',
    en: 'Too many attempts, please try again later',
  },
  [ErrorCode.EMAIL_ALREADY_REGISTERED]: {
    ar: 'هذا البريد الإلكتروني مسجل بالفعل، يرجى تسجيل الدخول أو استعادة كلمة المرور',
    en: 'This email is already registered, please sign in or recover your password',
  },
  [ErrorCode.EMAIL_NOT_VERIFIED]: {
    ar: 'يجب تأكيد البريد الإلكتروني قبل تسجيل الدخول',
    en: 'Please verify your email before signing in',
  },
  [ErrorCode.VERIFICATION_REQUIRED]: {
    ar: 'مطلوب تأكيد البريد الإلكتروني، تم إرسال رمز تحقق جديد إن كان مسموحاً',
    en: 'Email verification is required; a new code was sent if allowed',
  },
  [ErrorCode.INVALID_VERIFICATION_CODE]: {
    ar: 'رمز التحقق غير صحيح',
    en: 'The verification code is incorrect',
  },
  [ErrorCode.VERIFICATION_CODE_EXPIRED]: {
    ar: 'انتهت صلاحية رمز التحقق، يرجى طلب رمز جديد',
    en: 'The verification code has expired, please request a new one',
  },
  [ErrorCode.VERIFICATION_CODE_ATTEMPTS_EXHAUSTED]: {
    ar: 'تم استهلاك جميع محاولات رمز التحقق، يرجى طلب رمز جديد',
    en: 'All attempts for this verification code are exhausted, please request a new one',
  },
  [ErrorCode.RESEND_TOO_SOON]: {
    ar: 'يرجى الانتظار قبل طلب رمز تحقق جديد',
    en: 'Please wait before requesting another verification code',
  },
  [ErrorCode.INVALID_CREDENTIALS]: {
    ar: 'البريد الإلكتروني أو كلمة المرور غير صحيحة',
    en: 'The email or password is incorrect',
  },
  [ErrorCode.ACCOUNT_LOCKED]: {
    ar: 'تم قفل الحساب مؤقتاً بسبب محاولات دخول خاطئة متكررة',
    en: 'The account is temporarily locked after repeated failed sign-in attempts',
  },
  [ErrorCode.ACCOUNT_DISABLED]: {
    ar: 'تم تعطيل هذا الحساب',
    en: 'This account has been disabled',
  },
  [ErrorCode.TOKEN_EXPIRED]: {
    ar: 'انتهت صلاحية الجلسة، يرجى تسجيل الدخول من جديد',
    en: 'Your session has expired, please sign in again',
  },
  [ErrorCode.TOKEN_INVALID]: {
    ar: 'رمز الدخول غير صالح',
    en: 'The access token is invalid',
  },
  [ErrorCode.TOKEN_REVOKED]: {
    ar: 'تم إلغاء الجلسة، يرجى تسجيل الدخول من جديد',
    en: 'The session has been revoked, please sign in again',
  },
  [ErrorCode.INVALID_REFRESH_TOKEN]: {
    ar: 'رمز تحديث الجلسة غير صالح',
    en: 'The refresh token is invalid',
  },
  [ErrorCode.REFRESH_TOKEN_REUSE_DETECTED]: {
    ar: 'تم اكتشاف إعادة استخدام رمز تحديث الجلسة، وتم إلغاء الجلسة',
    en: 'Refresh token reuse was detected and the session was revoked',
  },
  [ErrorCode.SESSION_REVOKED]: {
    ar: 'تم إنهاء الجلسة',
    en: 'The session has been revoked',
  },
  [ErrorCode.PASSWORD_REUSE]: {
    ar: 'يجب أن تختلف كلمة المرور الجديدة عن كلمة المرور الحالية',
    en: 'The new password must differ from the current password',
  },
  [ErrorCode.PASSWORD_RESET_INVALID]: {
    ar: 'رمز استعادة كلمة المرور غير صالح أو منتهي',
    en: 'The password reset code is invalid or expired',
  },
  [ErrorCode.PROFILE_INCOMPLETE]: {
    ar: 'يجب إكمال الملف الشخصي قبل إتمام الحجز',
    en: 'Please complete your profile before making a booking',
  },

  // Profile completion
  [ErrorCode.PROFILE_ALREADY_COMPLETE]: {
    ar: 'تم إكمال الملف الشخصي مسبقاً',
    en: 'Profile is already complete',
  },
  [ErrorCode.INVALID_FULL_NAME]: {
    ar: 'الاسم بالكامل غير صالح، يجب إدخال الاسم الأول واسم العائلة على الأقل وبحد أقصى 50 حرفاً',
    en: 'Invalid full name; must include at least first and family name with a maximum of 50 characters',
  },
  [ErrorCode.INVALID_NATIONAL_ID_LENGTH]: {
    ar: 'الرقم القومي غير صالح، يجب أن يتكون من 14 رقماً بالضبط',
    en: 'Invalid National ID; must be exactly 14 digits',
  },
  [ErrorCode.INVALID_NATIONAL_ID_CENTURY]: {
    ar: 'الرقم القومي غير صالح، رقم القرن غير صحيح',
    en: 'Invalid National ID; invalid century digit',
  },
  [ErrorCode.INVALID_NATIONAL_ID_BIRTH_DATE]: {
    ar: 'الرقم القومي غير صالح، تاريخ الميلاد غير صحيح أو في المستقبل',
    en: 'Invalid National ID; birth date is invalid or in the future',
  },
  [ErrorCode.INVALID_NATIONAL_ID_GOVERNORATE]: {
    ar: 'الرقم القومي غير صالح، كود المحافظة غير صحيح',
    en: 'Invalid National ID; invalid governorate code',
  },
  [ErrorCode.NATIONAL_ID_ALREADY_REGISTERED]: {
    ar: 'الرقم القومي مسجل بالفعل لحساب آخر',
    en: 'This National ID is already registered to another account',
  },
  [ErrorCode.INVALID_PHONE_FORMAT]: {
    ar: 'رقم الهاتف غير صالح، يجب أن يكون رقم هاتف مصري صحيح يبدأ بـ 01',
    en: 'Invalid phone number; must be a valid Egyptian mobile number starting with 01',
  },
  [ErrorCode.PHONE_ALREADY_REGISTERED]: {
    ar: 'رقم الهاتف مسجل بالفعل',
    en: 'This phone number is already registered',
  },
  [ErrorCode.INVALID_PROFILE_TYPE]: {
    ar: 'نوع الملف الشخصي غير صالح',
    en: 'Invalid profile type',
  },
  [ErrorCode.INVALID_NATIONALITY]: {
    ar: 'الجنسية غير صالحة',
    en: 'Invalid nationality',
  },

  // --- Trip search (TA-17) -------------------------------------------------
  //
  // Keyed by the `SearchEmptyReason` wire values themselves, so the gateway
  // needs no mapping table between the gRPC response and the sentence. These
  // are not ErrorCodes on purpose: an empty result is a 200 with success
  // true, not an error. The catalogue is Record<string, ...> and
  // resolveMessage takes a string, so no enum has to grow for this.
  //
  // The three must read differently in both languages. BR-57 exists because
  // travellers reported "I don't know what to change: station, date, or
  // round-trip option" -- so each sentence names the field to change.
  SEARCH_EMPTY_REASON_ROUTE_NOT_SERVED: {
    ar: 'لا يوجد قطار يسير بين هاتين المحطتين في هذا الاتجاه، يرجى تغيير المحطتين',
    en: 'No train runs between these stations in this direction, please change the stations',
  },
  SEARCH_EMPTY_REASON_NO_TRIPS_ON_DATE: {
    ar: 'عفوا, لا يوجد مواعيد متاحة في التاريخ المختار',
    en: 'Sorry, no trains available on the selected date',
  },
  SEARCH_EMPTY_REASON_TRAIN_NOT_ON_ROUTE: {
    ar: 'هذا القطار لا يخدم هذا المسار، يرجى تغيير رقم القطار أو إزالته',
    en: 'This train does not serve this route, please change or clear the train number',
  },

  // Return-leg messages offer a new return date or outbound trip; filter
  // messages say to change filters, not the date.
  SEARCH_EMPTY_REASON_NOTHING_AFTER_OUTBOUND_ARRIVAL: {
    ar: 'لا يوجد قطار عودة يتحرك بعد وصول رحلة الذهاب في {{outboundArrivalTime}}، يرجى تغيير تاريخ العودة أو اختيار رحلة ذهاب أخرى',
    en: 'No return train leaves after your outbound trip arrives at {{outboundArrivalTime}}; please change the return date or pick another outbound trip',
  },
  SEARCH_EMPTY_REASON_FILTERS_EXCLUDED_ALL: {
    ar: 'توجد قطارات في هذا التاريخ ولكن لا يوجد ما يطابق عوامل التصفية المختارة، يرجى تعديل عوامل التصفية',
    en: 'There are trains on this date, but none match the filters you chose; please adjust the filters',
  },
  [CATALOG_SEARCH_DATE_OUT_OF_WINDOW]: {
    ar: 'التاريخ المختار خارج فترة الحجز المتاحة، آخر تاريخ متاح للحجز هو {{lastBookableDate}}',
    en: 'The selected date is outside the booking window; the last bookable date is {{lastBookableDate}}',
  },

  // Saved passengers
  [ErrorCode.PASSENGER_NOT_FOUND]: {
    ar: 'المسافر غير موجود',
    en: 'Passenger not found',
  },
  [ErrorCode.PASSENGER_LIMIT_REACHED]: {
    ar: 'تم الوصول إلى الحد الأقصى للمسافرين (10 مسافرين)',
    en: 'Passenger limit reached (maximum 10 companions)',
  },
  [ErrorCode.CANNOT_DELETE_SELF_PASSENGER]: {
    ar: 'لا يمكن حذف المسافر الأساسي',
    en: 'Cannot delete self passenger',
  },
  [ErrorCode.NATIONAL_ID_LOCKED]: {
    ar: 'لا يمكن تعديل الرقم القومي بعد إصدار التذكرة',
    en: 'National ID cannot be changed once a ticket has been issued',
  },

  // Atomic hold lifecycle (MT-02/MT-03)
  [ErrorCode.INSUFFICIENT_SEATS]: {
    ar: 'لا توجد مقاعد متاحة كافية في الدرجة المطلوبة لهذه الرحلة، يرجى اختيار درجة أخرى أو رحلة مختلفة',
    en: 'There are not enough seats left in the requested class for this trip; please choose another class or trip',
  },
  [ErrorCode.SEAT_ALREADY_TAKEN]: {
    ar: 'تم حجز أحد المقاعد المطلوبة للتو، يرجى إعادة المحاولة',
    en: 'One of the requested seats was just taken; please try again',
  },
  [ErrorCode.SEAT_TAKEN]: {
    ar: 'تم حجز المقعد المطلوب للتو، يرجى إعادة المحاولة',
    en: 'The requested seat was just taken; please try again',
  },
  [ErrorCode.PASSENGER_OVERLAP]: {
    ar: 'لدى أحد المسافرين حجز آخر متداخل على هذه الرحلة، يرجى مراجعة بيانات المسافرين',
    en: 'One of the passengers already has an overlapping booking on this trip; please review the passenger details',
  },
  [ErrorCode.SALES_CLOSED]: {
    ar: 'انتهت فترة بيع التذاكر لهذه الرحلة، يرجى اختيار رحلة أخرى',
    en: 'Ticket sales for this trip have closed; please choose another trip',
  },
  [ErrorCode.HOLD_TERMINAL]: {
    ar: 'انتهت صلاحية هذا الحجز أو تم إلغاؤه، يرجى بدء حجز جديد',
    en: 'This hold has expired or was released; please start a new booking',
  },
  [ErrorCode.EXTENSION_NOT_ALLOWED]: {
    ar: 'لا يمكن تمديد هذا الحجز مرة أخرى أو لا توجد مدة إضافية متاحة',
    en: 'This hold cannot be extended again or has no additional time available',
  },
  [ErrorCode.BOOKING_KEY_CONFLICT]: {
    ar: 'تم استخدام مفتاح الحجز هذا لطلب مختلف، يرجى استخدام مفتاح جديد',
    en: 'This booking key was already used for a different request; please use a new key',
  },
  [ErrorCode.HOLD_NOT_FOUND]: {
    ar: 'لا يوجد حجز بهذا المفتاح',
    en: 'No hold exists for this booking key',
  },
  [ErrorCode.PASSENGERS_REQUIRED]: {
    ar: 'اختر مسافراً واحداً على الأقل',
    en: 'Choose at least one passenger',
  },
  [ErrorCode.TOO_MANY_PASSENGERS]: {
    ar: 'يمكن الحجز لأربعة مسافرين كحد أقصى',
    en: 'A booking can include at most four passengers',
  },
  [ErrorCode.DUPLICATE_PASSENGER]: {
    ar: 'تم اختيار نفس المسافر أكثر من مرة',
    en: 'The same passenger was chosen more than once',
  },
  [ErrorCode.PASSENGER_ALREADY_BOOKED]: {
    ar: 'هذا المسافر محجوز بالفعل على هذا القطار',
    en: 'This passenger is already booked on this train',
  },
  [ErrorCode.TERMS_REQUIRED]: {
    ar: 'يجب الموافقة على الشروط والأحكام وسياسة الخصوصية قبل الدفع',
    en: 'Accept the Terms and Conditions and Privacy Policy before paying',
  },
  [ErrorCode.TICKET_NOT_ACTIVE]: {
    ar: 'هذا الإجراء غير متاح لتذكرة ملغاة أو انتهت رحلتها',
    en: 'This action is not available for a cancelled or completed ticket',
  },
  [ErrorCode.TICKET_ALREADY_CANCELLED]: {
    ar: 'هذه التذكرة ملغاة بالفعل',
    en: 'This ticket is already cancelled',
  },
  [ErrorCode.CANCELLATION_WINDOW_CLOSED]: {
    ar: 'انتهى وقت إلغاء هذه التذكرة',
    en: 'The cancellation window for this ticket has closed',
  },
  [ErrorCode.CANCELLATION_OUTCOME_CHANGED]: {
    ar: 'تغيرت نسبة الاسترداد منذ آخر مرة تحققت منها، يرجى المراجعة والتأكيد مرة أخرى',
    en: 'The refund amount changed since you last checked — review and confirm again',
  },
  [ErrorCode.REFUND_LIMIT_EXCEEDED]: {
    ar: 'يتجاوز هذا الاسترداد المبلغ المدفوع',
    en: 'This refund would exceed the amount charged',
  },
  [ErrorCode.REFUND_NOT_FOUND]: {
    ar: 'عملية الاسترداد غير موجودة',
    en: 'Refund not found',
  },
  [ErrorCode.REFUND_NOT_RETRYABLE]: {
    ar: 'عملية الاسترداد هذه غير قابلة لإعادة المحاولة',
    en: 'This refund is not eligible for retry',
  },
  [ErrorCode.TRIP_CANCELLED]: {
    ar: 'تم إلغاء هذه الرحلة من قبل هيئة السكك الحديدية',
    en: 'This trip was cancelled by ENR',
  },
  [ErrorCode.TRIP_ALREADY_CANCELLED]: {
    ar: 'تم إلغاء هذه الرحلة بالفعل ولا يمكن تعديلها أو تأخيرها',
    en: 'This trip is already cancelled and cannot be delayed or modified',
  },
  [ErrorCode.TRIP_ALREADY_DEPARTED]: {
    ar: 'لا يمكن إلغاء الرحلة بعد مغادرتها المحطة الأولى',
    en: 'A trip cannot be cancelled after departing its first stop',
  },
  [ErrorCode.TRIP_ALREADY_ARRIVED]: {
    ar: 'لا يمكن تأخير رحلة وصلت بالفعل إلى محطتها النهائية',
    en: 'A trip cannot be delayed after arriving at its final stop',
  },
  REFUND_DELAYED: {
    ar: 'تأخر تنفيذ الاسترداد، وسنحدّثك عند اكتماله',
    en: 'The refund is delayed; we will update you when it completes',
  },
};

/** Defaults to Arabic for missing, unsupported or wildcard Accept-Language. */
export function resolveLanguage(
  acceptLanguageHeader?: string,
): SupportedLanguage {
  if (!acceptLanguageHeader) {
    return 'ar';
  }

  const normalized = acceptLanguageHeader.toLowerCase();

  const tokens = normalized.split(',').map((t) => t.trim().split(';')[0]);
  for (const token of tokens) {
    if (token.startsWith('en')) {
      return 'en';
    }
    if (token.startsWith('ar')) {
      return 'ar';
    }
  }

  return 'ar';
}

export function resolveMessage(
  code: string,
  lang: SupportedLanguage = 'ar',
  catalogue = MESSAGE,
): string {
  const entry = Object.hasOwn(catalogue, code) ? catalogue[code] : undefined;
  if (entry && entry[lang]) {
    return entry[lang];
  }
  if (entry && entry.ar) {
    return entry.ar;
  }
  return lang === 'en'
    ? 'An error occurred during request processing'
    : 'حدث خطأ أثناء معالجة الطلب';
}

/**
 * Catalog supplies values; the edge localizes and fills `{{name}}` placeholders.
 * Missing values leave placeholders intact rather than print "undefined".
 */
export function resolveMessageWithParams(
  code: string,
  lang: SupportedLanguage = 'ar',
  params: Record<string, string> = {},
  catalogue = MESSAGE,
): string {
  return resolveMessage(code, lang, catalogue).replace(
    /\{\{(\w+)\}\}/g,
    (placeholder, name: string) =>
      Object.hasOwn(params, name) ? (params[name] ?? placeholder) : placeholder,
  );
}
