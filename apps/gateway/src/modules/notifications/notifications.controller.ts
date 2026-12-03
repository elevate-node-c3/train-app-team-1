import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { RequireAccess, resolveLanguage } from '@app/common';

import {
  ListNotificationsQueryDto,
  NotificationIdParamDto,
  PushTokenDto,
} from './dto/notifications.dto.js';
import { NotificationsGrpcClientService } from './notifications.grpc.client.js';

@Controller('notifications')
export class NotificationsController {
  constructor(private readonly client: NotificationsGrpcClientService) {}

  @Get()
  @RequireAccess('traveller')
  async list(
    @Query() query: ListNotificationsQueryDto,
    @Headers('accept-language') acceptLanguage?: string,
  ) {
    const language = resolveLanguage(acceptLanguage);
    const response = await this.client.listNotifications({
      limit: query.limit ?? 20,
      cursor: query.cursor ?? '',
      language,
    });

    return {
      items: response.items.map((item) => ({
        id: item.id,
        kind: item.kind,
        title: item.title,
        body: item.body,
        metadata: parseJsonSafe(item.metadataJson),
        read: item.read,
        readAt: item.readAt || null,
        createdAt: item.createdAt,
      })),
      unreadCount: response.unreadCount,
      nextCursor: response.nextCursor || null,
    };
  }

  @Get('unread-count')
  @RequireAccess('traveller')
  unreadCount() {
    return this.client.getUnreadCount();
  }

  /** Safe to repeat: marking a read entry again changes nothing. */
  @Post(':notificationId/read')
  @RequireAccess('traveller')
  @HttpCode(HttpStatus.OK)
  markRead(@Param() params: NotificationIdParamDto) {
    return this.client.markRead(params.notificationId);
  }

  /**
   * Only the entries that existed when this was asked, so one arriving in the
   * same instant stays unread.
   */
  @Post('read-all')
  @RequireAccess('traveller')
  @HttpCode(HttpStatus.OK)
  markAllRead() {
    return this.client.markAllRead();
  }

  /** This device now belongs to this account; re-registering moves it. */
  @Post('push-tokens')
  @RequireAccess('traveller')
  @HttpCode(HttpStatus.CREATED)
  registerPushToken(@Body() body: PushTokenDto) {
    return this.client.registerPushToken(body.token);
  }

  /** Signing out: this device stops receiving this account's pushes. */
  @Delete('push-tokens')
  @RequireAccess('traveller')
  @HttpCode(HttpStatus.OK)
  removePushToken(@Body() body: PushTokenDto) {
    return this.client.removePushToken(body.token);
  }
}

function parseJsonSafe(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

