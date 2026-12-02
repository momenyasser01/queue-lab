# Queue Lab — System Design

Nov 16, 2026 · updated Dec 2, 2026 · @mo

## Overview

One job-processing platform with three queue backends, chosen per run by `QUEUE_BACKEND`: a hand-written PostgreSQL queue (`pg`), BullMQ + Redis (`bullmq`), or AWS SQS (`sqs`). Each backend is durable on its own: it is the only record of pending work in that run. There is no app database. The API, job code, object storage and workers are shared, so any difference in the results comes from the queue alone.

**The question it answers:** for CPU-bound and IO-bound workloads, how do a hand-written Postgres queue, BullMQ + Redis and SQS compare on throughput, waiting time, crash recovery, cost and operations?

| Backend  | How a worker takes a job                                                                                                | What happens if the worker crashes                                                                                 |
| -------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `pg`     | One SQL statement picks the next job with `FOR UPDATE SKIP LOCKED` and marks it `running` with a lease (`locked_until`) | A reaper puts jobs whose lease expired back in the queue                                                           |
| `bullmq` | BullMQ moves the job to `active` and holds a lock in Redis                                                              | BullMQ's stalled-job check puts it back                                                                            |
| `sqs`    | `ReceiveMessage` hands out the message and hides it from other workers for the visibility timeout                       | The message becomes visible again when the timeout expires; after N receives, it goes to a dead-letter queue (DLQ) |

**Scope.** The core deliverable is the three-way comparison on the synthetic and document workloads (build-order milestones 1–6, including the crash tests). The video pipeline is a later milestone. A database-intensive workload and a `pg-txlock` variant are listed under future work.

**Design rules**

