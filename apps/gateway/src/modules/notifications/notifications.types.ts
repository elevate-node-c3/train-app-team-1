import type { CallOptions } from '@grpc/grpc-js';
import type { Observable } from 'rxjs';
import type {
  GetUnreadCountRequest,
  ListNotificationsRequest,
  ListNotificationsResponse,
  MarkNotificationReadRequest,
  MarkNotificationReadResponse,
  UnreadCountResponse,
} from '@app/contracts';

export const NOTIFICATIONS_GRPC_CLIENT = Symbol('NOTIFICATIONS_GRPC_CLIENT');

export interface NotificationsGrpcClient {
  listNotifications(
    request: ListNotificationsRequest,
    metadata?: unknown,
    options?: CallOptions,
  ): Observable<ListNotificationsResponse>;

  getUnreadCount(
    request: GetUnreadCountRequest,
    metadata?: unknown,
    options?: CallOptions,
  ): Observable<UnreadCountResponse>;

  markNotificationRead(
    request: MarkNotificationReadRequest,
    metadata?: unknown,
    options?: CallOptions,
  ): Observable<MarkNotificationReadResponse>;
}

