import type { Queryable } from '../../db/pool.js'
import type { InsertJobInput, Job } from './types.js'

/**
 * Inserts one job. `db` is the app pool, a test pool, or a PoolClient
 * when the insert must commit together with other writes.
 */
export const insertJob = async (
  db: Queryable,
  { jobType, payload, maxAttempts, runAt, idempotencyKey }: InsertJobInput,
): Promise<Job> => {
  const {
    rows: [job],
  } = await db.query<Job>(
    `INSERT INTO queue_jobs (job_type, payload, max_attempts, run_at, idempotency_key)
       VALUES ($1, $2, $3, COALESCE($4, now()), $5)
       RETURNING
         id,
         job_type        AS "jobType",
         payload,
         status,
         attempts,
         max_attempts    AS "maxAttempts",
         run_at          AS "runAt",
         locked_by       AS "lockedBy",
         locked_until    AS "lockedUntil",
         idempotency_key AS "idempotencyKey",
         enqueued_at     AS "enqueuedAt",
         started_at      AS "startedAt",
         last_error      AS "lastError"`,
    [
      jobType,
      JSON.stringify(payload),
      maxAttempts,
      runAt ?? null,
      idempotencyKey ?? null,
    ],
  )

  return job
}
