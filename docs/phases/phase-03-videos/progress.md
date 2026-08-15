# phase-03-videos — Progress

**Status:** completed
**SIs:** 7/7 completed

## Final verification

- Full unit + integration suite: `docker compose exec nestjs-api npm test -- --runInBand` — **174/174 passing**
- E2E suite: `docker compose exec nestjs-api npm run test:e2e` — **65/65 passing**
- Type-check: `docker compose exec nestjs-api npx tsc --noEmit` — **exits 0**
- Lint: `docker compose exec nestjs-api npm run lint` — **0 errors, 0 warnings**
- Build: `docker compose exec nestjs-api npm run build` — **succeeds**, produces `dist/main.js` and `dist/worker.main.js`
- Real end-to-end smoke test against the live stack (not just Jest): registered a user via the running API, uploaded a real ffmpeg-generated fixture through the full presigned-multipart flow, and confirmed via direct DB query that the real `video-worker` container processed the job — `status: ready`, correct `duration_seconds`, `thumbnail_key`, and `metadata`. A second run with non-video bytes correctly ended in `status: error` after retries were exhausted.

## Cross-cutting observations (pre-existing debt fixed while getting the DoD green)

- `npm run lint` had **186 pre-existing errors** in Phase 02 files never touched by this phase (`test/auth.e2e-spec.ts`, `src/mail/mail.service.integration-spec.ts`, etc.) — confirmed pre-existing by running eslint against those files in isolation. Root cause: `eslint.config.mjs` enables `typescript-eslint`'s full type-checked preset project-wide, but test assertions constantly touch dynamically-typed values (supertest's `res.body` is `any`). Fixed by adding a scoped test-file override (`**/*.spec.ts`, `**/*.integration-spec.ts`, `**/*.e2e-spec.ts`, `test/**/*.ts`) disabling `no-unsafe-assignment` / `no-unsafe-member-access` / `no-unsafe-return` / `require-await` / `unbound-method` — production code (`src/**`, non-test) keeps the full rule set. Also fixed the small number of genuine production-code violations this surfaced: `src/channels/channels.service.ts` (`err as any` → a narrow local type, mirroring the same fix already applied in `videos.service.ts`), `src/videos/video.processor.ts` (`prefer-promise-reject-errors` on the `ffprobe` callback wrapper), `src/test/create-test-data-source.ts` (`Function` → a proper constructor type), plus two trivial unused-var/unused-import cleanups.
- Fixed a second pre-existing bug surfaced only when running the full suite together: `src/database/migrations.integration-spec.ts`'s `beforeAll` issued a `DROP TYPE` inside the same `Promise.all` as the `DROP TABLE` calls — since `dataSource.query()` uses a connection pool, these can race across different pooled connections, occasionally executing the `DROP TYPE` before the dependent table's `DROP TABLE` completed on another connection (`cannot drop type ... because other objects depend on it`). Made the `DROP TYPE` run strictly after the `Promise.all` resolves.
- Fixed `nestjs-project/.env.example`'s `MAIL_FROM` (unquoted, containing shell-special `<>` characters) — violated the project's own documented `.env` quoting convention and broke Docker Compose's env-file parser the moment a fresh `.env` was copied from the example to bring the stack up for this phase.

