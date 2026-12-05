import type { MigrationInterface } from 'typeorm';

import { CreateStationCatalog1793292475941 } from './1793292475941-create-station-catalog.js';
import { CreateCatalogTrainTables1793300000000 } from './1793300000000-create-catalog-train-tables.js';
import { CreateCatalogScheduleFareTripTables1793300000001 } from './1793300000001-create-catalog-schedule-fare-trip-tables.js';
import { AddTripSearchIndexes1793300000002 } from './1793300000002-add-trip-search-indexes.js';
import { CreateRecentSearch1793300000003 } from './1793300000003-create-recent-search.js';
import { CreateCatalogOutbox1793300000004 } from './1793300000004-create-catalog-outbox.js';
import { CreateCatalogProcessedEvent1793300000005 } from './1793300000005-create-catalog-processed-event.js';
import { AddTimetableVersionConstraints1793300000006 } from './1793300000006-add-timetable-version-constraints.js';
import { CreateOperationsAudit1793300000007 } from './1793300000007-create-operations-audit.js';
import { CreateOperationsRequest1793300000008 } from './1793300000008-create-operations-request.js';
import { AddStationAuditTimestamps1794525266218 } from './1794525266218-add-station-audit-timestamps.js';
import { TripCancellationAndDelays1798000000001 } from './1798000000001-trip-cancellation-and-delays.js';
import { CreateCatalogDeadLetter1798100000001 } from './1798100000001-create-catalog-dead-letter.js';
import { AddCatalogOutboxTraceparent1798200000001 } from './1798200000001-add-catalog-outbox-traceparent.js';

// Keep migration timestamps unique; TypeORM keys migrations by name.
export const migrations: (new () => MigrationInterface)[] = [
  CreateStationCatalog1793292475941,
  CreateCatalogTrainTables1793300000000,
  CreateCatalogScheduleFareTripTables1793300000001,
  AddTripSearchIndexes1793300000002,
  CreateRecentSearch1793300000003,
  CreateCatalogOutbox1793300000004,
  CreateCatalogProcessedEvent1793300000005,
  AddTimetableVersionConstraints1793300000006,
  CreateOperationsAudit1793300000007,
  CreateOperationsRequest1793300000008,
  AddStationAuditTimestamps1794525266218,
  TripCancellationAndDelays1798000000001,
  CreateCatalogDeadLetter1798100000001,
  AddCatalogOutboxTraceparent1798200000001,
];
