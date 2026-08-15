# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000`
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`
- `mailpit` — SMTP capture for local email testing, SMTP `1025`, Web UI `8025`
- `redis` — Redis 7, port `6379` — BullMQ connection backend
- `minio` — MinIO (S3-compatible object storage), API `9000`, console `9001`, credentials `streamtube` / `streamtube12345`
- `video-worker` — background video-processing worker (same image as `nestjs-api`, different entrypoint — see "Videos, Object Storage, Queue & Worker" below); no exposed ports

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Check container logs
docker compose logs nestjs-api
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build

npm test                                 # Unit tests
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (always with --runInBand)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database. They **must** be run with `--runInBand`:

```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `start:worker`, `start:worker:prod`, `test:watch`, and any other persistent process.

The `video-worker` Compose service runs `npm run start:worker` (`nest start --entryFile worker.main --watch`) automatically as its container command — it does not need to be started manually like the API dev server. On Docker Desktop for Windows, the first `nest start --watch` compile of a new entrypoint over the bind-mounted volume can take several minutes; this is a host-filesystem I/O characteristic, not a hang — check `docker compose logs video-worker` for progress (`Found 0 errors. Watching for file changes.` then Nest's startup log confirm it booted).

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

## Videos, Object Storage, Queue & Worker

Phase 03 adds video upload/processing on top of the auth/channels foundation (Phase 02). See `docs/phases/phase-03-videos/phase-03-videos.md` for the full plan and `docs/decisions/technical-decisions-phase-03-videos.md` for the underlying decisions (TD-01 through TD-08).

**Module layout** (`src/videos/`):
- `entities/video.entity.ts` — `Video` (`videos` table): `channel_id` (FK → `channels`), `slug` (unique, 10-char), `title`, `status` (enum `draft | processing | ready | error`), `mime_type`, `file_size_bytes`, `source_key`, `thumbnail_key`, `duration_seconds`, `metadata` (jsonb), `processing_error`, `upload_id`.
- `videos.service.ts` / `videos.controller.ts` — upload handshake, status lookup, streaming/download redirects.
- `slug.util.ts` — unique slug generation (`nanoid`, collision-retry — same shape as `channels/nickname.util.ts`).
- `video.processor.ts` — the BullMQ job consumer (`@Processor('video-processing')`), registered **only** in `WorkerModule` (`src/worker.module.ts`), never in the API's `AppModule` — the worker runs as its own process/container (`video-worker`), not inside `nestjs-api`.

**Supporting modules:**
- `src/storage/` — `StorageService` (`@Global()` `StorageModule`), wraps the AWS SDK v3 S3 client against MinIO (`forcePathStyle: true`). Owns bucket bootstrap, presigned multipart-upload URLs, and presigned GET URLs (streaming/download).
- `src/queue/` — `QueueModule`, BullMQ root connection (Redis) + the `video-processing` queue (`attempts: 3`, exponential backoff).
- `src/worker.module.ts` + `src/worker.main.ts` — the worker's own bootstrap (`NestFactory.createApplicationContext`, no HTTP listener). Registers `Video`, `Channel`, and `User` in `TypeOrmModule.forFeature(...)` — TypeORM needs every entity reachable via a relation (`Video → Channel → User`) registered, even ones the worker never queries directly, or it fails at boot with `Entity metadata for ... was not found`.

**HTTP contract** (`/videos`):
- `POST /videos` (auth required) — pre-registers a draft owned by the caller's channel, initiates an S3 multipart upload, returns one presigned PUT URL per part.
- `POST /videos/:id/complete-upload` (auth + ownership required) — completes the multipart upload, flips status to `processing`, enqueues the `video-processing` job.
- `GET /videos/:slug` (public) — metadata; `streamUrl`/`downloadUrl` appear only once `status: ready`.
- `GET /videos/:slug/stream` / `GET /videos/:slug/download` (public) — `302` redirect to a short-lived presigned GET URL (inline vs. `Content-Disposition: attachment`); MinIO/S3 serves `Range` requests directly (`206 Partial Content`) — the API is never in the byte-transfer path, for upload or playback.

**Status lifecycle:** `draft` (created by `POST /videos`) → `processing` (multipart upload completed, job enqueued) → `ready` (worker extracted duration/metadata via `ffprobe` and generated a thumbnail via `ffmpeg`) | `error` (worker's BullMQ `failed` handler flips status only once `attemptsMade` reaches the configured max — transient failures retry automatically first).

**New environment variables** (`.env.example`): `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_FORCE_PATH_STYLE`, `PRESIGNED_URL_TTL_SECONDS`, `UPLOAD_PART_SIZE_BYTES`, `MAX_UPLOAD_SIZE_BYTES`, `REDIS_HOST`, `REDIS_PORT`.

**FFmpeg:** installed via `apt` in `Dockerfile.dev` (not an npm-bundled binary) — both `nestjs-api` and `video-worker` share the same image, but only the worker actually invokes `ffmpeg`/`ffprobe` (via `fluent-ffmpeg`).

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings. The `no-unsafe-assignment` / `no-unsafe-member-access` / `no-unsafe-return` / `require-await` / `unbound-method` rules from `typescript-eslint`'s type-checked preset are relaxed to `off` **only** for test files (`**/*.spec.ts`, `**/*.integration-spec.ts`, `**/*.e2e-spec.ts`, `test/**/*.ts`) — they exist to protect production code paths, and test assertions routinely touch dynamically-typed values (supertest's `res.body` is `any`, Jest mocks lose method `this`-binding). Production code (`src/**`, excluding test files) is still held to the full type-checked rule set.

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
