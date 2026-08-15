---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-08-14T19:24:38-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-08-14T19:43:33-03:00"
  docs/phases/phase-01-configuracao-base/context.md: "2026-08-14T19:24:38-03:00"
  docs/phases/phase-02-auth/context.md: "2026-08-14T19:24:38-03:00"
  docs/phases/phase-02-auth-frontend/context.md: "2026-08-14T19:24:38-03:00"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-08-14T19:24:38-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-08-14T19:45:06-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities** (literal, `docs/project-plan.md`):

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** _Not specified in project-plan.md._ (By the challenge's own framing: `next-frontend/` video UI — player, upload screen — is explicitly out of scope for this phase; only the backend API/worker/infra is delivered.)

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/` (backend — video module, storage client, queue, worker, migration).

**Deferred subprojects:** `next-frontend/` — video UI (player, upload screen) deferred; not initialized for video features in this phase.

**Sequencing notes:** Depende de: Fase 01, Fase 02.

**Neighbors (for boundary detection only):**

- **Phase 02:** Fase 02 — Cadastro, Login e Gerenciamento de Conta (Depende de: Fase 01)
- **Phase 04:** Fase 04 — Gerenciamento de Vídeos e Canal (Depende de: Fase 02, Fase 03)

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | phase | Backend | Background Queue Technology | decided | A (BullMQ + Redis via `@nestjs/bullmq`) | @nestjs/bullmq, bullmq |
| phase-03-videos/TD-02 | phase | Backend | Object Storage Client, Bucket & Key Organization | decided | A (AWS SDK v3, single bucket, `videos/{videoId}/...` key prefix) | @aws-sdk/client-s3, @aws-sdk/lib-storage, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-03 | phase | Backend | Upload Strategy for Files up to 10GB | decided | A (Presigned multipart upload, direct client→storage) | — |
| phase-03-videos/TD-04 | phase | Backend | Video Worker Execution Model | decided | A (NestJS application context, same codebase, separate Compose service) | — |
| phase-03-videos/TD-05 | phase | Backend | Video Processing Tooling (Metadata Extraction & Thumbnail Generation) | decided | A (`fluent-ffmpeg` + apt-installed FFmpeg in worker image) | fluent-ffmpeg, @types/fluent-ffmpeg |
| phase-03-videos/TD-06 | phase | Backend | Unique Video URL Strategy | decided | A (nanoid slug + unique constraint + collision retry) | nanoid |
| phase-03-videos/TD-07 | phase | Backend | Streaming & Download Delivery Strategy | decided | A (Presigned GET redirect — 302 to storage) | — |
| phase-03-videos/TD-08 | phase | Backend | Video Status Lifecycle & Failure Handling | decided | A (Four states: draft/processing/ready/error, capped BullMQ retries) | — |

_Source files:_

- phase-03-videos — `docs/decisions/technical-decisions-phase-03-videos.md` (scope_type: phase, related_phases: [3])

## Capability Coverage

| Capability (from project-plan.md) | Covered by |
|-----------------------------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-02 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, phase-03-videos/TD-04 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-03 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-03, phase-03-videos/TD-08 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-04, phase-03-videos/TD-05, phase-03-videos/TD-08 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-05 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-06 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-07 |
| Download do vídeo pelo usuário | phase-03-videos/TD-07 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** it is the official NestJS integration (least abstraction friction, consistent with how Phase 02 always picked the official Nest module when one existed — cf. `phase-02-auth/TD-05`), gives retry/backoff/DLQ semantics for free (directly covering the "what happens on processing failure" requirement), and Redis is a proportionate amount of new infrastructure for a single-producer/single-consumer job queue. RabbitMQ's extra power (routing, fan-out) has no current use case; pg-boss avoids a new container but contradicts the architecture diagram's explicit separate Message Queue container and the phase's infra requirements.
**Libraries:** @nestjs/bullmq, bullmq

### phase-03-videos/TD-02

**Recommendation:** the AWS SDK is the portable choice that keeps the MinIO→S3 swap (already promised by the architecture) a config-only change, and `videoId`-prefixed keys inside one bucket give both collision-freedom and a natural lifecycle boundary without adding a second bucket to manage. Depends on **TD-01**'s worker only in that both the API and the worker need this client — no ordering constraint otherwise.
**Libraries:** @aws-sdk/client-s3, @aws-sdk/lib-storage, @aws-sdk/s3-request-presigner

### phase-03-videos/TD-03

**Recommendation:** it is the only option that structurally guarantees the API is never in the data path for the 10GB transfer, which is the literal requirement ("sem travar o sistema", "sem impacto na performance"). It also composes naturally with the draft pre-registration requirement: `POST /videos` creates the `draft` row and hands back the upload plan in the same call. The multi-step handshake is a fair trade-off for a backend-only deliverable whose "client" is test code, not end users typing through a UI.
**Libraries:** —

### phase-03-videos/TD-04

**Recommendation:** reuses every piece of domain knowledge already built (entities, config, storage client, env validation) with no duplication risk, while still satisfying the architecture's requirement of a genuinely separate worker container/process with its own lifecycle, restart policy, and resource profile in `compose.yaml`.
**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** FFmpeg itself is already mandated by the architecture; `fluent-ffmpeg` is the standard, well-documented way to drive it from Node.js for exactly this phase's two needs (duration/metadata via `ffprobe`, thumbnail via a single-frame screenshot), and installing the real package via `apt` avoids the platform-mismatch risk of prebuilt binary npm packages in a Docker-only project.
**Libraries:** fluent-ffmpeg, @types/fluent-ffmpeg

### phase-03-videos/TD-06

**Recommendation:** mirrors the exact pattern already validated in this codebase for the same class of problem (Phase 02's channel nickname generation), keeps URLs short and shareable, and avoids introducing a second (sequential) primary-key scheme alongside the UUID convention already used everywhere else in the schema.
**Libraries:** nanoid

### phase-03-videos/TD-07

**Recommendation:** for the same reason TD-03 rejected proxying uploads through the API: keeping bulk byte transfer off the API process is the whole point of the object-storage architecture, and `302` + presigned URL is the direct continuation of the multipart-upload pattern already adopted, giving one consistent mental model for both directions of the data path.
**Libraries:** —

### phase-03-videos/TD-08

**Recommendation:** it is literally the cycle named in the challenge's own Acceptance Criteria ("rascunho → processando → pronto/erro"), and separating `draft` from `processing` is necessary to keep "upload not finished" distinguishable from "queued for the worker" — both real, different states a client needs to tell apart when deciding whether to keep polling for upload completion vs. wait for processing.
**Libraries:** —

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01

**Recommendation:** Option A (@nestjs/config) — Official, core-team-maintained, guaranteed NestJS 11 compatibility. The `registerAs()` factory pattern solves the TypeORM CLI sharing problem: the factory function can be imported as a plain function by `data-source.ts` while also serving as a DI injection token inside NestJS.
**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** Option A (Joi) — First-class integration with `@nestjs/config` via `validationSchema`, requiring zero custom wiring. Handles string-to-number coercion natively.
**Libraries:** `joi@^17.x`

### phase-01-configuracao-base/TD-03

**Recommendation:** Option B (Namespaced/grouped with registerAs) — The project roadmap explicitly calls for auth, email, and storage in upcoming phases. Namespaced configs provide clear file boundaries per domain, typed injection via `ConfigType<typeof databaseConfig>`.
**Libraries:** —

### phase-01-configuracao-base/TD-04

**Recommendation:** Option A (Shared registerAs factory) — Natural outcome of choosing `@nestjs/config` with `registerAs`. `data-source.ts` imports it, calls `dotenv.config()`, then calls the factory. Zero duplication.
**Libraries:** `dotenv` (transitive via `@nestjs/config`)

### phase-02-auth/TD-06

**Recommendation:** Option A (class-validator + class-transformer) — This is a backend-only project (no shared schemas with frontend). class-validator is the documented NestJS approach, and the project already uses decorators extensively (TypeORM entities, NestJS DI).
**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** Option A (Custom Domain Exception Filter) — Provides machine-readable error codes without the overhead of RFC 9457's URI-based type system. Single-consumer project — a simple `{ statusCode, error, message }` format with domain codes balances clarity and simplicity.
**Libraries:** —

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`. _(from phase 01)_
- Env variables are validated by a Joi schema in `src/config/env.validation.ts`, passed to `ConfigModule.forRoot({ validationSchema, validationOptions: { allowUnknown: true, abortEarly: false } })`. _(from phase 01)_
- Config is injected into modules via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`; the same factory is importable as a plain function for non-DI contexts (e.g., TypeORM CLI). _(from phase 01)_
- `data-source.ts` loads `.env` via `import 'dotenv/config'` at the top, then imports the config factory and calls it as a plain function. _(from phase 01)_
- Database connection parameters are sourced from a single `databaseConfig` factory — never duplicated between `AppModule` and `data-source.ts`. _(from phase 01)_
- `TypeOrmModule.forRootAsync` is used (not `forRoot`), with `imports: [ConfigModule]`, `inject: [databaseConfig.KEY]`, `useFactory` returning options including `autoLoadEntities: true`, `synchronize: false`. _(from phase 01)_
- Domain errors are thrown by services as domain exceptions (not NestJS HTTP exceptions) and mapped to HTTP responses by a custom exception filter with machine-readable error codes. _(from phase 02)_
- Request validation uses `class-validator` + `class-transformer` DTOs with a global `ValidationPipe`. _(from phase 02)_
- Collision-prone derived identifiers (e.g. channel `nickname`) are generated, checked against a unique DB constraint, and regenerated on conflict in a retry loop — see `channels/nickname.util.ts`. _(from phase 02)_

## Inherited Deferred Capabilities

| Capability | Status | Origin phase | Rationale |
|-----------|--------|--------------|-----------|
| Telas de frontend | deferred | phase-01-configuracao-base | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| Telas de cadastro, login, confirmação de conta e recuperação de senha | deferred | phase-02-auth | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| "Confirmação de conta via e-mail com link de ativação" | deferred | phase-02-auth-frontend | UI landing screen de-scoped 2026-05-14; FE confirmation flow picked up by a future phase. BE side unchanged in `phase-02-auth`. |
| "Logout" | deferred | phase-02-auth-frontend | Logout button lives inside authenticated chrome (typically Phase 04). BFF route handler already implemented. |
| "Recuperação de senha (destination screen / set-new-password)" | deferred | phase-02-auth-frontend | `/forgot-password` ships sending the e-mail; the reset-password destination screen is absent from Figma and deferred. |
| "Telas de cadastro, login, confirmação de conta e recuperação de senha" | deferred | phase-02-auth-frontend | Umbrella bullet's full coverage requires the confirmação and reset-password destination screens; both deferred per rows above. |

_(None of the above are relevant to phase-03-videos' backend-only scope — informational only, no action required by this phase.)_

## Non-UI / Deferred Capabilities

_None._

## Testing Requirements

### nestjs-project

_(from `testing-guide-nestjs-project` Skill § 3 — Feature Implementation Checklist)_

| Artifact created | Required tests |
|---|---|
| Entity (`*.entity.ts`) | Integration: constraints, defaults, `select: false` |
| Service with branching + DB | Unit: branch logic (mock repo) + Integration: DB contract |
| Service with DB only (no branching) | Integration: DB contract |
| Service with configured lib (JWT, cache, queue) | Unit: real lib with test config |
| Service with side-effect dep (storage, queue publish) | Integration: real capture/adapter (Docker service) |
| Module with configured imports | Unit: compilation test |
| Controller | E2E only — do NOT write unit tests |
| DTO | E2E: one validation wiring test per endpoint |
| Guard | E2E + Unit if complex internal logic |

**External systems relevant to this phase** (from `references/external-systems.md`):

- **PostgreSQL** — real DB via the Docker `db` service; clean tables with `dataSource.query('DELETE FROM ...')`, never `repository.delete({})`.
- **Object Storage** — guide's pre-existing generic strategy says "local filesystem in dev/tests, S3 in prod, via a `StorageService` abstraction." This phase's TD-02 decision is a real S3-compatible client (AWS SDK v3) against the real `minio` Docker service in every environment, consistent with the root `CLAUDE.md` rule "não simule o que dá para rodar de verdade com a infra do Compose" — `plan-validate`/`plan-build` should reconcile this guide text against TD-02 rather than falling back to a local-filesystem adapter.
- **Message Queue** — guide explicitly anticipates "BullMQ with Redis" as the likely pick (now confirmed by TD-01) and gives a setup/test pattern (`BullModule.forRoot`, asserting jobs enqueued via `getQueueToken`) directly reusable for this phase's integration tests.

### next-frontend

_Deferred subproject — no testing requirements for this phase (video UI out of scope)._
