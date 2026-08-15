---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-08-14
scope_description: "Backend foundation for video upload and processing: object storage usage, background queue technology, worker execution model, upload strategy for files up to 10GB, video processing (metadata + thumbnail), unique URL, streaming and download delivery, and the video status lifecycle."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend that delivers the video module (draft pre-registration, upload handshake, status lifecycle), the object storage integration, the background queue, and the video worker (metadata extraction + thumbnail generation via FFmpeg).
- `next-frontend/` — Out of scope for this phase per the challenge definition ("Este é um desafio de backend... a interface de vídeo não faz parte do escopo desta fase"). No open decision in this document.

---

## TD-01: Background Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** `docs/diagrams/software-arch.mermaid` already models a dedicated `Message Queue` container (`ContainerQueue(queue, "Message Queue", "TBD", ...)`) decoupling the API (producer) from the Video Worker (consumer). The project plan leaves the technology explicitly open ("TBD"). This is the main new piece of infrastructure for the phase and must run for real in `compose.yaml`, be consumed by a real worker, and be exercised by integration tests.

**Options:**

### Option A: BullMQ (Redis-backed) via `@nestjs/bullmq`
- Redis-backed job queue. `@nestjs/bullmq` is NestJS's own first-party integration (built into the NestJS ecosystem, documented on `docs.bullmq.io/guide/nestjs`), providing `@Processor`/`@Queue()` decorators, DI-friendly producers, and typed job payloads. Supports retries with backoff, delayed jobs, concurrency control, and dead-letter handling.
- **Pros:** Official NestJS module — same DI ergonomics as the rest of the codebase (mirrors how `@nestjs/throttler` and `@nestjs-modules/mailer` were adopted in Phase 02). Mature retry/backoff/DLQ primitives map directly onto the "processing failure" requirement. Redis is a single lightweight container to add to `compose.yaml`. Large community, active maintenance, first-class TypeScript.
- **Cons:** Introduces Redis as a new infra dependency (new container, new failure mode to operate). At-least-once delivery — the worker must be idempotent (acceptable here: reprocessing a video job is safe, it just re-runs ffprobe/ffmpeg and overwrites outputs).

### Option B: RabbitMQ via `@nestjs/microservices` (AMQP)
- Nest's built-in microservices transport for RabbitMQ. The API publishes messages to an exchange/queue; the worker is a Nest microservice with `@MessagePattern`/`@EventPattern` consuming from RabbitMQ.
- **Pros:** True message broker with routing (exchanges, dead-letter exchanges, priority queues) — more powerful pub/sub if future phases need broadcast/fan-out. Also has an official Nest module.
- **Cons:** Heavier operationally (Erlang-based broker, more moving parts to configure — vhosts, exchanges, bindings) for a single producer→single consumer job queue with no fan-out requirement in this phase. More boilerplate to get typed job payloads and retry/backoff semantics that BullMQ provides out of the box.

### Option C: pg-boss (PostgreSQL-backed queue)
- Job queue implemented entirely on top of PostgreSQL (`SKIP LOCKED` polling), no new infrastructure service — reuses the existing `db` container.
- **Pros:** Zero new containers — the queue lives in the same PostgreSQL instance already in the stack. Simple mental model (jobs are rows).
- **Cons:** Contradicts the architecture diagram, which models the Message Queue as its own container distinct from the Database — picking Postgres-as-queue collapses that boundary and the acceptance criteria explicitly require "fila, worker e storage subindo via docker compose" as real, separate infrastructure. Polling-based, weaker retry/backoff/observability primitives than BullMQ. Smaller ecosystem for job-queue-specific tooling (dashboards, etc.).

**Recommendation:** **Option A (BullMQ + Redis via `@nestjs/bullmq`)** — it is the official NestJS integration (least abstraction friction, consistent with how Phase 02 always picked the official Nest module when one existed — cf. `phase-02-auth/TD-05`), gives retry/backoff/DLQ semantics for free (directly covering the "what happens on processing failure" requirement), and Redis is a proportionate amount of new infrastructure for a single-producer/single-consumer job queue. RabbitMQ's extra power (routing, fan-out) has no current use case; pg-boss avoids a new container but contradicts the architecture diagram's explicit separate Message Queue container and the phase's infra requirements.

**Decision:** A (BullMQ + Redis via `@nestjs/bullmq`)

**Libraries:** @nestjs/bullmq, bullmq

