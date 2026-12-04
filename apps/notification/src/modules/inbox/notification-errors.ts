import { ErrorCode } from '@app/contracts';

export class NotificationNotFoundError extends Error {
  readonly code = ErrorCode.RESOURCE_NOT_FOUND;

  constructor() {
    super('Notification resource was not found');
  }
}

export class NotificationInputError extends Error {
  readonly code = ErrorCode.BAD_REQUEST;

  constructor(message: string) {
    super(message);
  }
}
