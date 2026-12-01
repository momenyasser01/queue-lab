export type JobType = 'probe' | 'thumbnail' | 'transcode' | 'noop' | 'sleep'
// No 'completed': finished jobs are deleted.
export type JobStatus = 'queued' | 'running' | 'dead'

export type InsertJobInput = {
  jobType: JobType
  payload: Record<string, unknown>
  maxAttempts: number
  runAt?: Date
  idempotencyKey?: string
}

export type Job = {
  id: string
  jobType: JobType
  payload: Record<string, unknown>
  status: JobStatus
  attempts: number
  maxAttempts: number
  runAt: Date
  lockedBy: string | null
  lockedUntil: Date | null
  idempotencyKey: string | null
  enqueuedAt: Date
  startedAt: Date | null
  lastError: string | null
}
