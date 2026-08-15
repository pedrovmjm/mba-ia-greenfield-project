---
libs:
  "@nestjs/bullmq":
    version: "^11.0.0"
    context7_id: "n/a — Context7 MCP unavailable in this environment; sourced via WebSearch against docs.bullmq.io and npm"
    fetched_at: "2026-08-14T19:45:00-03:00"
  "bullmq":
    version: "^5.x"
    context7_id: "n/a — Context7 MCP unavailable in this environment; sourced via WebSearch against docs.bullmq.io and npm"
    fetched_at: "2026-08-14T19:45:00-03:00"
  "@aws-sdk/client-s3":
    version: "^3.x"
    context7_id: "n/a — Context7 MCP unavailable in this environment; sourced via WebSearch against AWS SDK v3 docs"
    fetched_at: "2026-08-14T19:45:00-03:00"
  "@aws-sdk/lib-storage":
    version: "^3.x"
    context7_id: "n/a — Context7 MCP unavailable in this environment; sourced via WebSearch against AWS SDK v3 docs"
    fetched_at: "2026-08-14T19:45:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.x"
    context7_id: "n/a — Context7 MCP unavailable in this environment; sourced via WebSearch against AWS SDK v3 docs"
    fetched_at: "2026-08-14T19:45:00-03:00"
  "fluent-ffmpeg":
    version: "^2.1.3"
    context7_id: "n/a — Context7 MCP unavailable in this environment; sourced via WebSearch against npm/GitHub"
    fetched_at: "2026-08-14T19:45:00-03:00"
  "@types/fluent-ffmpeg":
    version: "^2.1.x"
    context7_id: "n/a"
    fetched_at: "2026-08-14T19:45:00-03:00"
  "nanoid":
    version: "^3.3.8"
    context7_id: "n/a — Context7 MCP unavailable in this environment; sourced via WebSearch against npm/GitHub"
    fetched_at: "2026-08-14T19:45:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-08-14T19:43:33-03:00"
---

# Library References — Phase 03: Upload e Processamento de Vídeos