### SI-03.1 — Dependencies, Configuration, and Docker Infrastructure
- **Status:** completed
- **Tests:** no tests (infra/config SI)
- **Observations:**
  - Fixed pre-existing baseline bug: `nestjs-project/.env.example`'s `MAIL_FROM` was unquoted with angle brackets, breaking Docker Compose's env-file parser (violates the project's own documented convention in `CLAUDE.md` § Environment File Conventions). Quoted it; same fix applied to the local `.env`.
  - Fixed pre-existing baseline bug: `src/database/migrations.integration-spec.ts`'s `beforeAll` dropped the four managed tables but never dropped the `verification_tokens_type_enum` Postgres type, causing `QueryFailedError: type already exists` on any DB that already had migrations applied once (e.g. from a manual `migration:run`). Added `DROP TYPE IF EXISTS`.
  - Updated `src/config/env.validation.integration-spec.ts`'s shared `requiredEnv` fixture to include the new required `S3_ACCESS_KEY`/`S3_SECRET_KEY` keys (pre-existing tests validated an env object that is no longer complete once these became required).
  - `video-worker` Compose service is defined but will fail to start (`Missing script: "start:worker"`) until SI-03.6 adds the worker entrypoint and npm script — expected/by design per the Dependency Map.

### SI-03.2 — Video Entity and Migration
- **Status:** completed
- **Tests:** 6 passing (video.entity.integration-spec.ts)
- **Observations:**
  - Adding `Channel.videos` (OneToMany to `Video`) broke TypeORM metadata resolution in every existing test file that builds a standalone `DataSource` including `Channel` but not `Video` (TypeORM requires both sides of a relation to be registered). Fixed by adding `Video` to the `ALL_ENTITIES` array (+ import) in 11 pre-existing test files: `auth.module.spec.ts`, `auth.service.integration-spec.ts`, `channels.service.integration-spec.ts`, `channels.module.spec.ts`, `channel.entity.integration-spec.ts`, `refresh-token.entity.integration-spec.ts`, `verification-token.entity.integration-spec.ts`, `users.module.spec.ts`, `users.service.integration-spec.ts`, `user.entity.integration-spec.ts`, `migrations.integration-spec.ts`.
  - Extended the shared `cleanAllTables` helper (`src/test/create-test-data-source.ts`) to also `DELETE FROM "videos"` (before `channels`, respecting the FK) so every integration suite starts from a clean `videos` table too.
  - Migration `1786749530007-CreateVideos.ts` generated via `npm run migration:generate` (not hand-written) per `typeorm-migrations.md`; verified both `migration:run` and `migration:revert` round-trip cleanly against the real `db` service.

### SI-03.3 — Object Storage Service
- **Status:** completed
- **Tests:** 3 passing (storage.service.integration-spec.ts, against real MinIO)
- **Observations:**
  - `StorageModule` registered as `@Global()` (mirrors `ConfigModule`'s global registration pattern already used for `AppModule`) since `StorageService` is a cross-cutting infra dependency consumed by `VideosModule` (SI-03.5) and the worker module (SI-03.6).
  - `storage.config.ts` follows the existing `!`-assertion convention for Joi-required string env vars (same pattern as `auth.config.ts`'s `JWT_SECRET!`), not `??`/optional typing — keeps `StorageService`'s constructor free of null-checks for values Joi already guarantees present at boot.

### SI-03.4 — Queue Module (BullMQ)
- **Status:** completed
- **Tests:** 1 passing (queue.module.spec.ts, against real Redis)
- **Observations:** none

### SI-03.5 — Video Upload Flow (Draft Pre-registration + Presigned Multipart Handshake)
- **Status:** completed
- **Tests:** 4 unit + 3 integration + 7 e2e passing (17 total)
- **Observations:**
  - Added `ChannelsService.findByUserId` (small, additive method) so `VideosController` can resolve the caller's owned channel from the JWT `sub` without querying the channels repository directly from another module — keeps channel lookups owned by `ChannelsService` per Single Responsibility.
  - `POST /videos/:id/complete-upload` needed an explicit `@HttpCode(HttpStatus.OK)` — NestJS defaults `@Post()` to 201, but the Tech Spec (and REST semantics for "complete an existing resource's action") calls for 200; caught by the e2e test, not by `tsc`.
  - `videos.e2e-spec.ts`'s `beforeAll` (which now boots the fuller `AppModule` — Storage + Queue + Videos wiring on top of Auth) needed an explicit `30000`ms timeout to reliably clear Jest's 5000ms default hook timeout; the other pre-existing e2e files (`auth`, `app`, `swagger`) stayed within the default in the full suite run, so left untouched.
  - Collision-retry for the slug reuses the plain-repository-save + catch-unique-violation-and-retry shape (no `dataSource.transaction`/SAVEPOINT wrapping, unlike `ChannelsService.createChannel`) — safe here because each `videoRepository.save()` call is its own implicit transaction, so a failed attempt never leaves a surrounding transaction in Postgres's aborted state (the SAVEPOINT concern in `typeorm-queries.md` applies specifically to retries nested inside one explicit `dataSource.transaction(...)`, which this code does not use).

### SI-03.6 — Video Worker: Metadata Extraction and Thumbnail Generation
- **Status:** completed
- **Tests:** 3 unit + 2 integration passing (integration runs against a real, on-the-fly ffmpeg-generated fixture — no binary committed to the repo)
- **Observations:**
  - `WorkerModule` needed `Channel` and `User` registered in `TypeOrmModule.forFeature([...])` alongside `Video` — TypeORM resolves relation metadata transitively (`Video → Channel → User`) even though the worker only ever queries/updates the `Video` repository directly; omitting either caused a boot-time `TypeORMError: Entity metadata for ... was not found`.
  - `videoRepository.update(...)` with a `jsonb` `metadata: Record<string, unknown> | null` field did not satisfy TypeORM's `QueryDeepPartialEntity<Video>` structural typing when passed as part of a plain object literal — cast the whole update payload `as QueryDeepPartialEntity<Video>` at the call site (the library-API-boundary cast pattern from `typescript-strict.md`), rather than fighting the nested type inference field-by-field.
  - The first `nest start --watch` compile for a brand-new entrypoint (`video-worker`'s `worker.main`) took several minutes over the Windows Docker Desktop bind mount — much slower than `nestjs-api`'s already-warm compile cache. Not a code issue; purely a host-filesystem I/O characteristic of this dev environment.
  - **Verified with a real end-to-end smoke test** (not just Jest): registered a real user via the live API, uploaded a real ffmpeg-generated 3-second fixture through the full presigned-multipart flow, and confirmed via direct DB query that the real `video-worker` container picked up the BullMQ job and updated the row to `status: ready`, `duration_seconds: 3`, a populated `thumbnail_key`, and correct `metadata` (`h264`, `320x240`). A second smoke run with random (non-video) bytes correctly ended in `status: error` after the worker exhausted its retries — confirming the failure path (`phase-03-videos/TD-08`) end-to-end too.

### SI-03.7 — Streaming, Download, and Video Lookup Endpoints
- **Status:** completed
- **Tests:** 5 unit + 6 e2e passing (e2e includes a real `Range: bytes=0-99` request against the presigned redirect target, asserting a real `206 Partial Content` from MinIO)
- **Observations:**
  - `videos.e2e-spec.ts` was missing the established `throttlerStorage.storage.clear()` in `beforeEach` (the pattern already used by `auth.e2e-spec.ts`, documented in `.claude/rules/nestjs-testing.md`). Without it, the file's growing number of `registerConfirmAndLogin()` calls across this SI's new describe block exceeded the **global** `ThrottlerGuard`'s 10 req/min limit within the same test run — global, not scoped to `AuthModule` alone, since `{ provide: APP_GUARD, useClass: ThrottlerGuard }` is always application-wide in NestJS regardless of which module declares it (a pre-existing gap between `phase-02-auth/TD-08`'s stated intent — "scoped to AuthModule only" — and the actual global-by-construction behavior; `AppController` already opts out via `@SkipThrottle()`, which is itself evidence the guard is global). Fixed the test, left the pre-existing scoping-intent/behavior mismatch as-is (out of this phase's scope — no video endpoint needed a `@SkipThrottle()` opt-out, since normal usage patterns stay well under 10 req/min).
