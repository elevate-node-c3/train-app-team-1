export const INSERT_OR_UPSERT_DEAD_LETTER_SQL = `
  INSERT INTO dead_letter_message (
    id, service, queue_name, event_id, event_type, event_version,
    correlation_id, failure_reason, death_reason, attempts,
    first_failed_at, last_failed_at, raw_payload, raw_headers,
    status, replayed_at, replayed_by
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), now(), $11, $12::jsonb, 'dead_lettered', NULL, NULL)
  ON CONFLICT (queue_name, event_id) WHERE event_id IS NOT NULL DO UPDATE
     SET failure_reason = EXCLUDED.failure_reason,
         death_reason = EXCLUDED.death_reason,
         attempts = GREATEST(dead_letter_message.attempts + 1, EXCLUDED.attempts),
         last_failed_at = now(),
         raw_payload = EXCLUDED.raw_payload,
         raw_headers = EXCLUDED.raw_headers,
         status = 'dead_lettered',
         replayed_at = NULL,
         replayed_by = NULL
  RETURNING id
`;

export const INSERT_DEAD_LETTER_NO_EVENT_SQL = `
  INSERT INTO dead_letter_message (
    id, service, queue_name, event_id, event_type, event_version,
    correlation_id, failure_reason, death_reason, attempts,
    first_failed_at, last_failed_at, raw_payload, raw_headers,
    status, replayed_at, replayed_by
  )
  VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9, now(), now(), $10, $11::jsonb, 'dead_lettered', NULL, NULL)
  RETURNING id
`;

export const UPDATE_DEAD_LETTER_BY_ID_SQL = `
  UPDATE dead_letter_message
     SET failure_reason = $2,
         death_reason = $3,
         attempts = GREATEST(attempts + 1, $4),
         last_failed_at = now(),
         raw_payload = $5,
         raw_headers = $6::jsonb,
         status = 'dead_lettered',
         replayed_at = NULL,
         replayed_by = NULL
   WHERE id = $1
  RETURNING id
`;

export const LIST_DEAD_LETTERS_SQL = `
  SELECT id,
         service,
         queue_name AS "queueName",
         event_id AS "eventId",
         event_type AS "eventType",
         event_version AS "eventVersion",
         correlation_id AS "correlationId",
         failure_reason AS "failureReason",
         death_reason AS "deathReason",
         attempts,
         first_failed_at AS "firstFailedAt",
         last_failed_at AS "lastFailedAt",
         raw_payload AS "rawPayload",
         raw_headers AS "rawHeaders",
         status,
         replayed_at AS "replayedAt",
         replayed_by AS "replayedBy"
    FROM dead_letter_message
   WHERE ($1::text IS NULL OR queue_name = $1)
     AND ($2::text IS NULL OR status = $2)
   ORDER BY last_failed_at DESC, id DESC
   LIMIT $3
`;

export const CLAIM_DEAD_LETTER_FOR_REPLAY_SQL = `
  UPDATE dead_letter_message
     SET status = 'replayed',
         replayed_at = now(),
         replayed_by = $2
   WHERE id = $1
  RETURNING id,
            service,
            queue_name AS "queueName",
            event_id AS "eventId",
            event_type AS "eventType",
            event_version AS "eventVersion",
            correlation_id AS "correlationId",
            failure_reason AS "failureReason",
            death_reason AS "deathReason",
            attempts,
            first_failed_at AS "firstFailedAt",
            last_failed_at AS "lastFailedAt",
            raw_payload AS "rawPayload",
            raw_headers AS "rawHeaders",
            status,
            replayed_at AS "replayedAt",
            replayed_by AS "replayedBy"
`;

export const CLAIM_QUEUE_FOR_REPLAY_SQL = `
  UPDATE dead_letter_message
     SET status = 'replayed',
         replayed_at = now(),
         replayed_by = $2
   WHERE queue_name = $1
     AND status = 'dead_lettered'
  RETURNING id,
            service,
            queue_name AS "queueName",
            event_id AS "eventId",
            event_type AS "eventType",
            event_version AS "eventVersion",
            correlation_id AS "correlationId",
            failure_reason AS "failureReason",
            death_reason AS "deathReason",
            attempts,
            first_failed_at AS "firstFailedAt",
            last_failed_at AS "lastFailedAt",
            raw_payload AS "rawPayload",
            raw_headers AS "rawHeaders",
            status,
            replayed_at AS "replayedAt",
            replayed_by AS "replayedBy"
`;
