import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

describe('StorageService (integration)', () => {
  let storageService: StorageService;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
      ],
    }).compile();

    storageService = module.get(StorageService);
    await storageService.onModuleInit();
  });

  it('bootstraps the bucket idempotently (safe to call onModuleInit twice)', async () => {
    await expect(storageService.onModuleInit()).resolves.not.toThrow();
  });

  it('uploads a small object directly and retrieves it via a presigned GET URL', async () => {
    const key = `test/${Date.now()}-direct.txt`;
    const content = 'hello streamtube';
    await storageService.putObject(key, Buffer.from(content), 'text/plain');

    const url = await storageService.presignGetObject(key, {
      disposition: 'inline',
    });
    const response = await fetch(url);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toBe(content);
  });

  it('round-trips a multipart upload: create -> presign part -> PUT -> complete -> presigned GET', async () => {
    const videoId = `${Date.now()}`;
    const key = storageService.buildVideoKey(videoId, '.mp4');
    const partContent = Buffer.alloc(5 * 1024 * 1024, 'a'); // 5MB — S3 minimum part size

    const { uploadId } = await storageService.createMultipartUpload(
      key,
      'video/mp4',
    );
    const partUrl = await storageService.presignUploadPart(key, uploadId, 1);

    const putResponse = await fetch(partUrl, {
      method: 'PUT',
      body: partContent,
    });
    expect(putResponse.status).toBe(200);
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    await storageService.completeMultipartUpload(key, uploadId, [
      { partNumber: 1, etag: etag! },
    ]);

    const getUrl = await storageService.presignGetObject(key, {
      disposition: 'attachment',
      filename: 'video.mp4',
    });
    const getResponse = await fetch(getUrl);
    expect(getResponse.status).toBe(200);
    expect(getResponse.headers.get('content-disposition')).toContain(
      'attachment',
    );
    const bytes = await getResponse.arrayBuffer();
    expect(bytes.byteLength).toBe(partContent.byteLength);
  }, 30000);
});
