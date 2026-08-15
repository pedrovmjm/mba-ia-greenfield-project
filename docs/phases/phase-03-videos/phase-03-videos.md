---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-08-14T19:45:13-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-08-14T19:45:06-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-08-14T19:43:33-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the backend for video upload and processing: a `Video` entity linked to `Channel`, a presigned-multipart upload flow that pre-registers a draft and never routes the file's bytes through the API, a BullMQ/Redis background queue consumed by a separate FFmpeg-based worker that extracts duration/metadata and generates a thumbnail, a unique short slug per video, and presigned-redirect streaming/download endpoints — with the status cycle `draft → processing → ready | error` reflected in the database and all new infrastructure (Redis, MinIO, video worker) running via Docker Compose.

---

## Step Implementations

### SI-03.1 — Dependencies, Configuration, and Docker Infrastructure

**Description:** Install all Phase 03 production dependencies, create `storage` and `queue` config namespaces following the `registerAs` pattern from Phase 01, extend the Joi validation schema, and stand up the new Docker Compose infrastructure (Redis, MinIO, `video-worker` service) plus FFmpeg in the Docker image.

**Technical actions:**

- Install production dependencies in nestjs-project: `@nestjs/bullmq@^11.0.0`, `bullmq@^5.x`, `@aws-sdk/client-s3@^3.x`, `@aws-sdk/lib-storage@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`, `fluent-ffmpeg@^2.1.3`, `nanoid@^3.3.8` (pin to `^3.3.8` — v4+ is pure ESM and breaks this project's CommonJS output, per `library-refs.md`)
- Install dev dependency: `@types/fluent-ffmpeg@^2.1.x`
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading `S3_ENDPOINT` (string, default `'http://minio:9000'`), `S3_REGION` (string, default `'us-east-1'`), `S3_ACCESS_KEY` (string, required), `S3_SECRET_KEY` (string, required), `S3_BUCKET` (string, default `'streamtube'`), `S3_FORCE_PATH_STYLE` (boolean, default `true`), `PRESIGNED_URL_TTL_SECONDS` (number, default `900`), `UPLOAD_PART_SIZE_BYTES` (number, default `104857600` — 100MB), `MAX_UPLOAD_SIZE_BYTES` (number, default `10737418240` — 10GB)
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading `REDIS_HOST` (string, default `'redis'`), `REDIS_PORT` (number, default `6379`)
- Update `src/config/env.validation.ts` — add all new environment variables to the Joi schema (`S3_ACCESS_KEY` and `S3_SECRET_KEY` required, others with defaults)
- Update `.env.example` with all new variables and Docker Compose-compatible defaults
- Add `redis` service to `nestjs-project/compose.yaml` — image `redis:7-alpine`, port 6379, healthcheck `redis-cli ping`
- Add `minio` service — image `minio/minio`, command `server /data --console-address ":9001"`, ports 9000 (S3 API) and 9001 (console), env `MINIO_ROOT_USER=streamtube` / `MINIO_ROOT_PASSWORD=streamtube12345`, healthcheck via `curl -f http://localhost:9000/minio/health/live`, named volume for `/data`
- Add `video-worker` service — same `build` context/`Dockerfile.dev` as `nestjs-api`, `command: npm run start:worker`, `depends_on` `db` (service_healthy), `redis` (service_healthy), `minio` (service_healthy), no exposed ports
- Update `Dockerfile.dev` — add `ffmpeg` to the existing `apt install` line (alongside `procps curl`) so both `nestjs-api` and `video-worker` (same image) have `ffmpeg`/`ffprobe` on `$PATH`

**Dependencies:** None

**Acceptance criteria:**

- `docker compose up -d` brings up `db`, `mailpit`, `redis`, `minio`, `nestjs-api`, `video-worker` — all reach a running/healthy state
- `docker compose exec nestjs-api ffmpeg -version` and `docker compose exec nestjs-api ffprobe -version` succeed
- Starting the application without `S3_ACCESS_KEY`/`S3_SECRET_KEY` causes a Joi validation error at bootstrap — the app does not start

---

### SI-03.2 — Video Entity and Migration

**Description:** Create the `Video` entity linked to `Channel` (one-to-many) and the migration creating the `videos` table.

**Technical actions:**

- Create `src/videos/entities/video.entity.ts` — `Video` entity: `id` (uuid, PK), `channel_id` (uuid, not null), `slug` (varchar(10), unique, not null), `title` (varchar(255), not null), `status` (enum `draft | processing | ready | error`, not null, default `'draft'`), `mime_type` (varchar(100), not null), `file_size_bytes` (bigint, not null), `source_key` (varchar(500), nullable), `thumbnail_key` (varchar(500), nullable), `duration_seconds` (integer, nullable), `metadata` (jsonb, nullable), `processing_error` (text, nullable), `upload_id` (varchar(255), nullable), `created_at` (timestamptz), `updated_at` (timestamptz); `@ManyToOne(() => Channel) @JoinColumn({ name: 'channel_id' }) channel: Channel`
- Add the inverse relation to `src/channels/entities/channel.entity.ts` — `@OneToMany(() => Video, (video) => video.channel) videos: Video[]`
- Generate the migration via TypeORM CLI: `src/database/migrations/<timestamp>-CreateVideos.ts` — creates the `videos` table with all columns above, `FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE NO ACTION ON UPDATE NO ACTION` (matching the existing FK convention in `1775687773260-CreateUsersAndChannels.ts`), unique index on `slug`, index on `channel_id`, index on `status`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | `slug` unique constraint rejects duplicates; `status` defaults to `'draft'`; not-null columns reject nulls; FK to `channels` enforced |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `npm run migration:run` creates the `videos` table; `npm run migration:revert` drops it cleanly (bidirectional)
- Inserting two videos with the same `slug` violates the unique constraint
- Inserting a video with a non-existent `channel_id` violates the FK constraint

---

### SI-03.3 — Object Storage Service

**Description:** Implement `StorageService`, wrapping the AWS SDK v3 S3 client (MinIO-compatible) with bucket bootstrap and the presigned-URL primitives (multipart upload parts + GET) reused by both the upload flow (SI-03.5) and streaming/download (SI-03.7), per `phase-03-videos/TD-02`.

**Technical actions:**

- Create `src/storage/storage.module.ts` — `StorageModule`, `@Global()`, providing `StorageService`
- Create `src/storage/storage.service.ts` — `StorageService`: constructor builds an `S3Client` from `storageConfig` (`endpoint`, `forcePathStyle`, `region`, `credentials: { accessKeyId, secretAccessKey }`); `onModuleInit()` calls `HeadBucketCommand` and, on a not-found error, `CreateBucketCommand` (idempotent bootstrap — no-op on subsequent boots); `buildVideoKey(videoId: string, ext: string): string` → `` `videos/${videoId}/source${ext}` ``; `buildThumbnailKey(videoId: string): string` → `` `videos/${videoId}/thumbnail.jpg` ``; `createMultipartUpload(key: string, mimeType: string): Promise<{ uploadId: string }>` via `CreateMultipartUploadCommand`; `presignUploadPart(key: string, uploadId: string, partNumber: number): Promise<string>` via `getSignedUrl(s3Client, new UploadPartCommand({ Bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }), { expiresIn: ttl })`; `completeMultipartUpload(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void>` via `CompleteMultipartUploadCommand` (maps `parts` to `{ ETag, PartNumber }[]`, sorted by `PartNumber`); `presignGetObject(key: string, opts: { disposition: 'inline' | 'attachment'; filename?: string }): Promise<string>` via `getSignedUrl(s3Client, new GetObjectCommand({ Bucket, Key: key, ResponseContentDisposition: ... }), { expiresIn: ttl })`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.integration-spec.ts` | Integration | bucket bootstrap is idempotent against the real `minio` service; a full multipart round-trip (create → presign part → PUT the part via `fetch` → complete) against real MinIO; the completed object is retrievable via a `presignGetObject` URL |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `StorageService` creates the configured bucket on first boot against the real `minio` Compose service and is a no-op on subsequent boots
- A file uploaded through a presigned PUT URL generated by `presignUploadPart` + completed via `completeMultipartUpload` is byte-identical when fetched through a `presignGetObject` URL

---

### SI-03.4 — Queue Module (BullMQ)

**Description:** Wire the BullMQ root connection and register the `video-processing` queue for producer use across the module tree, per `phase-03-videos/TD-01`.

**Technical actions:**

- Create `src/queue/queue.module.ts` — `QueueModule`: `BullModule.forRootAsync({ imports: [ConfigModule], inject: [queueConfig.KEY], useFactory: (cfg: ConfigType<typeof queueConfig>) => ({ connection: { host: cfg.host, port: cfg.port } }) })`, `BullModule.registerQueue({ name: 'video-processing', defaultJobOptions: { attempts: 3, backoff: { type: 'exponential', delay: 5000 } } })`, exports `BullModule` so `VideosModule` can inject the queue via `@InjectQueue('video-processing')`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/queue/queue.module.spec.ts` | Unit | module compiles — `Test.createTestingModule({ imports: [QueueModule] }).compile()` resolves without DI errors |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- The Nest application boots with `QueueModule` imported and connects to the real `redis` Compose service
- A job added to the `video-processing` queue is visible via `queue.getJobs(['waiting'])`

---

### SI-03.5 — Video Upload Flow (Draft Pre-registration + Presigned Multipart Handshake)

**Description:** Implement `POST /videos` (pre-register the draft, initiate the multipart upload, return per-part presigned URLs) and `POST /videos/:id/complete-upload` (complete the multipart upload and enqueue the processing job), including unique slug generation with collision retry, per `phase-03-videos/TD-03`, `phase-03-videos/TD-06`, and the `draft`/`processing` half of `phase-03-videos/TD-08`.

**Technical actions:**

- Create `src/videos/videos.module.ts` — `VideosModule` importing `TypeOrmModule.forFeature([Video])`, `StorageModule`, `QueueModule`, `ChannelsModule`
- Create `src/videos/slug.util.ts` — `generateVideoSlug(): string` using `customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 10)` from `nanoid`, mirroring the collision-retry shape already established in `channels/nickname.util.ts`
- Create `src/videos/dto/create-video.dto.ts` — `CreateVideoDto`: `title` (`@IsString() @Length(1, 255)`), `filename` (`@IsString() @IsNotEmpty()`), `fileSizeBytes` (`@IsInt() @Min(1) @Max(10737418240)`), `mimeType` (`@IsString() @Matches(/^video\//)`)
- Create `src/videos/dto/complete-upload.dto.ts` — `CompleteUploadDto`: `parts` (`@IsArray() @ArrayMinSize(1) @ValidateNested({ each: true })`, each item `{ partNumber: number, etag: string }`)
- Create `src/videos/videos.service.ts` — `VideosService.createDraft(channelId: string, dto: CreateVideoDto)`: generate a unique slug (retry on unique-constraint violation, same pattern as `nickname.util.ts`), derive the file extension from `mimeType`, build `source_key` via `storageService.buildVideoKey`, call `storageService.createMultipartUpload(sourceKey, dto.mimeType)`, compute `partCount = Math.ceil(dto.fileSizeBytes / UPLOAD_PART_SIZE_BYTES)`, generate one presigned PUT URL per part via `storageService.presignUploadPart`, persist the `Video` row (`status: 'draft'`, `channel_id`, `slug`, `title`, `mime_type`, `file_size_bytes`, `source_key`, `upload_id`), return `{ id, slug, status, uploadId, partSizeBytes, parts: [{ partNumber, url }] }`
- `VideosService.completeUpload(videoId: string, ownerChannelId: string, dto: CompleteUploadDto)`: load the video (throw `VideoNotFoundException` if missing), throw `VideoNotOwnedException` if `video.channel_id !== ownerChannelId`, throw `UploadAlreadyCompletedException` if `video.status !== 'draft'`, call `storageService.completeMultipartUpload(...)` (catch AWS SDK part-mismatch errors and re-throw as `UploadPartMismatchException`), update `status: 'processing'`, clear `upload_id`, save, enqueue `{ videoId }` on the `video-processing` queue, return the updated video
- Create `src/videos/videos.controller.ts` — `VideosController`: `POST /videos` (authenticated — resolves the caller's channel via `ChannelsService`, calls `createDraft`), `POST /videos/:id/complete-upload` (authenticated, calls `completeUpload`)
- Add domain exceptions (following the `common/exceptions/domain.exception.ts` convention from Phase 02) — `VideoNotFoundException` (404, `VIDEO_NOT_FOUND`), `VideoNotOwnedException` (403, `VIDEO_NOT_OWNED`), `UploadAlreadyCompletedException` (409, `UPLOAD_ALREADY_COMPLETED`), `UploadPartMismatchException` (400, `UPLOAD_PART_MISMATCH`) — mapped by the existing `DomainExceptionFilter`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/slug.util.spec.ts` | Unit | generated slugs have the expected length and alphabet |
| `src/videos/videos.service.spec.ts` | Unit | `completeUpload` branch logic: not-found, not-owned, already-completed (mocked repo + storage) |
| `src/videos/videos.service.integration-spec.ts` | Integration | `createDraft` persists a draft row and initiates a real MinIO multipart upload; `completeUpload` against a real multipart session transitions status to `processing` and enqueues a real BullMQ job |
| `test/videos.e2e-spec.ts` | E2E | `POST /videos` 201 with a `parts` array, 401 without auth, 400 on invalid body or oversized `fileSizeBytes`; `POST /videos/:id/complete-upload` 200 transitioning status, 403 for a different owner, 404 for an unknown id |

**Dependencies:** SI-03.2, SI-03.3, SI-03.4

**Acceptance criteria:**

- `POST /videos` with a valid body returns a draft video with a unique `slug` and one presigned PUT URL per computed part
- Uploading every part to its presigned URL and calling `POST /videos/:id/complete-upload` with the collected ETags transitions the video to `processing` and enqueues exactly one job on `video-processing`
- Two videos never receive the same `slug` (collisions retried transparently, never surfaced as an error)
- A user cannot complete the upload of a video belonging to another channel (403 `VIDEO_NOT_OWNED`)

---

### SI-03.6 — Video Worker: Metadata Extraction and Thumbnail Generation

**Description:** Stand up the worker entrypoint (NestJS application context, no HTTP listener) and the BullMQ processor that downloads the source video, extracts duration/metadata via `ffprobe`, generates a thumbnail via `ffmpeg`, uploads the thumbnail to storage, and updates the video's status — per `phase-03-videos/TD-04`, `phase-03-videos/TD-05`, and the `processing → ready | error` half of `phase-03-videos/TD-08`.

**Technical actions:**

- Create `src/worker.module.ts` — `WorkerModule` importing `ConfigModule` (same setup as `AppModule`), `TypeOrmModule.forRootAsync` (same factory as `AppModule`), `StorageModule`, `QueueModule`, `TypeOrmModule.forFeature([Video])`
- Create `src/worker.main.ts` — `bootstrap()`: `await NestFactory.createApplicationContext(WorkerModule)` (no `app.listen(...)` — this process never opens an HTTP port)
- Create `src/videos/video.processor.ts` — `VideoProcessor extends WorkerHost`, `@Processor('video-processing')`: `process(job: Job<{ videoId: string }>)` — loads the video, downloads the source object from storage into a local temp dir (`fs.mkdtemp(path.join(os.tmpdir(), 'streamtube-'))`), runs `ffmpeg.ffprobe(...)` to extract `duration_seconds` (`metadata.format.duration`) and `metadata` (codec, width, height, bitrate from `metadata.streams[0]`), runs `ffmpeg(filePath).screenshots({ timestamps: ['10%'], filename: 'thumbnail.jpg', folder: tmpDir })` to extract one frame (minimum offset 1s if the computed 10% mark is below 1s), uploads the resulting thumbnail file to storage via `storageService.buildThumbnailKey` + a `PutObjectCommand`, updates the video: `status: 'ready'`, `duration_seconds`, `metadata`, `thumbnail_key`; cleans up the temp directory in a `finally` block
- On processing failure (ffprobe/ffmpeg error, storage error): let the error propagate so BullMQ's configured `attempts`/`backoff` (SI-03.4) retries automatically; add an `@OnWorkerEvent('failed')` handler that, only when `job.attemptsMade >= (job.opts.attempts ?? 1)`, updates the video to `status: 'error'` with `processing_error` set to the last error's message
- Add `package.json` scripts: `"start:worker": "nest start --entryFile worker.main --watch"`, `"start:worker:prod": "node dist/worker.main"`
- Update the `video-worker` service's `command` in `compose.yaml` (added in SI-03.1) to `npm run start:worker`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/video.processor.integration-spec.ts` | Integration | processing a job against a real small fixture video (committed `.mp4` under `test/fixtures/`) uploaded to real MinIO extracts the correct duration and produces a thumbnail object in storage; the video's status flips to `ready` |
| `src/videos/video.processor.spec.ts` | Unit | the `failed` event handler flips status to `error` (with `processing_error` populated) only once `attemptsMade` reaches the configured max, not on earlier retries |

**Dependencies:** SI-03.5

**Acceptance criteria:**

- A video that completes upload transitions automatically (no manual trigger) from `processing` to `ready`, with `duration_seconds` and `thumbnail_key` populated
- A video whose source file is not a valid video (e.g. a corrupted fixture) ends in `status: error` with `processing_error` populated, only after the configured retry attempts are exhausted
- The worker runs as its own Docker Compose service/process (`video-worker`), independent of and never blocking the `nestjs-api` container

---

### SI-03.7 — Streaming, Download, and Video Lookup Endpoints

**Description:** Implement `GET /videos/:slug` (metadata + conditional links), `GET /videos/:slug/stream`, and `GET /videos/:slug/download` (redirect to short-lived presigned GET URLs), enforcing the ready-only gate for streaming/download, per `phase-03-videos/TD-07`.

**Technical actions:**

- `VideosService.findBySlug(slug: string)`: load the video by `slug` or throw `VideoNotFoundException`
- `VideosController`: `GET /videos/:slug` (`@Public()`) — returns `{ id, slug, title, status, durationSeconds, createdAt }` plus `streamUrl`/`downloadUrl` (relative API paths — `/videos/:slug/stream`, `/videos/:slug/download`) only when `status === 'ready'`
- `VideosController`: `GET /videos/:slug/stream` (`@Public()`) — loads the video, throws `VideoNotReadyException` if `status !== 'ready'`, calls `storageService.presignGetObject(video.source_key, { disposition: 'inline' })`, sets the `Location` header, responds `302`
- `VideosController`: `GET /videos/:slug/download` (`@Public()`) — same as `stream` but `disposition: 'attachment'`, `filename: `${video.title}${ext}`` derived from `mime_type`
- Add `VideoNotReadyException` (409, `VIDEO_NOT_READY`), mapped by the existing `DomainExceptionFilter`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | `findBySlug` throws `VideoNotFoundException` for an unknown slug (extends the spec file from SI-03.5) |
| `test/videos.e2e-spec.ts` | E2E | `GET /videos/:slug` 200 with/without `streamUrl`/`downloadUrl` depending on status; `GET /videos/:slug/stream` 302 with a `Location` header when `ready`, 409 when not ready, 404 for an unknown slug; `GET /videos/:slug/download` 302 with an attachment-disposition presigned URL |

**Dependencies:** SI-03.6

**Acceptance criteria:**

- Following the `Location` header from `GET /videos/:slug/stream` serves the video bytes directly from storage, honoring `Range` requests with `206 Partial Content` — the API is never in the byte-transfer path
- `GET /videos/:slug/download`'s presigned URL sets `Content-Disposition: attachment`
- Requesting `stream`/`download` for a `draft`/`processing`/`error` video returns `409 VIDEO_NOT_READY`

---

## Technical Specifications

### Data Model

#### Video

| Field | Type | Constraints |
|-------|------|-------------|
| id | uuid | PK, generated |
| channel_id | uuid | FK → channels.id, not null |
| slug | varchar(10) | unique, not null |
| title | varchar(255) | not null |
| status | enum: `draft`, `processing`, `ready`, `error` | not null, default `draft` |
| mime_type | varchar(100) | not null |
| file_size_bytes | bigint | not null |
| source_key | varchar(500) | nullable |
| thumbnail_key | varchar(500) | nullable |
| duration_seconds | integer | nullable |
| metadata | jsonb | nullable |
| processing_error | text | nullable |
| upload_id | varchar(255) | nullable |
| created_at | timestamptz | default now() |
| updated_at | timestamptz | default now() |

**Relations:** `Channel` has many `Video` (one-to-many); `Video` belongs to `Channel`
**Indexes:** unique on `slug`; index on `channel_id`; index on `status`

---

### API Contracts

#### POST /videos (SI-03.5)

**Request headers:**
- Authorization: Bearer {access_token}
- Content-Type: application/json

**Request body:**
- title: string, required — 1 to 255 characters
- filename: string, required
- fileSizeBytes: number, required — 1 to 10737418240 (10GB)
- mimeType: string, required — must match `^video/`

**Response 201:**
- id: string (uuid)
- slug: string
- status: `"draft"`
- uploadId: string
- partSizeBytes: number
- parts: array of `{ partNumber: number, url: string }`

**Error responses:**
- 400 validation error: invalid body, `fileSizeBytes` exceeds 10GB, or `mimeType` is not a video type
- 401 unauthorized: missing/invalid access token

---

#### POST /videos/:id/complete-upload (SI-03.5)

**Request headers:**
- Authorization: Bearer {access_token}
- Content-Type: application/json

**Request body:**
- parts: array of `{ partNumber: number, etag: string }`, required, at least 1 item

**Response 200:**
- id: string (uuid)
- slug: string
- status: `"processing"`

**Error responses:**
- 404 VIDEO_NOT_FOUND: `id` does not match any video
- 403 VIDEO_NOT_OWNED: the authenticated user's channel does not own the video
- 409 UPLOAD_ALREADY_COMPLETED: video is not in `draft` status
- 400 UPLOAD_PART_MISMATCH: submitted parts do not match the storage multipart session
- 401 unauthorized: missing/invalid access token

---

#### GET /videos/:slug (SI-03.7)

**Response 200:**
- id: string (uuid)
- slug: string
- title: string
- status: `draft` | `processing` | `ready` | `error`
- durationSeconds: number | null
- createdAt: string (ISO-8601)
- streamUrl: string — only present when `status === 'ready'`
- downloadUrl: string — only present when `status === 'ready'`

**Error responses:**
- 404 VIDEO_NOT_FOUND: `slug` does not match any video

---

#### GET /videos/:slug/stream (SI-03.7)

**Response 302:** `Location` header set to a short-lived presigned GET URL (inline disposition). No body.

**Error responses:**
- 404 VIDEO_NOT_FOUND: `slug` does not match any video
- 409 VIDEO_NOT_READY: video status is not `ready`

---

#### GET /videos/:slug/download (SI-03.7)

**Response 302:** `Location` header set to a short-lived presigned GET URL (`Content-Disposition: attachment`). No body.

**Error responses:**
- 404 VIDEO_NOT_FOUND: `slug` does not match any video
- 409 VIDEO_NOT_READY: video status is not `ready`

---

### Authorization Matrix

| Endpoint | Anonymous | Authenticated | Owner |
|----------|-----------|----------------|-------|
| POST /videos | ✗ | ✓ | n/a (creates own) |
| POST /videos/:id/complete-upload | ✗ | ✗ | ✓ |
| GET /videos/:slug | ✓ | ✓ | ✓ |
| GET /videos/:slug/stream | ✓ (only when ready) | ✓ | ✓ |
| GET /videos/:slug/download | ✓ (only when ready) | ✓ | ✓ |

---

### Error Catalog

| errorCode | HTTP | Trigger |
|-----------|------|---------|
| VIDEO_NOT_FOUND | 404 | `slug`/`id` does not match any video |
| VIDEO_NOT_OWNED | 403 | authenticated user attempts to complete the upload of a video belonging to another channel |
| VIDEO_NOT_READY | 409 | streaming/download requested before status reaches `ready` |
| UPLOAD_ALREADY_COMPLETED | 409 | `complete-upload` called on a video that is no longer `draft` |
| UPLOAD_PART_MISMATCH | 400 | submitted parts/ETags do not match the storage multipart upload session |

_Error response envelope inherited from `phase-02-auth/TD-07` (Custom Domain Exception Filter — `{ statusCode, error, message }`), established at Phase 02's first HTTP-exposing SI. Phase 03 adds only new domain `errorCode` values, reusing the same envelope shape._

---

### Events/Messages

#### video.process

**Payload:**

```json
{ "videoId": "uuid" }
```

**Producer:** `VideosService.completeUpload` (per `phase-03-videos/TD-03`) — enqueues immediately after `storageService.completeMultipartUpload` succeeds
**Consumer:** `VideoProcessor` (worker, per `phase-03-videos/TD-04` and `phase-03-videos/TD-05`)
**Trigger:** multipart upload completed successfully (video transitions `draft → processing`)
**Delivery semantics:** at-least-once (per `phase-03-videos/TD-01`'s BullMQ/Redis choice), `attempts: 3` with exponential backoff (per `phase-03-videos/TD-08`) — the job is idempotent: reprocessing simply re-runs `ffprobe`/`ffmpeg` and overwrites `duration_seconds`/`metadata`/`thumbnail_key`

---

## Dependency Map

```
SI-03.1 (no deps)
├── SI-03.2
├── SI-03.3
└── SI-03.4

SI-03.2 + SI-03.3 + SI-03.4
└── SI-03.5
    └── SI-03.6
        └── SI-03.7
```

---

## Deliverables

- [ ] Upload de vídeo até 10GB via presigned multipart direto ao storage, sem passar pela API — draft pré-cadastrado ao iniciar o upload
- [ ] Processamento automático (duração + metadata via `ffprobe`, thumbnail via `ffmpeg`) rodando em worker separado, disparado automaticamente após o upload
- [ ] URL única por vídeo (slug `nanoid`, sem conflito — colisão resolvida por retry contra constraint única)
- [ ] Streaming via redirect 302 a URL pré-assinada, com suporte a `Range`/`206 Partial Content` no storage
- [ ] Download do vídeo via redirect 302 com `Content-Disposition: attachment`
- [ ] Ciclo de status refletido no banco: `draft → processing → ready | error`
- [ ] Object storage (MinIO), fila (Redis/BullMQ) e worker de vídeo (`video-worker`) subindo via `docker compose` junto com a stack existente
- [ ] Migration criando a tabela `videos`, vinculada a `channels`
- [ ] Zero erros de compilação TypeScript (`npx tsc --noEmit` sai com código 0)
- [ ] Todos os testes dos SIs passam (`docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] Testes E2E passam (`docker compose exec nestjs-api npm run test:e2e`)
- [ ] Lint passa (`docker compose exec nestjs-api npm run lint`)
