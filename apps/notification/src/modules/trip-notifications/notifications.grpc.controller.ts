import { Controller, UseInterceptors, UsePipes } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import { ClsService } from 'nestjs-cls';
import {
  CALLER_ACCOUNT_ID_KEY,
  createGrpcValidationPipe,
  GrpcCorrelationInterceptor,
  toRpcException,
} from '@app/common';
import {
  NOTIFICATION_SERVICE_NAME,
  type ListNotificationsRequest,
  type ListNotificationsResponse,
  type MarkNotificationReadRequest,
  type MarkNotificationReadResponse,
  type UnreadCountResponse,
} from '@app/contracts';

import { TripDisruptionNotificationsService } from './services/trip-disruption-notifications.service.js';

@Controller()
@UseInterceptors(GrpcCorrelationInterceptor)
@UsePipes(createGrpcValidationPipe())
export class NotificationsGrpcController {
  constructor(
    private readonly notifications: TripDisruptionNotificationsService,
    private readonly cls: ClsService,
  ) {}

  @GrpcMethod(NOTIFICATION_SERVICE_NAME, 'ListNotifications')
  async listNotifications(
    request: ListNotificationsRequest,
  ): Promise<ListNotificationsResponse> {
    try {
      const accountId = this.cls.get<string>(CALLER_ACCOUNT_ID_KEY) ?? '';
      return await this.notifications.listInbox(accountId, request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(NOTIFICATION_SERVICE_NAME, 'GetUnreadCount')
  async getUnreadCount(): Promise<UnreadCountResponse> {
    try {
      const accountId = this.cls.get<string>(CALLER_ACCOUNT_ID_KEY) ?? '';
      return await this.notifications.getUnreadCount(accountId);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(NOTIFICATION_SERVICE_NAME, 'MarkNotificationRead')
  async markNotificationRead(
    request: MarkNotificationReadRequest,
  ): Promise<MarkNotificationReadResponse> {
    try {
      const accountId = this.cls.get<string>(CALLER_ACCOUNT_ID_KEY) ?? '';
      return await this.notifications.markRead(accountId, request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(NOTIFICATION_SERVICE_NAME, 'MarkAllNotificationsRead')
  async markAllNotificationsRead(): Promise<UnreadCountResponse> {
    try {
      const accountId = this.cls.get<string>(CALLER_ACCOUNT_ID_KEY) ?? '';
      return await this.notifications.markAllRead(accountId);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }
}
