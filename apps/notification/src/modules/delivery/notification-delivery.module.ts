import { Module } from '@nestjs/common';
import { NodemailerEmailSender } from '../verification-emails/email-sender.js';

@Module({
  providers: [NodemailerEmailSender],
  exports: [NodemailerEmailSender],
})
export class NotificationDeliveryModule {}