- **Each queue is durable on its own.** `pg`: default `synchronous_commit = on`, so a committed enqueue survives a crash. Redis: `appendonly yes`, `appendfsync always`, `maxmemory-policy noeviction` (`appendfsync everysec` runs only as a labelled experiment). SQS: managed, stored across several availability zones.
- **No app database.** Job outcomes and status live in object storage as write-once objects (see [Storage layout](#storage-layout)). Postgres exists only in `pg` runs, and only as the queue.
- **At-least-once delivery:** after a crash a job may run twice, so every job must be safe to repeat (idempotent).
- **Fixed job IDs** such as `video-probe:{videoId}`. The queue drops a duplicate only where the backend supports it: the unique index in `pg`, `jobId` in BullMQ. SQS Standard has no deduplication, so the real guard everywhere is the handler: it writes to deterministic keys, and a repeat overwrites the same content.
- **SQS Standard, not FIFO.** Standard has no throughput cap and already matches at-least-once delivery. FIFO only deduplicates within a 5-minute window, so it would not give the guarantee `pg` gives anyway.
- **The pipeline logic** (what runs after what) lives in our code, not in BullMQ Flows or SQS-specific features, so all three backends run identical logic.
- **Job-type names use hyphens** (`video-transcode`, `doc-extract`). They are valid as SQS queue names, BullMQ queue names and `job_type` values.
- **Jobs carry IDs and object keys,** never file bytes.
- **The Postgres queue is hand-written:** plain tables and SQL using only built-in features (`FOR UPDATE SKIP LOCKED`, `LISTEN/NOTIFY`). No queue extension (PgQ, pgmq) and no queue library (pg-boss, graphile-worker). The only library on that side is `pg`, the database driver.
- Every process exposes `/healthz` and `/metrics`.
- **Stack:** Node.js LTS + TypeScript, Fastify, `pg`, BullMQ, `@aws-sdk/client-sqs`, `@aws-sdk/client-s3`, ffmpeg/ffprobe, Vitest, pnpm. Object storage is AWS S3 in real runs and SeaweedFS (S3-compatible) locally and in CI. AWS credentials come from the SDK's default credential chain, never from a committed file. Code style: functional, no classes.

## Workloads

A workload is a set of job types with a shared profile. The platform is built so a new workload is a new folder, not a change to the queue or the worker.

| Workload        | Profile                                 | Queues                                              | Worker concurrency               |
| --------------- | --------------------------------------- | --------------------------------------------------- | -------------------------------- |
| `noop`, `sleep` | Synthetic: measures queue overhead only | `noop`, `sleep`                                     | High                             |
| `documents`     | IO-bound: mostly waiting on network     | `doc-extract`                                       | High (for example 50 per worker) |
| `video`         | CPU-bound: ffmpeg uses whole cores      | `video-probe`, `video-thumbnail`, `video-transcode` | About the number of CPU cores    |

**Adding a workload.** A workload is a plain object, registered in `src/workloads/index.ts`:

```ts
type Workload = {
  name: string
  handlers: JobHandler[] // one per job type
  routes?: (app: FastifyInstance, deps: Deps) => void // its API endpoints
  scenarios: LoadScenario[] // what loadgen can run
}
```

The worker registers the handlers of the workloads named in `WORKLOADS` (for example `WORKLOADS=documents,video`). Each handler declares a default concurrency, which an env variable can override per queue. Mixing an IO-bound and a CPU-bound workload on the same workers is one of the benchmark tiers.

## Document processing basics

The document workload stands in for any job that spends its time waiting: reading from storage, calling another service, writing the result back.

1. You upload `invoice.pdf`. The API saves it to `documents/{id}/source` and queues a `doc-extract` job (`doc-extract:{id}`).
2. A worker downloads the file and sends it to `mock-extractor`, a small HTTP service that stands in for an OCR or text-extraction API. It answers after `EXTRACTOR_LATENCY_MS` (plus jitter) and fails `EXTRACTOR_ERROR_RATE` of requests, so retries get exercised.
3. The worker saves the answer to `documents/{id}/extracted.json`. The document is now `ready`; the client finds out by asking `GET /documents/:id`.

Because a worker spends almost all of a job waiting, one worker runs many jobs at once. That puts a different load on the queue than video does: many jobs in flight, many heartbeats, short jobs.

## Video basics

You only need four terms to follow the video workload.

| Term        | What it means                                                                                                                                              | Where it shows up here                                                          |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Transcoding | Converting a video to another resolution, format or quality by re-encoding every frame. CPU-heavy: minutes per video                                       | The `video-transcode` job runs ffmpeg                                           |
| Rendition   | One converted copy of the same video, such as the 720p version. Streaming sites keep several so the player can switch to match the viewer's internet speed | Each upload produces 3 (1080p, 720p, 480p), one object each under `renditions/` |
| Probe       | Reading a video's metadata (length, width, height, codec) without converting it. Fast, usually under a second                                              | The `video-probe` job runs ffprobe; results go to `probe.json`                  |
| Thumbnail   | One frame saved as an image, used as the preview picture                                                                                                   | The `video-thumbnail` job writes `thumbnail.jpg`                                |

**One upload, step by step**

1. You upload `cat.mp4`. The API saves it to `videos/{id}/source` and queues a `video-probe` job.
2. A worker runs `video-probe` and saves the video's length and size to `probe.json`.
3. `video-probe` then queues 4 jobs at once: 1 `video-thumbnail` and 3 `video-transcode` (1080p, 720p, 480p). Different workers run them in parallel.
4. When the last of the 3 transcodes finishes, it writes `ready.json`. The client finds out by asking `GET /videos/:id`.

The 3 renditions are there on purpose. One job creating several (fan-out) and waiting until all of them finish (fan-in) are the patterns real job systems use. They also give the queue several jobs per video to hand out at once, instead of one.

## System architecture

```mermaid
flowchart LR
  C[Client] --> API
  LG[Load generator] --> API
  LG -. synthetic jobs .-> Q
  API --> S3[(Object storage<br/>S3 / SeaweedFS)]
  API --> Q
  subgraph Q[Queue - exactly one per run]
    PG[(Postgres<br/>queue_jobs)]
    R[(Redis<br/>BullMQ)]
    SQS[(AWS SQS)]
  end
  Q --> W[Workers x3+]
  W --> Q
  W --> S3
  W --> X[mock-extractor]
  P[Prometheus + Grafana] -. scrape .-> API
  P -. scrape .-> W
```

Exactly one of the three queue stores exists in a run. Object storage is the same for all backends, so it is a constant in the comparison. Workers also queue follow-up jobs (the arrow back to the queue).

## Components

Each worker is its own small server: it takes jobs from the queue and also answers HTTP requests for health checks and metrics.

| Component            | Runs as                                          | What it does                                                                                                                        | Talks to                                  |
| -------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| API server           | Fastify, 1 container                             | Receives uploads, saves them to object storage, queues the first job, answers status requests by reading storage                    | The queue, object storage                 |
| Worker               | Node process, 3+ containers                      | Takes jobs, runs the workload's handler, saves outputs, queues the next jobs; serves `/healthz` and `/metrics`                      | The queue, object storage, mock-extractor |
| Reaper               | A timer inside every worker                      | `pg` only: puts jobs whose lease expired back in the queue. Safe to run in every worker at once because it is a single SQL `UPDATE` | Postgres                                  |
| PostgreSQL           | 1 container                                      | `pg` backend only: the `queue_jobs` table                                                                                           | —                                         |
| Redis                | 1 container                                      | `bullmq` backend only: BullMQ's data                                                                                                | —                                         |
| SQS                  | AWS (ElasticMQ container in tests)               | `sqs` backend only: one queue and one DLQ per job type                                                                              | —                                         |
| Object storage       | AWS S3 in real runs, SeaweedFS locally and in CI | Uploads, outputs and the status markers. Both speak the S3 API, so the code is the same                                             | —                                         |
| mock-extractor       | Fastify, 1 container (same image)                | Stands in for an extraction API: configurable latency, jitter and error rate                                                        | —                                         |
| Load generator       | CLI container, run on demand                     | Runs the workload tiers and saves each run's results as a JSON file in `bench/results/`                                             | API, the queue                            |
| Prometheus + Grafana | 2 containers                                     | Collect every `/metrics` endpoint; show the dashboards                                                                              | All of the above                          |
| Exporters            | postgres-exporter, redis\_exporter, cAdvisor     | Turn Postgres, Redis and per-container CPU/memory stats into Prometheus metrics. Only the active backend's exporter runs            | Postgres, Redis, Docker                   |

Prometheus finds every worker replica through Docker's DNS: the service name `worker` resolves to all replica IPs, so `dns_sd_configs` (type `A`) picks up `--scale worker=N` without config changes. SQS has no exporter; the API samples its queue depth with `GetQueueAttributes` (see [Observability](#observability)).

## Queue abstraction (functional style)

The code is functional TypeScript: no classes. An "interface" is a `type` that is an object of functions, an adapter is a factory function that closes over its dependencies and returns that object, and dependencies are passed as arguments (so tests pass plain fakes). Workers and the API depend only on the `JobQueue` type. One contract test suite runs against all three adapters. The types live in `src/queue/types.ts`.

| Concept                                          | Shape                                                                                                      | Notes                                                                     |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `JobQueue`                                       | `{ enqueue(queue, payload, opts?), consume(queue, handler, opts?), counts(queue), close(), capabilities }` | `consume` returns a `Consumer`                                            |
| `QueueCapabilities`                              | `{ fifo, dedupe, maxDelayMs, preciseLeaseLoss }`                                                           | What the backend guarantees; contract tests and the docs check against it |
| `Consumer`                                       | `{ start(), stop(graceMs) }`                                                                               |                                                                           |
| `JobHandler<P>`                                  | `{ queue, concurrency, handle(ctx, payload), onDead?(ctx, payload, err) }`                                 | A plain object per job type. `onDead` writes the `failed.json` marker     |
| `JobContext`                                     | `{ jobId, attempt, enqueuedAt, signal, heartbeat(), enqueue(queue, payload, opts?) }`                      | `signal` aborts the handler on shutdown or lease loss                     |
| `createPostgresQueue({ pool, leaseMs, ... })`    | returns `JobQueue & { reapExpired() }`                                                                     | Hand-written SQL, no `this`                                               |
| `createBullMqQueue({ connection, leaseMs })`     | returns `JobQueue`                                                                                         | Keeps its `Queue` instances in a closure `Map`                            |
| `createSqsQueue({ client, queueUrls, leaseMs })` | returns `JobQueue`                                                                                         | One SQS queue + DLQ per job type                                          |
| `createWorker({ queue, handlers })`              | returns `{ start(), shutdown(signal) }`                                                                    |                                                                           |
| `createS3Storage(...)`, `createMedia(...)`       | `ObjectStorage` and `Media` are function-object types                                                      | Shared by all workloads / video only                                      |

| Capability         | `pg`             | `bullmq`      | `sqs`                                |
| ------------------ | ---------------- | ------------- | ------------------------------------ |
| `fifo`             | yes (by `id`)    | yes           | no (best-effort order)               |
| `dedupe`           | yes (unique key) | yes (`jobId`) | no                                   |
| `maxDelayMs`       | unlimited        | unlimited     | 15 minutes (`DelaySeconds`)          |
| `preciseLeaseLoss` | yes              | yes           | no (see [SQS adapter](#sqs-adapter)) |

```mermaid
flowchart LR
  W[createWorker] --> Q[JobQueue]
  W --> H[JobHandler objects<br/>from the workloads]
  Q --- PG[createPostgresQueue]
  Q --- BQ[createBullMqQueue]
  Q --- SQ[createSqsQueue]
  H --> S[ObjectStorage]
  H --> M[Media - video]
  H --> X[mock-extractor client - documents]
```

**Upload, then enqueue.** With no app database there is nothing to keep in a transaction with the job, in any backend. The API saves the upload first, then queues the job. If the API crashes between the two steps, the upload is an orphan object with no job: the client got no `202`, retries, and an S3 lifecycle rule deletes orphans after a day. The opposite order would be worse: a job pointing at a file that does not exist.

`noop` and `sleep` handlers exist only for the synthetic tiers. `JobContext.signal` aborts in-flight work on shutdown or lease loss: it kills the ffmpeg child process, or cancels the HTTP call to mock-extractor.

## Storage layout

All app state is objects. Every key is deterministic and written once per job, so a job that runs twice overwrites identical content.

```text
videos/{id}/source                    documents/{id}/source
videos/{id}/probe.json                documents/{id}/extracted.json
videos/{id}/thumbnail.jpg             documents/{id}/failed.json
videos/{id}/renditions/{res}.mp4
videos/{id}/ready.json
videos/{id}/failed.json
```

**Status is derived, not stored.** `GET /videos/:id` checks, in order: `ready.json` → `ready` (with links to the renditions); `failed.json` → `failed`; `probe.json` → `processing`; `source` → `queued`; nothing → `404`. Documents work the same way with `extracted.json` → `ready`, `failed.json` → `failed`, `source` → `pending`. No object is ever updated in place, so there is no read-modify-write race.

**`failed.json`** is written by the handler's `onDead` hook when a job uses up its retries; it holds the job type, attempt count and last error.

## Postgres queue (`pg` backend)

One table, `queue_jobs`, which is the queue itself. It exists only in `pg` runs. The schema is plain SQL files in `src/db/migrations/`, applied in name order by `pnpm db:migrate`.

```mermaid
erDiagram
  queue_jobs {
    bigint id PK
    text job_type "video-probe|video-transcode|doc-extract|noop|sleep|..."
    jsonb payload "e.g. videoId + resolution"
    job_status status "queued|running|dead (completed rows are deleted)"
    smallint attempts
    smallint max_attempts
    timestamptz run_at "not before this time"
    text locked_by "worker holding the lease"
    timestamptz locked_until "lease end"
    text idempotency_key UK
    timestamptz enqueued_at
    timestamptz started_at
    text last_error
  }
```

`job_type` is the kind of job, which BullMQ calls the queue name and SQS a queue; it is not the backend (that is `QUEUE_BACKEND`). There is no priority: every job has the same weight, and jobs that are due are taken in `id` order (FIFO). `run_at` covers both delayed jobs and retry backoff.

### Indexes

```sql
-- The fetch path: FIFO by id; only queued rows are indexed, so the index stays small as rows churn
CREATE INDEX queue_jobs_fetch ON queue_jobs (job_type, id) WHERE status = 'queued';
-- The reaper path
CREATE INDEX queue_jobs_lease ON queue_jobs (locked_until) WHERE status = 'running';
CREATE UNIQUE INDEX queue_jobs_idem ON queue_jobs (idempotency_key) WHERE idempotency_key IS NOT NULL;
-- Queue tables churn fast; vacuum them more often than the default (tune and measure)
ALTER TABLE queue_jobs SET (autovacuum_vacuum_scale_factor = 0.01);
```

### Claim

```sql
WITH next AS (
  SELECT id FROM queue_jobs
  WHERE job_type = $1 AND status = 'queued' AND run_at <= now()
  ORDER BY id
  FOR UPDATE SKIP LOCKED
  LIMIT $2
)
UPDATE queue_jobs j
SET status = 'running', locked_by = $3,
    locked_until = now() + $4 * interval '1 millisecond',
    started_at = now(), attempts = attempts + 1
FROM next WHERE j.id = next.id
RETURNING j.*;
```

- **Heartbeat:** `UPDATE queue_jobs SET locked_until = now() + … WHERE id = $1 AND locked_by = $2`. Zero rows updated means the lease was lost; abort the job.
- **Complete:** `DELETE FROM queue_jobs WHERE id = $1 AND locked_by = $2`. The `locked_by` check stops a worker whose lease expired from completing a job another worker now owns.
- **Fail:** set `status` to `dead` if `attempts >= max_attempts`, else back to `queued` with `run_at = now() + backoff`.
- **Reaper:** the same update for every row `WHERE status = 'running' AND locked_until < now()`.
- **Wake-up:** enqueue runs `pg_notify('jobs', queue)` in the same transaction (delivered on commit). Workers `LISTEN` on a dedicated connection and fall back to polling, so a missed notification only adds delay.

**Future work, `pg-txlock` (not built):** run the same `SELECT … FOR UPDATE SKIP LOCKED LIMIT 1` inside `BEGIN`, keep the transaction open while the job runs, then delete the row and commit. No lease columns or reaper are needed, but each running job holds a database connection.

## BullMQ adapter (`bullmq` backend)

- One BullMQ `Queue` per job type; the idempotency key is passed as `jobId`, so a duplicate is dropped.
- `removeOnComplete: true`, so a finished job's ID can be queued again, as in `pg`.
- `lockDuration` and `stalledInterval` are set to match `LEASE_MS` and the `pg` reaper interval; `attempts` and `backoff` match `max_attempts` and the `pg` backoff.
- Redis runs with AOF `appendfsync always` (see Design rules) so an acknowledged enqueue survives a Redis crash.

## SQS adapter (`sqs` backend)

One Standard queue and one DLQ per job type, named `${SQS_QUEUE_PREFIX}-{job type}` (for example `queuelab-video-transcode`).

- **Claim:** `ReceiveMessage` with long polling (`WaitTimeSeconds = 20`), up to 10 messages, `VisibilityTimeout = LEASE_MS`. Long polling replaces both `LISTEN/NOTIFY` and the polling fallback.
- **Heartbeat:** `ChangeMessageVisibility` pushes the timeout out again.
- **Complete:** `DeleteMessage`.
- **Fail with retries left:** `ChangeMessageVisibility` to the backoff delay; the message comes back when it expires. The attempt number is the message's `ApproximateReceiveCount`.
- **Dead:** on the last attempt the adapter sends the message to the DLQ and deletes it, so `onDead` runs as in the other backends. A redrive policy (`maxReceiveCount = max_attempts`) is the safety net for a job that keeps crashing its worker before it can fail cleanly.
- **Delay:** `DelaySeconds`, at most 15 minutes. Longer delays are not supported (`capabilities.maxDelayMs`).
- **Counts:** `ApproximateNumberOfMessages`, `…NotVisible`, `…Delayed` from `GetQueueAttributes`, plus the DLQ's count for `dead`. They are approximate, which the dashboards note.

**What SQS does not give**, stated in the results rather than hidden:

- No FIFO order and no deduplication (Standard queue); handlers are idempotent, so this costs repeated work, not wrong results.
- No precise lease loss. After the visibility timeout expires and another worker receives the message, the first worker's heartbeat or delete with its old receipt handle can still return success. The first worker may finish the job too; the deterministic output keys make that harmless.
- Releasing a job on shutdown (`ChangeMessageVisibility` to 0) still counts as a receive, so it uses up an attempt.

## Fan-in without double counting

Fan-in means waiting until all 3 renditions are done before marking the video `ready`. With no database there is no counter; the renditions themselves are the state.

Each `video-transcode` job, after uploading its rendition:

1. `PUT videos/{id}/renditions/{res}.mp4`
2. `HEAD` the 3 rendition keys.
3. If all 3 exist, `PUT videos/{id}/ready.json`.

**Why no video gets stuck:** every job does its `PUT` before its check. Whichever check runs last therefore runs after all three `PUT`s, and S3 reads are strongly consistent after a write, so at least one job sees 3 of 3. If two jobs both see 3 of 3, both write the same `ready.json`, which is harmless. A repeat run after a crash does the same. The thumbnail is not part of the fan-in.

## State machines

A job has four states in the `pg` backend; BullMQ's and SQS's states map onto them, which is how the dashboards show all backends with the same labels.

```mermaid
stateDiagram-v2
  [*] --> queued : enqueue (run_at = now or delayed)
  queued --> running : claimed, lease set
  running --> completed : handler succeeded (row deleted)
  running --> queued : error, retries left (run_at = now + backoff)
  running --> queued : lease expired, reaper requeues
  running --> queued : graceful shutdown released it
  running --> dead : attempts = max
  dead --> queued : manual retry
  completed --> [*]
```

| `pg` backend   | BullMQ                            | SQS                        | Notes                                                                                   |
| -------------- | --------------------------------- | -------------------------- | --------------------------------------------------------------------------------------- |
| `queued`       | `waiting`, `delayed`              | visible, delayed           | `delayed` = `run_at` in the future                                                      |
| `running`      | `active`                          | in flight (not visible)    |                                                                                         |
| `completed`    | `completed`                       | deleted                    | Removed on completion in all three (BullMQ needs `removeOnComplete: true`)              |
| `dead`         | `failed` (after the last attempt) | in the DLQ                 | Manual retry: SQS DLQ redrive back to the source queue                                  |
| reaper requeue | stalled-job check                 | visibility timeout expires | BullMQ `lockDuration`/`stalledInterval` and the SQS visibility timeout match `LEASE_MS` |

A video moves through its own states. Each state is the presence of an object, written as jobs finish:

```mermaid
stateDiagram-v2
  [*] --> queued : source saved, probe job queued
  queued --> processing : probe.json written, 4 jobs queued
  processing --> ready : ready.json written (fan-in)
  queued --> failed : probe used up its retries (failed.json)
  processing --> failed : a transcode used up its retries (failed.json)
  ready --> [*]
  failed --> [*]
```

A document is simpler:

```mermaid
stateDiagram-v2
  [*] --> pending : source saved, doc-extract queued
  pending --> ready : extracted.json written
  pending --> failed : doc-extract used up its retries (failed.json)
  ready --> [*]
  failed --> [*]
```

## Sequence diagrams

### 1. Video upload and processing pipeline

The upload goes through the API into object storage in one request. One probe job fans out into one thumbnail job and three transcode jobs, and the client polls for the result. (Uploading straight to storage with a presigned URL is a later improvement: it keeps large files off the API, but adds two extra steps.)

```mermaid
sequenceDiagram
  autonumber
  actor C as Client
  participant API
  participant S3 as Object storage
  participant Q as Queue (pg, BullMQ or SQS)
  participant W as Workers

  C->>API: POST /videos (file upload)
  API->>S3: stream file to videos/:id/source
  Note over API,Q: no transaction in any backend - upload first, then enqueue
  API->>Q: queue video-probe (id video-probe:videoId)
  API-->>C: 202 Accepted + videoId

  Q->>W: a worker takes video-probe
  W->>S3: ffprobe reads the source
  W->>S3: PUT probe.json
  W->>Q: queue video-thumbnail + video-transcode x3

  par 1080p
    Q->>W: a worker takes video-transcode 1080p
    W->>S3: PUT renditions/1080p.mp4, HEAD the 3 renditions
  and 720p
    Q->>W: a worker takes video-transcode 720p
    W->>S3: PUT renditions/720p.mp4, HEAD the 3 renditions
  and 480p
    Q->>W: a worker takes video-transcode 480p
    W->>S3: PUT renditions/480p.mp4, HEAD the 3 renditions
    W->>S3: all 3 exist, PUT ready.json
  and thumbnail
    Q->>W: a worker takes video-thumbnail
    W->>S3: PUT thumbnail.jpg
  end

  loop until status is ready or failed
    C->>API: GET /videos/:id
    API->>S3: HEAD ready.json, failed.json, probe.json
    API-->>C: status + links to the renditions
  end
```

The order inside `par` is not fixed: whichever transcode checks last writes `ready.json`. Each rendition is first encoded to a local temp file, then uploaded. An S3 upload only becomes visible once it is complete, so a repeated job simply overwrites the same file.

### 2. Document processing

```mermaid
sequenceDiagram
  autonumber
  actor C as Client
  participant API
  participant S3 as Object storage
  participant Q as Queue (pg, BullMQ or SQS)
  participant W as Worker
  participant X as mock-extractor

  C->>API: POST /documents (file upload)
  API->>S3: PUT documents/:id/source
  API->>Q: queue doc-extract (id doc-extract:documentId)
  API-->>C: 202 Accepted + documentId
  Q->>W: a worker takes doc-extract
  W->>S3: GET source
  W->>X: POST /extract (waits EXTRACTOR_LATENCY_MS)
  alt extractor answered
    X-->>W: extracted text + metadata
    W->>S3: PUT extracted.json
    W->>Q: complete
  else extractor failed or timed out
    W->>Q: fail, retry after backoff
  end
  C->>API: GET /documents/:id
  API-->>C: pending, ready or failed
```

### 3. Crash recovery

The recovery time this test measures has a different bound per backend: lease length plus the reaper interval in `pg`, `lockDuration` plus `stalledInterval` in BullMQ, the visibility timeout in SQS. Values below are example config, not measurements. The diagram shows `pg`.

```mermaid
sequenceDiagram
  participant W1 as Worker 1
  participant PG as queue_jobs
  participant R as Reaper (any worker)
  participant W2 as Worker 2

  W1->>PG: claim job 42 (locked_until = now + LEASE_MS)
  loop every HEARTBEAT_MS (e.g. 10 s)
    W1->>PG: extend locked_until
  end
  Note over W1: kill -9, no cleanup runs
  loop every REAP_MS
    R->>PG: requeue running rows whose lease expired
  end
  PG-->>R: job 42 back to queued
  W2->>PG: claim job 42 (attempt 2)
  W2->>PG: DELETE job 42 (completed)
  Note over W2,PG: test asserts the job's output exists and the job is gone from the queue
```

In BullMQ the stalled-job check plays the reaper's part; a job that stalls more than `maxStalledCount` times is failed. In SQS nothing runs: the message simply becomes visible again when its timeout expires, and the next `ReceiveMessage` hands it to Worker 2.

### 4. Graceful shutdown

```mermaid
sequenceDiagram
  participant D as Docker
  participant W as Worker
  participant Q as Queue
  participant F as In-flight work (ffmpeg child or HTTP call)

  D->>W: SIGTERM
  W->>W: /readyz returns 503, stop claiming
  alt in-flight jobs finish within SHUTDOWN_GRACE_MS
    W->>Q: complete jobs
  else grace period runs out
    W->>F: abort via AbortSignal
    W->>Q: release jobs to queued
  end
  W->>Q: close connections
  W-->>D: exit 0
```

Releasing does not count an attempt in `pg` and BullMQ. In SQS it does (the release is `ChangeMessageVisibility` to 0, and the next receive raises `ApproximateReceiveCount`), so a worker that is restarted often can push a job toward the DLQ; set `max_attempts` with that in mind.

Two Docker details make this work. Docker sends SIGKILL after `stop_grace_period` (10 s by default), so set it above `SHUTDOWN_GRACE_MS`. And Node must actually receive SIGTERM: use the exec form of `CMD` and `init: true` in Compose.

## Deployment (Docker Compose)

One `compose.yaml` with profiles: `core` (api, worker, seaweedfs, mock-extractor), one per local backend (`pg`: postgres and migrate; `bullmq`: redis; `elasticmq`: a local SQS for development), `obs` (monitoring) and `bench` (load generator). A `pg` run starts with `docker compose --profile core --profile pg --profile obs up --scale worker=3`. An `sqs` run against AWS needs no backend profile. The api and worker use `depends_on` with `required: false`, so they start with whichever backend profile is active.

**Configuration.** Images carry no configuration: `.env` is in `.dockerignore`, and every setting reaches a container through Compose `environment:` when it starts. Compose reads the values from the repo-root `.env` (`--env-file .env`), the same file the app reads locally. Containers use the service name as the host, not `localhost` (which inside a container is the container itself).

| Variable                                                        | Used when      | Notes                                                                             |
| --------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------- |
| `QUEUE_BACKEND`                                                 | always         | `pg`, `bullmq` or `sqs`                                                           |
| `WORKLOADS`                                                     | worker         | Which workloads' handlers to register, e.g. `documents,video`                     |
| `DATABASE_URL`, `POSTGRES_*`                                    | `pg`           | `postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB}`   |
| `REDIS_URL`                                                     | `bullmq`       | `redis://redis:6379`                                                              |
| `AWS_REGION`, `SQS_QUEUE_PREFIX`                                | `sqs`          | Credentials from the AWS SDK default chain (profile or instance role), not `.env` |
| `SQS_ENDPOINT`                                                  | `sqs`, locally | Points the SDK at ElasticMQ; unset for real AWS                                   |
| `S3_BUCKET`, `S3_ENDPOINT`                                      | always         | `S3_ENDPOINT` points at SeaweedFS locally; unset for real S3                      |
| `EXTRACTOR_URL`, `EXTRACTOR_LATENCY_MS`, `EXTRACTOR_ERROR_RATE` | documents      | mock-extractor settings                                                           |
| `LEASE_MS`, `HEARTBEAT_MS`, `REAP_MS`, `SHUTDOWN_GRACE_MS`      | worker         | Shared by all backends so they are configured alike                               |

| Service                                     | Profile   | Image                                        | Replicas      | Host port | Notes                                                                               |
| ------------------------------------------- | --------- | -------------------------------------------- | ------------- | --------- | ----------------------------------------------------------------------------------- |
| api                                         | core      | built from `Dockerfile`, command `api`       | 1             | 3000      | Waits for the active backend and seaweedfs to be healthy                            |
| worker                                      | core      | built from `Dockerfile`, command `worker`    | 3 (`--scale`) | none      | CPU limit per replica; `init: true`; metrics on internal port 9100                  |
| mock-extractor                              | core      | built from `Dockerfile`, command `extractor` | 1             | none      | Latency and error rate from env                                                     |
| seaweedfs                                   | core      | `chrislusf/seaweedfs`                        | 1             | 8333 (S3) | Command `server -s3`; the bucket is created on startup through the S3 API           |
| postgres                                    | pg        | `postgres` (pin the major version)           | 1             | 5432      | Named volume; healthcheck `pg_isready`                                              |
| migrate                                     | pg        | same image as api                            | runs once     | —         | Applies SQL migrations, then exits; api waits for it                                |
| redis                                       | bullmq    | `redis` (pinned)                             | 1             | 6379      | `--appendonly yes --appendfsync always --maxmemory-policy noeviction`; named volume |
| elasticmq                                   | elasticmq | `softwaremill/elasticmq-native`              | 1             | 9324      | Local development only; queues and DLQs created from a mounted config               |
| prometheus                                  | obs       | `prom/prometheus`                            | 1             | 9090      | Config mounted from `infra/prometheus`                                              |
| grafana                                     | obs       | `grafana/grafana`                            | 1             | 3001      | Datasource and dashboards provisioned from `infra/grafana`                          |
| postgres-exporter, redis-exporter, cadvisor | obs       | community images                             | 1 each        | —         | Only the active backend's exporter; cAdvisor always                                 |
| loadgen                                     | bench     | built from `Dockerfile`, command `loadgen`   | runs once     | —         | `docker compose run loadgen --tier documents --backend sqs …`                       |

In AWS, the SQS queues, DLQs and the S3 bucket (with the orphan lifecycle rule) are created by a small script in `infra/aws/` using the AWS CLI, so a run can be set up and torn down repeatably.

**Fair benchmarks**

- SQS and S3 are remote services. A laptop run puts an internet round trip on every `sqs` call but not on `pg` or `bullmq`, so laptop runs are for development only. Published numbers come from one EC2 instance in the same region as the SQS queues and the S3 bucket, with Postgres and Redis in Docker on that instance.
- Give each worker the same `cpus` limit, and pin workers and the queue store to separate cores with `cpuset`, so ffmpeg cannot starve Postgres or Redis.
- Record the host's instance type, CPU, RAM, disk, region and Docker version in every results file.
- Restart Postgres and Redis between runs and purge the SQS queues, so one run's leftovers do not leak into the next.
- Report SQS cost per million jobs next to its numbers; it is part of the comparison.

## Observability

Every metric carries a `backend` label (`pg`, `bullmq`, `sqs`), so one Grafana dashboard with `$backend` and `$workload` variables compares the backends side by side.

| Metric                     | Type      | Labels                  | Emitted by                                   | Answers                                                                          |
| -------------------------- | --------- | ----------------------- | -------------------------------------------- | -------------------------------------------------------------------------------- |
| `jobs_enqueued_total`      | counter   | queue, backend          | api, worker, loadgen                         | Arrival rate                                                                     |
| `job_queue_wait_seconds`   | histogram | queue, backend          | worker                                       | Time from enqueue to claim (p50/p95/p99)                                         |
| `job_duration_seconds`     | histogram | queue, backend, outcome | worker                                       | Handler run time                                                                 |
| `jobs_finished_total`      | counter   | queue, backend, outcome | worker                                       | Throughput; outcome = completed, retried, dead                                   |
| `jobs_in_flight`           | gauge     | queue, backend          | worker                                       | Concurrency actually reached                                                     |
| `queue_depth`              | gauge     | queue, backend, state   | api (sampled every few seconds)              | Backlog; for SQS from `GetQueueAttributes` (approximate)                         |
| `job_recovery_seconds`     | histogram | backend                 | worker                                       | Time from lease expiry, stall or visibility timeout to the next claim            |
| `lease_lost_total`         | counter   | backend                 | worker                                       | Heartbeats that found the job taken (always 0 for SQS, which cannot detect it)   |
| `duplicate_runs_total`     | counter   | queue, backend          | worker                                       | Jobs whose output already existed when they started: the cost of at-least-once   |
| `doc_extract_call_seconds` | histogram | outcome                 | worker                                       | Time spent waiting on mock-extractor                                             |
| `transcode_speed_ratio`    | histogram | resolution              | worker                                       | Video duration ÷ encode time                                                     |
| From exporters             | —         | —                       | postgres-exporter, redis\_exporter, cAdvisor | Connections in use, dead tuples on `queue_jobs`, Redis memory, per-container CPU |

**Histogram buckets per queue.** A no-op job waits well under a millisecond and a transcode runs for minutes, so one bucket set cannot resolve all of them. Use fine buckets (sub-millisecond up to a few seconds) for the synthetic queues, medium ones (100 ms up to 30 s) for `doc-extract`, and coarse ones (seconds up to tens of minutes) for `video-transcode`.

**SQS from CloudWatch.** `ApproximateAgeOfOldestMessage` and the request counts are in CloudWatch; a CloudWatch exporter is optional and only worth adding if the sampled `queue_depth` turns out too coarse.

**Timestamps.** `enqueued_at` is set by the producer and the claim time by the worker. On one host every container reads the same kernel clock, so the difference is valid. For SQS the producer also puts its own timestamp in the message, rather than using SQS's `SentTimestamp`, so all three backends measure wait time the same way. If you ever spread workers across machines, take both timestamps from one clock.

**Dashboards** (JSON in `infra/grafana/dashboards`): _Queue comparison_ (throughput, wait percentiles, in-flight, depth, duplicate runs) ships first. _Infrastructure_ (CPU per container, Postgres connections and dead tuples, Redis memory) follows because the exporters are already running; _Workloads_ (documents and videos per state, end-to-end time, extractor wait, transcode speed) comes with the workloads.

## Testing strategy

The core of the suite is one contract suite run against all three backends (`describe.each(['pg', 'bullmq', 'sqs'])`). If a backend passes it, the benchmark compares like with like. Tests for guarantees a backend does not make (FIFO order, deduplication, delays over 15 minutes) are gated on `capabilities`, so the suite documents the differences instead of hiding them.

| Layer                | Tooling                                                                         | What it proves                                                                                                                                                                                            | When it runs            |
| -------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Unit                 | Vitest                                                                          | Handlers with fake storage, media and extractor; backoff math; fan-in logic; status derivation; config parsing                                                                                            | Every push              |
| Queue contract       | Vitest + Testcontainers (Postgres, Redis, ElasticMQ)                            | Enqueue and claim; delayed jobs; retry then `dead`; `onDead` runs; no job claimed twice with 50 concurrent consumers. Gated: FIFO by `id`, idempotency key drops duplicates                               | Every push              |
| API                  | Fastify `inject`                                                                | Validation, status codes, status derived from storage                                                                                                                                                     | Every push              |
| Workload integration | Vitest + Testcontainers (SeaweedFS, one backend) + mock-extractor + real ffmpeg | A document reaches `ready`; an injected extractor error is retried. A 3-second sample video reaches `ready` with 3 renditions and a thumbnail                                                             | Every push              |
| Failure              | Docker Compose, on `main` or manual                                             | `kill -9` a worker mid-job: the job's output exists and the job leaves the queue, in all three backends. SIGTERM: in-flight job completes or is released. Restart Postgres and Redis mid-run: no job lost | Pushes to main + manual |
| Benchmark smoke      | loadgen with tiny job counts                                                    | The harness still runs end to end (not for numbers)                                                                                                                                                       | Manual                  |

ElasticMQ proves the SQS adapter speaks the SQS API correctly; it does not prove SQS durability, which is AWS's guarantee and is not something we can restart. The SQS crash test (worker `kill -9`) runs against real SQS, manually.

Generate the sample video in the test setup instead of committing binaries:

```bash
ffmpeg -f lavfi -i testsrc=duration=3:size=1280x720:rate=30 -c:v libx264 -pix_fmt yuv420p sample.mp4
```

Testcontainers is used for integration tests so they run the same locally and in CI. GitHub Actions service containers cannot pass a start command, which SeaweedFS needs (`server -s3`).

Publish benchmark numbers from the EC2 setup described under [Fair benchmarks](#deployment-docker-compose), with its hardware listed. GitHub-hosted runners are shared VMs, so their numbers vary from run to run.

## CI/CD (GitHub Actions)

A pull request merges only after lint, types and the test layers pass. There is no production server, so there is no deploy step and images are not published; CI builds the Docker images to prove they build. CI has no AWS credentials: everything SQS-related in CI runs against ElasticMQ.

```mermaid
flowchart LR
  A[push or PR] --> B[lint + typecheck]
  B --> C[unit + API tests]
  B --> D[contract + workload tests<br/>Testcontainers: pg, redis, elasticmq, seaweedfs]
  C --> E[docker build<br/>worker, api, loadgen, extractor]
  D --> E
  E --> F{branch is main?}
  F -- no --> G[PR checks green]
  F -- yes --> H[failure tests<br/>kill -9, SIGTERM]
  M[manual run] --> L[short benchmark<br/>results saved as artifact]
```

| Workflow    | Trigger                                                                 | Jobs                                                                                                                   |
| ----------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`    | push, pull\_request                                                     | Lint, typecheck, tests, image build; on `main` also the failure tests                                                  |
| `bench.yml` | manual (`workflow_dispatch`, inputs: tier, backend `pg`/`bullmq`/`sqs`) | Short benchmark run against local containers (ElasticMQ for `sqs`); uploads raw results as a workflow artifact (later) |

Use a pnpm store cache keyed on the lockfile, `docker/build-push-action` with `cache-from: type=gha` for image layers, and a branch protection rule that requires `ci.yml` to pass.

## Repo layout and build order

A single standard Node package: one `package.json`, one `tsconfig.json`, plain folders under `src/`. Modules stay decoupled by convention (for example `src/queue` never imports from `src/worker` or `src/workloads`), not by separate packages. Entries marked _later_ are created when the build order reaches them.

```text
queue-lab/
├─ src/
│  ├─ queue/            JobQueue types + contract
│  │  ├─ pg/            hand-written adapter, queue_jobs queries
│  │  ├─ bullmq/        BullMQ adapter                                   (milestone 2)
│  │  └─ sqs/           SQS adapter                                      (milestone 3)
│  ├─ db/               createPool, SQL migrations (pg backend only)
│  ├─ lib/              shutdown helper shared by api and worker
│  ├─ config.ts         loadConfig(env), shared by all processes
│  ├─ worker/           createWorker, health + metrics server
│  ├─ workloads/        index.ts registry
│  │  ├─ synthetic/     noop, sleep
│  │  ├─ documents/     doc-extract handler, routes, scenarios           (milestone 6)
│  │  └─ video/         probe, thumbnail, transcode, fan-in              (milestone 7)
│  ├─ storage/          ObjectStorage + S3 client (S3 or SeaweedFS)      (milestone 6)
│  ├─ media/            ffprobe / ffmpeg wrappers                         (milestone 7)
│  ├─ mock-extractor/   the stand-in extraction service                   (milestone 6)
│  ├─ loadgen/          workload tiers, saves results to bench/results/   (milestone 4)
│  └─ api/              app.ts (buildApp: routes) + server.ts (entry, graceful shutdown)
├─ test/                queue contract suite, integration tests
├─ infra/
│  ├─ compose.yaml
│  ├─ aws/              create/delete SQS queues, DLQs, S3 bucket
│  ├─ elasticmq/        local queue config
│  ├─ prometheus/       prometheus.yml
│  └─ grafana/          provisioning + dashboards/*.json
├─ bench/
│  ├─ results/          raw results per run (JSON), committed
│  └─ analysis/         scripts that turn results into the README charts
├─ docs/                this document
├─ .github/workflows/   ci.yml, bench.yml
└─ README.md            results first, then architecture, then how to reproduce
```

Each process (worker, api, loadgen, extractor) is a separate entry file in the same package, for example `node dist/worker/main.js`. Docker images build from the same `Dockerfile` with a different command.

**Build order.** The first three-way comparison exists by milestone 4, before any workload code is written. Milestones 1–6 are the core project and are publishable on their own.

1. `src/queue` with the `pg` adapter, plus the contract suite.
2. The `bullmq` adapter passing the same suite.
3. The `sqs` adapter passing the same suite against ElasticMQ, plus the `infra/aws` script.
4. Worker runtime, `noop` and `sleep` handlers, loadgen tiers 1–2, metrics: first results for all three backends.
5. Crash and shutdown tests, the _Queue comparison_ dashboard, README with charts.
6. Storage, the `documents` workload and mock-extractor: tier 3 (IO-bound), first EC2 run with real SQS and S3.
7. Video pipeline (stretch): probe, thumbnail, transcode, fan-in: tier 4 (CPU-bound), then tier 5 mixing documents and video on the same workers; the _Workloads_ and _Infrastructure_ dashboards.

## Future work

- A database-intensive workload: jobs bulk-import chunks of a large CSV into a separate target Postgres, then a fan-in job builds aggregates. Kept apart from the `pg` queue's instance, with an optional run that shares it to measure contention.
- `pg-txlock`: a fourth backend that holds a transaction open while the job runs (no reaper, one connection per running job).
- SQS FIFO as a variant, to measure what ordering and the 5-minute deduplication cost in throughput.
- S3 conditional writes (`If-None-Match: *`) to make the status markers strictly write-once.
- Presigned uploads straight to object storage.
- Publishing images to a registry, if the project ever gets a deployment target.
