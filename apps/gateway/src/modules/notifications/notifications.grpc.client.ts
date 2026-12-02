import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { firstValueFrom, timeout, type Observable } from 'rxjs';
import type { Metadata } from '@grpc/grpc-js';
import {
  createGrpcMetadataWithCaller,
  grpcStatusException,
  refusalHttpExceptionFrom,
} from '@app/common';
import type {
  ListNotificationsRequest,
  ListNotificationsResponse,
  MarkNotificationReadResponse,
  PushTokenResponse,
  UnreadCountResponse,
} from '@app/contracts';

import {
  NOTIFICATIONS_GRPC_CLIENT,
  type NotificationsGrpcClient,
} from './notifications.types.js';

const NOTIFICATIONS_TIMEOUT_MS = 4_000;

@Injectable()
export class NotificationsGrpcClientService {
  private readonly logger = new Logger(NotificationsGrpcClientService.name);

  constructor(
    @Inject(NOTIFICATIONS_GRPC_CLIENT)
    private readonly client: NotificationsGrpcClient,
    private readonly cls: ClsService,
  ) {}

  listNotifications(
    request: ListNotificationsRequest,
  ): Promise<ListNotificationsResponse> {
    return this.call((metadata, options) =>
      this.client.listNotifications(request, metadata, options),
    );
  }

  getUnreadCount(): Promise<UnreadCountResponse> {
    return this.call((metadata, options) =>
      this.client.getUnreadCount({}, metadata, options),
    );
  }

  markRead(notificationId: string): Promise<MarkNotificationReadResponse> {
    return this.call((metadata, options) =>
      this.client.markNotificationRead({ notificationId }, metadata, options),
    );
  }

  markAllRead(): Promise<UnreadCountResponse> {
    return this.call((metadata, options) =>
      this.client.markAllNotificationsRead({}, metadata, options),
    );
  }

  registerPushToken(token: string): Promise<PushTokenResponse> {
    return this.call((metadata, options) =>
      this.client.registerPushToken({ token }, metadata, options),
    );
  }

  removePushToken(token: string): Promise<PushTokenResponse> {
    return this.call((metadata, options) =>
      this.client.removePushToken({ token }, metadata, options),
    );
  }

  private async call<T>(
    invoke: (metadata: Metadata, options: { deadline: number }) => Observable<T>,
  ): Promise<T> {
    const metadata = createGrpcMetadataWithCaller(this.cls);
    const deadline = Date.now() + NOTIFICATIONS_TIMEOUT_MS;
    try {
      return await firstValueFrom(
        invoke(metadata, { deadline }).pipe(
          timeout(NOTIFICATIONS_TIMEOUT_MS + 250),
        ),
      );
    } catch (error: unknown) {
      throw this.toHttpError(error);
    }
  }

  private toHttpError(error: unknown): unknown {
    // refusalHttpException takes the refusal itself; the shared helper decodes
    // and builds in one step. Called with two arguments, this did not compile,
    // which broke `nest build gateway` for the whole app.
    const refusal = refusalHttpExceptionFrom(error);
    if (refusal) return refusal;
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number') {
      this.logger.warn(`Notification call failed with gRPC status ${code}`);
      return grpcStatusException(code);
    }
    return error;
  }
}

