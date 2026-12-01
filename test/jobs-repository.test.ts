import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { insertJob } from '../src/api/jobs/repository.js'
import { runMigrations } from '../src/db/migrate.js'
import { createPool, type Pool } from '../src/db/pool.js'

// Same major version as infra/compose.yaml.
const IMAGE = 'postgres:17'

let container: StartedPostgreSqlContainer
let pool: Pool

beforeAll(async () => {
  container = await new PostgreSqlContainer(IMAGE).start()
  pool = createPool(container.getConnectionUri())
  await runMigrations(pool)
}, 120_000)

afterAll(async () => {
  await pool?.end()
  await container?.stop()
})

describe('insertJob', () => {
  test('returns the new row in camelCase with the queued defaults', async () => {
    const payload = { videoId: 'v1', sizes: [320, 640], meta: { a: 1 } }
    const job = await insertJob(pool, {
      jobType: 'thumbnail',
      payload,
      maxAttempts: 5,
    })

    expect(job).toMatchObject({
      jobType: 'thumbnail',
      payload,
      status: 'queued',
      attempts: 0,
      maxAttempts: 5,
      lockedBy: null,
      lockedUntil: null,
      idempotencyKey: null,
      startedAt: null,
      lastError: null,
    })
    expect(typeof job.id).toBe('string')
    expect(job.runAt).toBeInstanceOf(Date)
    expect(job.enqueuedAt).toBeInstanceOf(Date)
    expect(job.runAt.getTime()).toBeLessThanOrEqual(Date.now())
  })

  test('keeps a given runAt', async () => {
    const runAt = new Date(Date.now() + 60_000)
    const job = await insertJob(pool, {
      jobType: 'noop',
      payload: {},
      maxAttempts: 3,
      runAt,
    })
    expect(job.runAt.getTime()).toBe(runAt.getTime())
  })

  test('a duplicate idempotency key is rejected', async () => {
    const input = {
      jobType: 'probe',
      payload: { videoId: 'v2' },
      maxAttempts: 3,
      idempotencyKey: 'probe:v2',
    } as const
    await insertJob(pool, input)
    await expect(insertJob(pool, input)).rejects.toMatchObject({
      code: '23505', // unique_violation
    })
  })

  test('runs on a transaction client and rolls back with it', async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const { id } = await insertJob(client, {
        jobType: 'noop',
        payload: {},
        maxAttempts: 3,
      })
      await client.query('ROLLBACK')

      const { rowCount } = await pool.query(
        'SELECT 1 FROM queue_jobs WHERE id = $1',
        [id],
      )
      expect(rowCount).toBe(0)
    } finally {
      client.release()
    }
  })
})
