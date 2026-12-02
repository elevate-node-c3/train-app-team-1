import { getProtoPath } from '../proto-path.js';

export const NOTIFICATION_PACKAGE_NAME = 'train.notification.v1';
export const NOTIFICATION_SERVICE_NAME = 'NotificationService';

export function getNotificationProtoPath(): string {
  return getProtoPath('notification.proto');
}

export interface ListNotificationsRequest {
  limit: number;
  cursor: string;
  language: string;
}

export interface NotificationInboxItem {
  id: string;
  kind: string;
  title: string;
  body: string;
  metadataJson: string;
  read: boolean;
  readAt: string;
  createdAt: string;
}

export interface ListNotificationsResponse {
  items: NotificationInboxItem[];
  unreadCount: number;
  nextCursor: string;
}

export type GetUnreadCountRequest = Record<string, never>;

export interface UnreadCountResponse {
  unreadCount: number;
}

export interface MarkNotificationReadRequest {
  notificationId: string;
}

export interface MarkNotificationReadResponse {
  notificationId: string;
  readAt: string;
  unreadCount: number;
}

export type MarkAllNotificationsReadRequest = Record<string, never>;

export interface PushTokenRequest {
  token: string;
}

export interface PushTokenResponse {
  ok: boolean;
}

