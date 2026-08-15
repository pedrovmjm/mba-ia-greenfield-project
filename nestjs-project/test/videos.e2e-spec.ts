import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let throttlerStorage: ThrottlerStorageService;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    videoRepository = moduleFixture.get(getRepositoryToken(Video));
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  }, 30000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  let userCounter = 0;
  async function registerConfirmAndLogin(): Promise<string> {
    const email = `video_e2e_${++userCounter}@example.com`;
    const password = 'password123';

    const authService = app.get(AuthService);
    const mailServiceInstance = (authService as any).mailService;
    let capturedToken = '';
    jest
      .spyOn(mailServiceInstance, 'sendConfirmationEmail')
      .mockImplementationOnce(async (_e: string, _n: string, t: string) => {
        capturedToken = t;
      });
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password });

    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: capturedToken });

    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password });

    return res.body.access_token as string;
  }

  describe('POST /videos', () => {
    it('returns 201 with a draft video and presigned upload parts', async () => {
      const token = await registerConfirmAndLogin();

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'My Video',
          filename: 'movie.mp4',
          fileSizeBytes: 1000,
          mimeType: 'video/mp4',
        })
        .expect(201);

      expect(res.body.id).toBeDefined();
      expect(res.body.slug).toHaveLength(10);
      expect(res.body.status).toBe('draft');
      expect(res.body.parts).toHaveLength(1);
    });

    it('returns 401 without an access token', async () => {
      await request(app.getHttpServer())
        .post('/videos')
        .send({
          title: 'My Video',
          filename: 'movie.mp4',
          fileSizeBytes: 1000,
          mimeType: 'video/mp4',
        })
        .expect(401);
    });

    it('returns 400 when fileSizeBytes exceeds 10GB', async () => {
      const token = await registerConfirmAndLogin();

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'Too Big',
          filename: 'movie.mp4',
          fileSizeBytes: 10737418241,
          mimeType: 'video/mp4',
        })
        .expect(400);

      expect(res.body.statusCode).toBe(400);
    });

    it('returns 400 when mimeType is not a video type', async () => {
      const token = await registerConfirmAndLogin();

      await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'Not A Video',
          filename: 'doc.pdf',
          fileSizeBytes: 1000,
          mimeType: 'application/pdf',
        })
        .expect(400);
    });
  });

  describe('POST /videos/:id/complete-upload', () => {
    async function createDraftAndUploadParts(token: string) {
      const draftRes = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'Complete Flow',
          filename: 'movie.mp4',
          fileSizeBytes: 1000,
          mimeType: 'video/mp4',
        });

      const part = draftRes.body.parts[0];
      const putResponse = await fetch(part.url, {
        method: 'PUT',
        body: Buffer.alloc(1000, 'z'),
      });
      const etag = putResponse.headers.get('etag')!;

      return { videoId: draftRes.body.id as string, etag };
    }

    it('returns 200 and transitions status to processing', async () => {
      const token = await registerConfirmAndLogin();
      const { videoId, etag } = await createDraftAndUploadParts(token);

      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/complete-upload`)
        .set('Authorization', `Bearer ${token}`)
        .send({ parts: [{ partNumber: 1, etag }] })
        .expect(200);

      expect(res.body.status).toBe('processing');
    });

    it('returns 404 for an unknown video id', async () => {
      const token = await registerConfirmAndLogin();

      await request(app.getHttpServer())
        .post('/videos/00000000-0000-0000-0000-000000000000/complete-upload')
        .set('Authorization', `Bearer ${token}`)
        .send({ parts: [{ partNumber: 1, etag: 'x' }] })
        .expect(404);
    });

    it('returns 403 when the video belongs to another channel', async () => {
      const tokenA = await registerConfirmAndLogin();
      const { videoId } = await createDraftAndUploadParts(tokenA);

      const tokenB = await registerConfirmAndLogin();
      await request(app.getHttpServer())
        .post(`/videos/${videoId}/complete-upload`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ parts: [{ partNumber: 1, etag: 'anything' }] })
        .expect(403);
    });
  });

  describe('GET /videos/:slug, /stream, /download', () => {
    async function createProcessingVideo(token: string) {
      const draftRes = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'Streaming Video',
          filename: 'movie.mp4',
          fileSizeBytes: 1000,
          mimeType: 'video/mp4',
        });
      const part = draftRes.body.parts[0];
      const putResponse = await fetch(part.url, {
        method: 'PUT',
        body: Buffer.alloc(1000, 'v'),
      });
      const etag = putResponse.headers.get('etag')!;
      await request(app.getHttpServer())
        .post(`/videos/${draftRes.body.id}/complete-upload`)
        .set('Authorization', `Bearer ${token}`)
        .send({ parts: [{ partNumber: 1, etag }] });

      return {
        id: draftRes.body.id as string,
        slug: draftRes.body.slug as string,
      };
    }

    async function markReady(id: string): Promise<void> {
      await videoRepository.update(id, {
        status: VideoStatus.READY,
        duration_seconds: 3,
        thumbnail_key: `videos/${id}/thumbnail.jpg`,
      });
    }

    it('returns 404 for an unknown slug', async () => {
      await request(app.getHttpServer())
        .get('/videos/doesnotexist')
        .expect(404);
    });

    it('omits streamUrl/downloadUrl while the video is processing', async () => {
      const token = await registerConfirmAndLogin();
      const { slug } = await createProcessingVideo(token);

      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}`)
        .expect(200);

      expect(res.body.status).toBe('processing');
      expect(res.body.streamUrl).toBeUndefined();
      expect(res.body.downloadUrl).toBeUndefined();
    });

    it('includes streamUrl/downloadUrl once the video is ready', async () => {
      const token = await registerConfirmAndLogin();
      const { id, slug } = await createProcessingVideo(token);
      await markReady(id);

      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}`)
        .expect(200);

      expect(res.body.streamUrl).toBe(`/videos/${slug}/stream`);
      expect(res.body.downloadUrl).toBe(`/videos/${slug}/download`);
    });

    it('returns 409 VIDEO_NOT_READY for /stream and /download while processing', async () => {
      const token = await registerConfirmAndLogin();
      const { slug } = await createProcessingVideo(token);

      const streamRes = await request(app.getHttpServer())
        .get(`/videos/${slug}/stream`)
        .expect(409);
      expect(streamRes.body.error).toBe('VIDEO_NOT_READY');

      await request(app.getHttpServer())
        .get(`/videos/${slug}/download`)
        .expect(409);
    });

    it('redirects to a working presigned URL for /stream, honoring Range requests', async () => {
      const token = await registerConfirmAndLogin();
      const { id, slug } = await createProcessingVideo(token);
      await markReady(id);

      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}/stream`)
        .expect(302);
      const location = res.headers.location;
      expect(location).toBeTruthy();

      const full = await fetch(location);
      expect(full.status).toBe(200);
      expect((await full.arrayBuffer()).byteLength).toBe(1000);

      const partial = await fetch(location, {
        headers: { Range: 'bytes=0-99' },
      });
      expect(partial.status).toBe(206);
      expect((await partial.arrayBuffer()).byteLength).toBe(100);
    });

    it('redirects to a presigned attachment URL for /download', async () => {
      const token = await registerConfirmAndLogin();
      const { id, slug } = await createProcessingVideo(token);
      await markReady(id);

      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}/download`)
        .expect(302);
      const location = res.headers.location;

      const downloadResponse = await fetch(location);
      expect(downloadResponse.status).toBe(200);
      expect(downloadResponse.headers.get('content-disposition')).toContain(
        'attachment',
      );
    });
  });
});
