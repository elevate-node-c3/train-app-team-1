import { Controller } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import {
  NOTIFICATION_SERVICE_NAME,
  type AccountRequest,
  type ListInboxRequest,
  type ListInboxResponse,
  type MarkNotificationReadRequest,
  type MarkAllNotificationsReadResponse,
  type NotificationActionResponse,
  type RegisterNotificationDeviceRequest,
  type RemoveSessionDevicesRequest,
  type RemoveNotificationDeviceRequest,
  type UnreadCountResponse,
} from '@app/contracts';
import { toRpcException } from '@app/common/errors/to-rpc-exception.js';
import { NotificationInputError } from './notification-errors.js';
import { NotificationInboxRepository } from './notification-inbox.repository.js';

@Controller()
export class NotificationGrpcController {
  constructor(private readonly inbox: NotificationInboxRepository) {}

  @GrpcMethod(NOTIFICATION_SERVICE_NAME, 'ListInbox')
  listInbox(request: ListInboxRequest): Promise<ListInboxResponse> {
    return this.handle(async () => {
      if (!request.accountId) throw new NotificationInputError('Missing account');
      return this.inbox.list(
        request.accountId,
        request.cursor ?? '',
        request.limit,
        request.language === 'en' ? 'en' : 'ar',
      );
    });
  }

  @GrpcMethod(NOTIFICATION_SERVICE_NAME, 'GetUnreadCount')
  getUnreadCount(request: AccountRequest): Promise<UnreadCountResponse> {
    return this.handle(async () => ({
      count: await this.inbox.unreadCount(request.accountId),
    }));
  }

  @GrpcMethod(NOTIFICATION_SERVICE_NAME, 'MarkRead')
  markRead(
    request: MarkNotificationReadRequest,
  ): Promise<UnreadCountResponse> {
    return this.handle(async () => ({
      count: await this.inbox.markRead(
        request.accountId,
        request.notificationId,
      ),
    }));
  }

  @GrpcMethod(NOTIFICATION_SERVICE_NAME, 'MarkAllRead')
  markAllRead(
    request: AccountRequest,
  ): Promise<MarkAllNotificationsReadResponse> {
    return this.handle(async () => ({
      unreadCount: await this.inbox.markAllRead(request.accountId),
    }));
  }

  @GrpcMethod(NOTIFICATION_SERVICE_NAME, 'RegisterDevice')
  registerDevice(
    request: RegisterNotificationDeviceRequest,
  ): Promise<NotificationActionResponse> {
    return this.handle(async () => {
      if (
        !request.deviceId ||
        request.deviceId.length > 200 ||
        !request.pushToken ||
        request.pushToken.length > 4096
      ) {
        throw new NotificationInputError('Invalid device registration');
      }
      await this.inbox.registerDevice(
        request.accountId,
        request.sessionId,
        request.deviceId,
        request.pushToken,
      );
      return { success: true };
    });
  }

  @GrpcMethod(NOTIFICATION_SERVICE_NAME, 'RemoveDevice')
  removeDevice(
    request: RemoveNotificationDeviceRequest,
  ): Promise<NotificationActionResponse> {
    return this.handle(async () => {
      if (!request.deviceId || request.deviceId.length > 200) {
        throw new NotificationInputError('Invalid device identifier');
      }
      await this.inbox.removeDevice(
        request.accountId,
        request.sessionId,
        request.deviceId,
      );
      return { success: true };
    });
  }

  @GrpcMethod(NOTIFICATION_SERVICE_NAME, 'RemoveSessionDevices')
  removeSessionDevices(
    request: RemoveSessionDevicesRequest,
  ): Promise<NotificationActionResponse> {
    return this.handle(async () => {
      await this.inbox.removeSessionDevices(
        request.accountId,
        request.sessionId,
      );
      return { success: true };
    });
  }

  private async handle<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }
}
