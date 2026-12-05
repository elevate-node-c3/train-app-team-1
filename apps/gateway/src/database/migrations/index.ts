import { CreateGatewayProcessedEvent1761314800000 } from './1761314800000-create-gateway-processed-event.js';
import { CreateGatewayOutboxAndDeadLetter1798100000001 } from './1798100000001-create-gateway-outbox-and-dead-letter.js';
import { AddGatewayOutboxTraceparent1798200000001 } from './1798200000001-add-gateway-outbox-traceparent.js';

export const migrations = [
  CreateGatewayProcessedEvent1761314800000,
  CreateGatewayOutboxAndDeadLetter1798100000001,
  AddGatewayOutboxTraceparent1798200000001,
];

export {
  CreateGatewayProcessedEvent1761314800000,
  CreateGatewayOutboxAndDeadLetter1798100000001,
};