---

## TD-02: Object Storage Client, Bucket & Key Organization

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The object storage technology itself is not open — the architecture already targets S3-compatible storage (`ContainerDb(storage, "Object Storage", "S3 or MinIO", ...)`), run locally as MinIO in `compose.yaml` and swappable for real S3 in production. What is open is *how* the backend talks to it (client library) and how buckets/keys are organized so that video files, thumbnails, and multiple videos never collide.

**Options:**

### Option A: AWS SDK v3 (`@aws-sdk/client-s3` + `@aws-sdk/lib-storage` + `@aws-sdk/s3-request-presigner`), single bucket with prefixed keys
- Official AWS SDK v3, modular (only the needed clients are installed), S3-API-compatible with MinIO out of the box (custom `endpoint` + `forcePathStyle: true`). `@aws-sdk/lib-storage`'s `Upload` class handles multipart upload with automatic part retries; `@aws-sdk/s3-request-presigner` generates presigned URLs. Single bucket (e.g. `streamtube`) with key convention `videos/{videoId}/source.<ext>` and `videos/{videoId}/thumbnail.jpg`.
- **Pros:** Official, actively maintained SDK — same trust tier as the other official integrations already chosen (`@nestjs/config`, `@nestjs/jwt`). MinIO explicitly documents S3-v3-SDK compatibility via `forcePathStyle`. `videoId`-prefixed keys make collisions structurally impossible (the video's own UUID is already unique) and keep a video's source + thumbnail colocated for easy lifecycle management (delete video → delete prefix). One bucket keeps `compose.yaml`/env config minimal (single `S3_BUCKET` var).
- **Cons:** Modular SDK means importing multiple `@aws-sdk/*` packages instead of one. Path-style addressing (`forcePathStyle: true`) is MinIO-required but not the S3 default — must remember to unset it in production if using virtual-hosted-style buckets there (documented, one boolean).

### Option B: MinIO JS SDK (`minio` package)
- MinIO's own official Node.js client, S3-compatible but with a MinIO-flavored API (`putObject`, `presignedGetObject`, etc.).
- **Pros:** Slightly simpler API surface for MinIO-specific features (bucket notifications, etc.) if ever needed. Official MinIO project.
- **Cons:** Not the standard AWS S3 API surface — swapping to real AWS S3 in production (which the architecture explicitly plans for: "MinIO localmente... trocaria por S3 em produção") would require re-implementing the storage layer against a different client, not just changing an endpoint config. The AWS SDK is the more portable choice precisely because MinIO speaks the S3 protocol.

### Option C: Per-content-type buckets (`videos` bucket + `thumbnails` bucket)
- Same AWS SDK v3 client as Option A, but two buckets instead of one, separating source video files from generated thumbnails.
- **Pros:** Slightly cleaner separation of concerns; different lifecycle/retention policies per bucket become easier later (e.g., different CDN caching rules for thumbnails vs. video sources).
- **Cons:** Two bucket names to provision/configure instead of one, two `S3_*_BUCKET` env vars, no concrete requirement in this phase that demands the separation (no differing retention/CDN policy is in scope yet). Unnecessary configuration surface for the current requirements.

**Recommendation:** **Option A (AWS SDK v3, single bucket with `videos/{videoId}/...` key prefixing)** — the AWS SDK is the portable choice that keeps the MinIO→S3 swap (already promised by the architecture) a config-only change, and `videoId`-prefixed keys inside one bucket give both collision-freedom and a natural lifecycle boundary without adding a second bucket to manage. Depends on **TD-01**'s worker only in that both the API and the worker need this client — no ordering constraint otherwise.

**Decision:** A (AWS SDK v3, single bucket, `videos/{videoId}/...` key prefix)

**Libraries:** @aws-sdk/client-s3, @aws-sdk/lib-storage, @aws-sdk/s3-request-presigner

---

## TD-03: Upload Strategy for Files up to 10GB

**Scope:** Backend

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload"

**Context:** A 10GB file must never be buffered in the NestJS process — neither in memory nor in a way that holds an HTTP request open for the whole transfer, since that would block the single-threaded event loop and starve every other request. Depends on **TD-02** (the storage client that performs or authorizes the transfer).

**Options:**

### Option A: Presigned multipart upload — client uploads directly to storage
- `POST /videos` creates the video row (`status: draft`) and returns a `videoId` plus a set of **presigned PUT URLs**, one per part (generated via `@aws-sdk/s3-request-presigner` against S3's multipart-upload API: `CreateMultipartUpload` → N × presigned `UploadPart` URLs → the client `PUT`s each part directly to MinIO/S3). A final `POST /videos/:id/complete-upload` (carrying each part's ETag) calls `CompleteMultipartUpload` and enqueues the processing job (TD-01/TD-04). The API never sees the file bytes.
- **Pros:** The API's request/response cycle for the actual data transfer is completely bypassed — bytes flow client→storage directly, so a 10GB transfer cannot hold an API worker/thread. Matches the architecture diagram, which already models `Rel(frontend, storage, "Streams", "HTTPS")` as a direct client↔storage relationship. S3 multipart natively supports resuming a failed part without restarting the whole upload. Scales storage bandwidth independently of API instance count.
- **Cons:** Multi-step handshake (init → N part URLs → complete) is more API surface than a single endpoint. The API cannot validate file content (virus scan, format sniffing) before the bytes land in storage — only after, when the worker reads it. Client is responsible for splitting the file into parts and driving the multipart sequence (acceptable here since the deliverable is the API/worker, not a UI — the e2e/integration tests act as that "client").

### Option B: Streaming proxy through the API (Node stream piped into `@aws-sdk/lib-storage` Upload)
- `POST /videos/:id/upload` accepts a `multipart/form-data` (or raw octet-stream) body; NestJS/Express streams the incoming request directly into `@aws-sdk/lib-storage`'s `Upload` (which itself performs S3 multipart under the hood), without buffering the full file in memory or on local disk.
- **Pros:** Single endpoint, simpler client contract — one HTTP call. The API can inspect the stream as it passes through (e.g. compute a hash) before it's fully stored.
- **Cons:** The API process holds the HTTP connection open for the full duration of a 10GB transfer — one slow/large upload occupies an API worker/thread and its network I/O for as long as the transfer takes, directly working against "sem impacto na performance". Node's default body-size limits and reverse-proxy/load-balancer timeout defaults (both commonly capped well under 10GB / long-lived-connection friendly) need non-default overrides to even allow the request through. Any client network interruption mid-upload loses all progress unless a resumability protocol (chunked ranges) is layered on top — which Option A gets for free from S3 multipart.

### Option C: Resumable upload protocol (tus)
- Adopt the [tus](https://tus.io/) open protocol (`@tus/server` for Node) for chunked, resumable uploads through the API, with the tus server itself writing chunks to storage (via a tus S3 store) as they arrive.
- **Pros:** Purpose-built resumability protocol with wide client-library support (relevant if a future phase builds a resumable-upload UI). Handles interrupted connections gracefully by design.
- **Cons:** Introduces a new protocol/dependency whose primary benefit (client-side chunking UX) is not consumable in this phase since no frontend is being built — the "client" for this phase's acceptance tests is integration/e2e code, not a browser. Uploads still flow through the API process (same core drawback as Option B, just chunked), unless paired with an S3 store that itself streams to storage — which reduces to a more complex version of Option B without Option A's benefit of bypassing the API entirely.

**Recommendation:** **Option A (presigned multipart upload, direct client→storage)** — it is the only option that structurally guarantees the API is never in the data path for the 10GB transfer, which is the literal requirement ("sem travar o sistema", "sem impacto na performance"). It also composes naturally with the draft pre-registration requirement: `POST /videos` creates the `draft` row and hands back the upload plan in the same call. The multi-step handshake is a fair trade-off for a backend-only deliverable whose "client" is test code, not end users typing through a UI.

**Decision:** A (Presigned multipart upload, direct client→storage)

**Libraries:** — _(reuses the AWS SDK v3 packages already listed under TD-02)_

---

## TD-04: Video Worker Execution Model

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de processamento em segundo plano (filas)", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** The architecture diagram models the Video Worker as its own container, separate from the API, consuming jobs from the queue (TD-01) and reading/writing storage (TD-02) and the database. How that worker is built and deployed — as its own codebase, or sharing code with `nestjs-project/` — is an open implementation-architecture question with real trade-offs for this monorepo.

**Options:**

### Option A: NestJS standalone application context, same `nestjs-project/` codebase, separate Docker service
- A second entrypoint (e.g. `src/worker.main.ts`) bootstraps a Nest **application context** (`NestFactory.createApplicationContext(WorkerModule)` — no HTTP server) that registers the BullMQ `@Processor` for the video-processing queue. `compose.yaml` gets a `video-worker` service using the *same image* as `nestjs-api` (same `Dockerfile.dev`, same `node_modules`) but a different `command` (e.g. `npm run start:worker`) and no exposed port.
- **Pros:** Zero code duplication — worker reuses the same TypeORM entities, the same `VideosService`/repository, the same storage client provider, and the same config/env validation already built for the API. One `package.json`, one dependency tree, one CI pipeline. Matches how NestJS itself documents hybrid apps/worker processes (application context for non-HTTP entrypoints).
- **Cons:** Worker container ships the whole Nest HTTP-capable dependency graph even though it never opens a port (slightly larger image than a from-scratch worker would need) — acceptable, not a real cost given the shared base image is already built for `nestjs-api`.

### Option B: Separate Node.js project/directory for the worker (own `package.json`)
- A new top-level directory (e.g. `video-worker/`) with its own minimal Node.js project (BullMQ consumer + AWS SDK + `pg`/TypeORM), independently built and containerized.
- **Pros:** Smallest possible worker image (no NestJS framework overhead); fully independent deploy/scale lifecycle.
- **Cons:** Duplicates the `Video` entity/schema knowledge, the storage client configuration, and env validation in a second codebase that must be kept in sync with `nestjs-project/` by hand — directly works against "Continuidade, não retrabalho" and the Single Responsibility/DRY working principles in the root `CLAUDE.md`. No shared migrations story (worker would need its own way to know the schema). For a project of this size, this is premature separation.

### Option C: Worker logic runs inside the API process (BullMQ processor registered in `nestjs-api` itself, no separate container)
- The queue consumer (`@Processor`) is registered in the same Nest module tree as the HTTP API, both running in the `nestjs-api` container/process.
- **Pros:** Simplest possible setup — one service, one container, nothing new in `compose.yaml` beyond Redis.
- **Cons:** Directly contradicts the architecture diagram's explicit separate `Video Worker` container and the phase's acceptance criteria ("fila, worker e storage subindo via docker compose"). CPU-heavy FFmpeg transcoding work would compete with the HTTP event loop for the same process's resources, which is exactly the kind of coupling the background-processing requirement exists to avoid.

**Recommendation:** **Option A (NestJS application context, same codebase, separate Compose service)** — reuses every piece of domain knowledge already built (entities, config, storage client, env validation) with no duplication risk, while still satisfying the architecture's requirement of a genuinely separate worker container/process with its own lifecycle, restart policy, and resource profile in `compose.yaml`.

**Decision:** A (NestJS application context, same codebase, separate Compose service)

**Libraries:** — _(uses `@nestjs/core`'s `NestFactory.createApplicationContext`, already a project dependency)_

---

## TD-05: Video Processing Tooling (Metadata Extraction & Thumbnail Generation)

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The architecture diagram names the worker's technology explicitly: `Container(worker, "Video Worker", "FFmpeg", ...)`. FFmpeg itself is therefore not an open decision — the open question is how the Node.js worker (TD-04) invokes it: a wrapper library vs. raw process spawning, and how the binary gets into the container.

**Options:**

### Option A: `fluent-ffmpeg` wrapper + FFmpeg installed via `apt` in the worker's Docker image
- `fluent-ffmpeg` provides a fluent, Promise/event-friendly API over spawning `ffmpeg`/`ffprobe` child processes (`ffmpeg().input(path).screenshots(...)`, `ffprobe(path, callback)` for metadata/duration). The Docker image (same `Dockerfile.dev`/prod image used by the worker service from TD-04) installs the `ffmpeg` package via `apt-get install -y ffmpeg`, which provides both the `ffmpeg` and `ffprobe` binaries system-wide.
- **Pros:** `fluent-ffmpeg` is the long-standing, widely used Node.js abstraction over FFmpeg CLI invocation (thumbnail extraction and `ffprobe` metadata parsing are both first-class, documented use cases). Installing via `apt` gives a real, up-to-date, architecture-correct FFmpeg binary (no reliance on a bundled prebuilt binary matching the container's OS/CPU arch) and is trivial to add to the existing Debian-slim (`node:25.6.0-slim`) base image.
- **Cons:** Adds a native binary dependency to the Docker build (one extra `apt-get install` layer) — but this cost exists in any option since FFmpeg itself is not optional (mandated by the architecture).

### Option B: Raw `child_process.spawn('ffmpeg', [...])` / `spawn('ffprobe', [...])`, no wrapper library
- Hand-roll the CLI argument arrays and parse `ffprobe -print_format json` stdout directly with `JSON.parse`.
- **Pros:** Zero extra npm dependency — one less package to keep updated. Full, unabstracted control over every FFmpeg flag.
- **Cons:** Reimplements what `fluent-ffmpeg` already does well (argument building, stdout/stderr stream handling, progress/error event parsing) — pure boilerplate with no functional benefit for this phase's needs (duration + basic metadata + one thumbnail frame). More surface for subtle bugs (quoting, buffering large stderr output, process cleanup on error).

### Option C: `ffmpeg-static` / `ffprobe-static` npm packages (prebuilt binaries bundled as npm deps) + `fluent-ffmpeg`
- Same `fluent-ffmpeg` wrapper, but the FFmpeg/ffprobe binaries come from npm packages that bundle prebuilt executables per-platform, instead of an `apt-get install`.
- **Pros:** No Dockerfile change needed — works the moment `npm install` runs, including on developer machines without Docker.
- **Cons:** This project runs everything in Docker by policy (root `CLAUDE.md`: "This project runs entirely in Docker containers"), so the "works without Docker" benefit is moot here. Prebuilt binaries lag behind FFmpeg releases and occasionally mismatch the container's CPU architecture/Linux distro (a recurring maintenance pain reported against these packages), whereas `apt-get install ffmpeg` always matches the target image exactly.

**Recommendation:** **Option A (`fluent-ffmpeg` + `apt`-installed FFmpeg in the worker image)** — FFmpeg itself is already mandated by the architecture; `fluent-ffmpeg` is the standard, well-documented way to drive it from Node.js for exactly this phase's two needs (duration/metadata via `ffprobe`, thumbnail via a single-frame screenshot), and installing the real package via `apt` avoids the platform-mismatch risk of prebuilt binary npm packages in a Docker-only project.

**Decision:** A (`fluent-ffmpeg` + `apt`-installed FFmpeg in the worker image)

**Libraries:** fluent-ffmpeg, @types/fluent-ffmpeg

---

## TD-06: Unique Video URL Strategy

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Every video needs a unique, non-colliding public identifier for its URL. The video's own UUID primary key already satisfies uniqueness structurally, but the phase's wording ("URL única... sem conflito") — read alongside how Phase 02 solved the analogous problem for channel handles (`phase-02-auth/TD-10`: derived value + collision-safe random fallback, enforced by a DB unique constraint) — signals a short, shareable identifier is the intended shape, not the raw UUID.

**Options:**

### Option A: Short random slug (nanoid), unique DB constraint + collision retry
- On draft creation, generate an 8–10 character URL-safe slug via `nanoid()`, store it in a `unique` column (`slug`), and catch a unique-constraint violation by retrying generation (same collision-retry shape already used for channel nicknames in `channels/nickname.util.ts`). The public video URL is `/videos/{slug}`.
- **Pros:** Short, URL-friendly, unguessable-enough identifier (nanoid's default alphabet + 10 chars gives a collision probability low enough that retries are rare in practice, and the DB constraint makes a collision provably impossible in the persisted state). Directly reuses a pattern the codebase already established and tested in Phase 02 (retry-on-collision against a unique column) — "Continuidade, não retrabalho".
- **Cons:** One extra column + one extra unique index vs. just using the primary key. Requires a small retry loop in the creation path (already precedented in `channels/nickname.util.ts`).

### Option B: Use the entity's UUID primary key directly as the URL identifier
- No new column — `/videos/{id}` where `id` is the `uuid` primary key.
- **Pros:** Zero extra implementation — uniqueness is already guaranteed by the primary key. No collision handling needed at all.
- **Cons:** UUIDs (36 chars, hyphenated) are long and not designed to be human-shareable/typeable — every other "unique URL" precedent in the platform (channel `nickname`) chose a short handle over the raw UUID for exactly this reason. Read literally, "URL única, sem conflito" as its own bullet — distinct from and listed after basic video registration — suggests it is meant to be a deliberate, dedicated capability, not simply "the primary key exists."

### Option C: Sequential/incremental public ID (e.g. base62-encoded auto-increment)
- A DB sequence generates a monotonically increasing integer, encoded to a short base62 string for the URL.
- **Pros:** Guaranteed uniqueness with no collision-retry logic at all (sequences never repeat). Slightly shorter than a random slug for the same collision-safety.
- **Cons:** Requires the entity's primary key to expose an integer sequence value (the rest of the schema uses UUID primary keys — `users`, `channels` — introducing a second identifier scheme is inconsistent with the established convention). Sequential IDs leak ordering/volume information (total video count, relative creation order) that a random slug does not.

**Recommendation:** **Option A (nanoid slug + unique constraint + collision retry)** — mirrors the exact pattern already validated in this codebase for the same class of problem (Phase 02's channel nickname generation), keeps URLs short and shareable, and avoids introducing a second (sequential) primary-key scheme alongside the UUID convention already used everywhere else in the schema.

**Decision:** A (nanoid slug + unique constraint + collision retry)

**Libraries:** nanoid

---

## TD-07: Streaming & Download Delivery Strategy

**Scope:** Backend

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Once a video is `ready`, clients need to (a) start playback without downloading the whole file, and (b) download the full file. Depends on **TD-02** (storage client) and **TD-06** (the slug used to address the video in the API). Both requirements point at the same underlying mechanism (byte-range access to the stored object), so this is one decision, not two.

**Options:**

### Option A: API redirects to a short-lived presigned GET URL (storage serves bytes + Range directly)
- `GET /videos/:slug/stream` and `GET /videos/:slug/download` look up the video, verify it is `ready`, and respond `302 Found` with `Location:` set to a presigned GET URL (`getSignedUrl` against `GetObjectCommand`, short TTL e.g. 15 min) for `stream` and one with `ResponseContentDisposition: attachment` for `download`. MinIO/S3 natively honors `Range` headers and returns `206 Partial Content` on the presigned URL — the client's own HTTP stack (video element / curl `-r`) drives the range requests directly against storage.
- **Pros:** Matches the architecture diagram's explicit `Rel(frontend, storage, "Streams", "HTTPS")` relationship — playback bytes never pass through the API process, so a slow/long-lived video playback session costs the API nothing beyond issuing one short redirect. `Range`/`206 Partial Content` behavior is S3/MinIO's own well-tested implementation, not custom code to get right. Same presigned-URL primitive already introduced by TD-03 (upload) — one mental model, reused.
- **Cons:** Two hops (client → API → 302 → storage) instead of one. The presigned URL is time-limited, so a very long idle-then-resume playback session could need the client to re-request `/stream` (acceptable — that is exactly what the redirect endpoint is for).

### Option B: API proxies the bytes, forwarding the `Range` header to storage and relaying `206 Partial Content`
- `GET /videos/:slug/stream` calls `GetObjectCommand` with the incoming request's `Range` header forwarded, and pipes the resulting `Body` stream back to the client with the same `206`/`Content-Range` headers storage returned.
- **Pros:** Single hop, no redirect — client only ever talks to the API. API can enforce fine-grained access control per byte-range request if ever needed.
- **Cons:** Every second of video playback now occupies an API connection/stream for its whole duration — exactly the kind of API-mediated bulk-transfer the upload decision (TD-03) rejected for the same reason ("sem impacto na performance"). Reimplements Range/206 handling by hand (parsing `Range:`, computing `Content-Range:`, handling multi-range requests) instead of relying on storage's already-correct implementation.

**Recommendation:** **Option A (presigned GET redirect)** — for the same reason TD-03 rejected proxying uploads through the API: keeping bulk byte transfer off the API process is the whole point of the object-storage architecture, and `302` + presigned URL is the direct continuation of the multipart-upload pattern already adopted, giving one consistent mental model for both directions of the data path.

**Decision:** A (Presigned GET redirect — 302 to storage)

**Libraries:** — _(reuses the AWS SDK v3 packages already listed under TD-02)_

---

## TD-08: Video Status Lifecycle & Failure Handling

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** The video's status is the contract tying together upload (TD-03), the queue job (TD-01), and the worker (TD-04/TD-05) — every other TD in this document produces or consumes a status transition. It needs one authoritative, explicit definition: which states exist, what triggers each transition, and what happens when processing fails. Depends on TD-01 (BullMQ's own retry/backoff config directly shapes what "failure" means before the video is marked `error`).

**Options:**

### Option A: Four-state lifecycle (`draft → processing → ready | error`), BullMQ retries before terminal `error`
- `draft`: created by `POST /videos` (TD-03), before/during upload. `processing`: set by the worker the moment it picks up the job (after `complete-upload` enqueues it). `ready`: set on successful metadata extraction + thumbnail generation, with `duration`, `metadata`, and `thumbnailKey` populated. `error`: set only after BullMQ exhausts its configured attempts (e.g. 3, exponential backoff) for that job, with a `processingError` text column recording the last failure reason for observability. A video stuck in `draft` (upload never completed) is not currently auto-expired — out of scope for this phase, noted as a follow-up.
- **Pros:** Matches the phase's own vocabulary verbatim ("rascunho → processando → pronto/erro" — literally spelled out in the challenge's Acceptance Criteria). Four states is the minimum needed to answer "can this video be streamed yet?" (only `ready`) without conflating "not yet uploaded" with "upload done, worker hasn't started" — both are genuinely different states an operator/consumer needs to distinguish. BullMQ's built-in retry/backoff means transient failures (e.g. a momentary storage blip) self-heal without ever reaching `error`.
- **Cons:** Four states is one more than the minimal three you'd get by merging `draft` and a pre-processing state — but the merge would make "upload not started/incomplete" indistinguishable from "queued, about to be picked up by the worker", which the pre-registration requirement explicitly needs to keep separate (a `draft` video's upload URLs may still be pending completion; a queued video's are not).

### Option B: Three-state lifecycle (`draft → processing → ready`), errors modeled as a boolean/nullable field instead of a status value
- Same transitions, but failure is `status: processing` + a non-null `processingError` field, rather than a dedicated `error` status.
- **Pros:** One fewer enum value.
- **Cons:** A failed video would report `status: processing` forever (indistinguishable from "still working on it" for any consumer that only reads `status`), forcing every reader to additionally check `processingError` just to know the video is stuck — worse ergonomics than a first-class terminal state, and the phase's Acceptance Criteria literally names `erro` as one of the cycle's states.

### Option C: Retry indefinitely, never reach a terminal `error` state
- BullMQ job retries forever (no `attempts` cap) until it eventually succeeds; no `error` status exists.
- **Pros:** No video is ever "permanently" failed — simplest mental model if every failure is assumed transient.
- **Cons:** A genuinely broken input (corrupted upload, unsupported codec `ffprobe` can't read) retries forever, consuming worker capacity indefinitely and never surfacing to the user that something is wrong — directly contradicts the phase's own requirement that the status cycle include an `erro` outcome.

**Recommendation:** **Option A (four-state lifecycle with capped BullMQ retries before terminal `error`)** — it is literally the cycle named in the challenge's own Acceptance Criteria ("rascunho → processando → pronto/erro"), and separating `draft` from `processing` is necessary to keep "upload not finished" distinguishable from "queued for the worker" — both real, different states a client needs to tell apart when deciding whether to keep polling for upload completion vs. wait for processing.

**Decision:** A (Four states: `draft/processing/ready/error`, capped BullMQ retries before terminal `error`)

**Libraries:** — _(uses `@nestjs/bullmq`'s built-in retry/backoff configuration, already listed under TD-01)_

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|-----------------|--------|
| TD-01 | Backend | Background Queue Technology | BullMQ + Redis (`@nestjs/bullmq`) | A |
| TD-02 | Backend | Object Storage Client & Bucket/Key Organization | AWS SDK v3, single bucket, `videos/{videoId}/...` prefix | A |
| TD-03 | Backend | Upload Strategy for 10GB Files | Presigned multipart upload (direct client→storage) | A |
| TD-04 | Backend | Video Worker Execution Model | Nest application context, same codebase, separate Compose service | A |
| TD-05 | Backend | Video Processing Tooling | `fluent-ffmpeg` + `apt`-installed FFmpeg | A |
| TD-06 | Backend | Unique Video URL Strategy | nanoid slug + unique constraint + collision retry | A |
| TD-07 | Backend | Streaming & Download Delivery Strategy | Presigned GET redirect (302 to storage) | A |
| TD-08 | Backend | Video Status Lifecycle & Failure Handling | Four states (`draft/processing/ready/error`), capped BullMQ retries | A |

---

## Notes for downstream pipeline

- **TD-03 → TD-01/TD-04 ordering:** the `complete-upload` endpoint (TD-03) is the trigger that enqueues the processing job (TD-01), consumed by the worker (TD-04) using the tooling in TD-05. This is the phase's critical path; `/plan-build` should sequence SIs accordingly (storage client → upload handshake → queue/worker skeleton → processing logic → streaming/download).
- **TD-02 and TD-07 share the presigned-URL primitive** (`@aws-sdk/s3-request-presigner`) with TD-03 — one storage-service module should expose both "presigned PUT (upload)" and "presigned GET (stream/download)" helpers rather than duplicating presign logic.
- **TD-06 depends on nothing else and can be implemented first** — the slug generation utility is a near-copy of the existing `channels/nickname.util.ts` collision-retry shape and has no dependency on storage/queue infrastructure.
- **Data model surface implied by the recommendations (informative — the exact schema is `/plan-build`'s Data Model job):** a `videos` table with at least `id (uuid pk)`, `channel_id (uuid fk)`, `slug (varchar, unique)`, `title`, `status (enum: draft|processing|ready|error)`, `source_key`, `thumbnail_key`, `duration_seconds (nullable)`, `metadata (jsonb, nullable)`, `processing_error (text, nullable)`, `created_at`, `updated_at` — following the same column-naming and timestamp conventions as `channels`/`users` (see `.claude/rules/nestjs-entities.md`).
- **New environment variables implied (informative):** `REDIS_HOST`/`REDIS_PORT` (TD-01), `S3_ENDPOINT`/`S3_ACCESS_KEY`/`S3_SECRET_KEY`/`S3_BUCKET`/`S3_REGION`/`S3_FORCE_PATH_STYLE` (TD-02), plus a presigned-URL TTL and a max-upload-size/part-size pair (TD-03) — all to be added to `env.validation.ts` and `.env.example` following the existing Joi-schema convention.
- **New Compose services implied (informative):** `redis` (TD-01), `minio` (TD-02, image `minio/minio`, console + API ports, a bucket-bootstrap step via `mc` or an init container), `video-worker` (TD-04, same image as `nestjs-api`, different `command`, no exposed port, `depends_on: [db, redis, minio]`). The worker image additionally needs `ffmpeg` installed at the Docker layer (TD-05) — this should land in `Dockerfile.dev`'s `apt install` line (shared by both `nestjs-api` and `video-worker` services since they use the same image) rather than a worker-only image, keeping one Dockerfile for the whole backend per existing convention.
- **Testing implication (for `/plan-phase`'s Tests sections, per `testing-guide-nestjs-project`):** TD-01's queue and TD-02's storage client both need real-infrastructure integration tests (per root `CLAUDE.md`: "Infra real, testada... não simule o que dá para rodar de verdade com a infra do Compose") — i.e. integration specs run against the real `redis` and `minio` Compose services, not mocked clients. The worker's FFmpeg processing (TD-05) is realistically exercised with a small fixture video file committed to the repo (or generated on the fly via `ffmpeg`) rather than mocked ffprobe output.

Sources consulted during research:
- `docs/project-plan.md` § Fase 03 — capability bullets and "Pontos de Atenção" (upload, processing, unique URLs, storage, streaming).
- `docs/diagrams/software-arch.mermaid` — C4 container relationships (`api → storage: Uploads`, `api → queue: Publishes job`, `queue → worker: Delivers job`, `worker → storage/db`, `frontend → storage: Streams`) — the load-bearing source for TD-01, TD-03, TD-04, and TD-07's recommendations.
- `docs/decisions/technical-decisions-phase-02-auth.md` (TD-10, nickname/handle generation) — precedent for TD-06's collision-retry pattern.
- `nestjs-project/channels/nickname.util.ts`, `channels/entities/channel.entity.ts` — existing collision-retry implementation and entity conventions reused by TD-06/TD-02's Data Model note.
- `nestjs-project/CLAUDE.md` — Docker-only command policy (informs TD-05's Option A over Option C) and existing test-suffix conventions.
- [BullMQ — NestJS integration guide](https://docs.bullmq.io/guide/nestjs) and [`@nestjs/bullmq` on npm](https://www.npmjs.com/package/@nestjs/bullmq) — confirms official first-party NestJS module status (TD-01).
- [AWS SDK for JavaScript v3 — `@aws-sdk/lib-storage`](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/migrate-s3.html) and community write-ups on multipart + presigned URL uploads to S3/MinIO — confirms the modular-client + `lib-storage`/`s3-request-presigner` pattern (TD-02, TD-03, TD-07).
