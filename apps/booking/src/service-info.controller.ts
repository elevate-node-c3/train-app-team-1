import { Controller, Get, Optional } from '@nestjs/common';
import { BookingFlowService } from './modules/flow/services/booking-flow.service.js';

/** A charge this old without a settlement outcome is worth a human's attention. */
const CHARGED_WITHOUT_OUTCOME_THRESHOLD_SECONDS = 60;

@Controller('booking')
export class ServiceInfoController {
  constructor(@Optional() private readonly flow?: BookingFlowService) {}

  @Get()
  async getInfo(): Promise<{
    service: string;
    status: string;
    chargedWithoutOutcome: number;
  }> {
    const stuck = this.flow
      ? await this.flow.findChargedWithoutOutcome(
          CHARGED_WITHOUT_OUTCOME_THRESHOLD_SECONDS,
        )
      : [];
    return {
      service: 'booking',
      status: 'operational',
      chargedWithoutOutcome: stuck.length,
    };
  }
}