> **Context7 MCP was not available in this environment** (`.mcp.json`'s `context7` server is not reachable from this session/tool surface). Per `CLAUDE.md`'s "Library Documentation Lookup" rule, the fallback is `WebSearch`/`WebFetch` against each library's official docs/npm/GitHub, cross-referenced against the installed Node version (`node:25.6.0-slim` — see `nestjs-project/Dockerfile.dev`) and the project's `nodenext`/CommonJS module setup. If Context7 becomes reachable in a later session, re-run this step and replace the `context7_id: "n/a"` placeholders with real Context7 IDs.

## @nestjs/bullmq + bullmq

**Purpose (TD-01):** official NestJS BullMQ integration — background queue for video-processing jobs, Redis-backed.

- `@nestjs/bullmq` is NestJS's first-party BullMQ module (documented at `docs.bullmq.io/guide/nestjs`), providing `BullModule.forRoot({ connection: {...} })` at the root and `BullModule.registerQueue({ name: '...' })` per feature module.
- Producer side: inject `@InjectQueue('video-processing') private readonly queue: Queue` and call `queue.add(jobName, data, opts)`.
- Consumer side (in the worker, TD-04): `@Processor('video-processing') class VideoProcessor extends WorkerHost { async process(job: Job<VideoJobData>) { ... } }`.
- Retry/backoff (TD-08): pass `{ attempts: 3, backoff: { type: 'exponential', delay: 5000 } }` in `queue.add(...)`'s options, or as `defaultJobOptions` on `registerQueue`. A job that exhausts attempts fires the `QueueEvents` `'failed'` event / `WorkerHost`'s `onFailed`, which the video module's failure handler uses to flip the video's status to `error`.
- **Version note:** Bull (the older package) is in maintenance mode; BullMQ is the actively maintained, TypeScript-first successor and the one the official `@nestjs/bullmq` module wraps — do not add the legacy `@nestjs/bull` package.
- **Redis requirement:** needs a `connection: { host, port }` pointing at the `redis` Compose service (never `localhost`, per root `CLAUDE.md`).

## @aws-sdk/client-s3, @aws-sdk/lib-storage, @aws-sdk/s3-request-presigner

**Purpose (TD-02, TD-03, TD-07):** S3-compatible object storage client (MinIO locally, real S3 in production), multipart upload, and presigned URL generation for both upload (PUT) and streaming/download (GET).

- **MinIO compatibility:** construct the client with a custom `endpoint` (MinIO's Compose service, e.g. `http://minio:9000`) and `forcePathStyle: true` — MinIO requires path-style addressing (`http://endpoint/bucket/key`) instead of S3's default virtual-hosted style (`http://bucket.endpoint/key`). Example:
  ```ts
  new S3Client({
    endpoint: config.endpoint,
    forcePathStyle: true,
    region: config.region ?? 'us-east-1',
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
  })
  ```
- **Multipart upload (TD-03):** for the presigned-URL handshake, use `CreateMultipartUploadCommand` → for each part, `getSignedUrl(s3Client, new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }), { expiresIn })` → client PUTs each part directly → `CompleteMultipartUploadCommand` with the collected `{ ETag, PartNumber }[]`. `@aws-sdk/lib-storage`'s `Upload` class is the *server-side* streaming-multipart helper (useful if the worker itself ever needs to write a derived asset back to storage); the presigned-part flow for TD-03 is driven directly through `@aws-sdk/client-s3` commands, not `lib-storage`.
  - **Correction from initial research assumption:** `lib-storage`'s `Upload` class is designed for the *uploading* side to stream a `Buffer`/`Readable`/`Blob` — it is not what generates presigned part URLs for a remote client to PUT into. TD-03's presigned-multipart flow uses `@aws-sdk/client-s3`'s multipart commands + `@aws-sdk/s3-request-presigner` directly. Keep `@aws-sdk/lib-storage` in the dependency set — it is still the right tool if the worker (TD-04) ever needs to stream a generated artifact (e.g., a re-encoded thumbnail) back into storage without buffering it fully in memory.
- **Presigned GET (TD-07):** `getSignedUrl(s3Client, new GetObjectCommand({ Bucket, Key, ResponseContentDisposition }), { expiresIn })`. Pass `ResponseContentDisposition: 'attachment; filename="..."'` for the download endpoint; omit it (or use `inline`) for the streaming endpoint. MinIO/S3 both honor `Range` headers against the object directly — no extra code needed for `206 Partial Content` once the client follows the redirect.
- **Version note:** AWS SDK v3 is modular — install only the client packages actually used (`client-s3`, `lib-storage`, `s3-request-presigner`); do not install the deprecated monolithic `aws-sdk` (v2) package.

## fluent-ffmpeg (+ @types/fluent-ffmpeg)

**Purpose (TD-05):** Node.js wrapper over the `ffmpeg`/`ffprobe` CLI binaries for metadata/duration extraction and thumbnail generation, run inside the worker (TD-04).

- **Docker prerequisite:** `fluent-ffmpeg` does not bundle FFmpeg — the worker's Docker image must install the real binaries via `apt-get install -y ffmpeg` (provides both `ffmpeg` and `ffprobe` on `$PATH`). Without this, every call fails at runtime with `Cannot find ffmpeg`/`Cannot find ffprobe`, not at build/typecheck time.
- **Metadata + duration:**
  ```ts
  import ffmpeg from 'fluent-ffmpeg';
  ffmpeg.ffprobe(filePath, (err, metadata) => {
    const durationSeconds = metadata.format.duration;
    // metadata.streams[0].width / .height / .codec_name, etc.
  });
  ```
  Wrap the callback API in a `Promise` for use in an `async` worker processor (per the project's async/await convention — `.claude/rules/nestjs-common-conventions.md`).
- **Thumbnail generation:**
  ```ts
  ffmpeg(filePath)
    .screenshots({ timestamps: ['10%'], filename: 'thumbnail.jpg', folder: tmpDir, size: '640x360' })
    .on('end', resolve)
    .on('error', reject);
  ```
  The `folder` must exist beforehand (FFmpeg exits silently with no error event otherwise — a documented gotcha). Generate into a local temp dir, then upload the resulting file to storage via TD-02's client.
- **Type-only import:** since the package ships its own type defs are provided by `@types/fluent-ffmpeg` (the library itself is untyped JS), import normally (not `import type`) since the default export (the `ffmpeg()` factory function) is a runtime value.
- **CommonJS/ESM note:** `fluent-ffmpeg` is a CommonJS package; compatible as-is with this project's `nodenext`-resolved CommonJS output (no import friction, unlike `nanoid` below).

## nanoid

**Purpose (TD-06):** short, URL-safe, collision-resistant slug generation for each video's unique public identifier.

- **⚠️ ESM-only gotcha — pin to `^3.3.8`, not latest.** `nanoid` v4 and later (including the current v6.x line) ship as **pure ESM**, which cannot be `require()`-d from a CommonJS module. This project's `nestjs-project/package.json` has no `"type": "module"` field, so TypeScript's `nodenext` module resolution compiles output to **CommonJS** by default (confirmed against `nestjs-project/tsconfig.json` — `"module": "nodenext"` with no per-package ESM opt-in). Importing a pure-ESM `nanoid` from that CommonJS output fails at runtime (`ERR_REQUIRE_ESM`) even though `tsc --noEmit` passes cleanly at build time — exactly the class of failure `CLAUDE.md`'s "Definition of Done" build-vs-runtime gap is meant to catch early. **`nanoid@^3.3.8` is the last major line published as CommonJS-compatible (dual CJS/ESM) and is still maintained for security fixes** — use it instead of the latest major.
- **Usage:**
  ```ts
  import { customAlphabet } from 'nanoid';
  const generateSlug = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 10);
  ```
  A lowercase-alphanumeric custom alphabet (rather than nanoid's default alphabet, which includes `-` and `_`) keeps generated slugs cleanly URL-path-safe without percent-encoding concerns.
- **Collision handling:** per TD-06, wrap slug generation + insert in a retry loop against the `slug` column's unique constraint, mirroring `channels/nickname.util.ts`'s existing collision-retry shape.

Sources consulted (WebSearch, Context7 unavailable):
- [BullMQ — NestJS integration guide](https://docs.bullmq.io/guide/nestjs), [`@nestjs/bullmq` on npm](https://www.npmjs.com/package/@nestjs/bullmq)
- [AWS SDK for JavaScript v3 — S3 migration/considerations guide](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/migrate-s3.html), [`@aws-sdk/lib-storage` usage write-ups (multipart + presigned URL patterns against S3/MinIO)](https://dev.to/magpys/upload-large-files-to-aws-s3-using-multipart-upload-and-presigned-urls-4olo)
- [`fluent-ffmpeg` on npm](https://www.npmjs.com/package/fluent-ffmpeg), [`fluent-ffmpeg/node-fluent-ffmpeg` on GitHub](https://github.com/fluent-ffmpeg/node-fluent-ffmpeg)
- [`nanoid` on npm](https://www.npmjs.com/package/nanoid), [`ai/nanoid` CHANGELOG (ESM-only since v4)](https://github.com/ai/nanoid/blob/main/CHANGELOG.md)
