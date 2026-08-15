import { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { StorageService } from '../storage/storage.service';
import storageConfig from '../config/storage.config';
import queueConfig from '../config/queue.config';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { UploadAlreadyCompletedException } from '../common/exceptions/domain.exception';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, Video];

describe('VideosService (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let queue: Queue;
  let videosService: VideosService;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);

    storageService = new StorageService(storageConfig());
    await storageService.onModuleInit();

    const qConfig = queueConfig();
    queue = new Queue(VIDEO_PROCESSING_QUEUE, {
      connection: { host: qConfig.host, port: qConfig.port },
    });

    videosService = new VideosService(
      videoRepository,
      storageService,
      queue,
      storageConfig(),
    );
  });

  afterAll(async () => {
    await queue.close();
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await queue.drain(true);
  });

  let counter = 0;
  async function createChannel(): Promise<Channel> {
    const user = await userRepository.save(
      userRepository.create({
        email: `video_svc_${++counter}@example.com`,
        password: 'hashed',
      }),
    );
    return channelRepository.save(
      channelRepository.create({
        name: `Channel ${counter}`,
        nickname: `vchan${counter}`,
        user_id: user.id,
      }),
    );
  }

  describe('createDraft', () => {
    it('persists a draft video and initiates a real MinIO multipart upload', async () => {
      const channel = await createChannel();

      const result = await videosService.createDraft(channel.id, {
        title: 'Integration Video',
        filename: 'movie.mp4',
        fileSizeBytes: 1000,
        mimeType: 'video/mp4',
      });

      expect(result.slug).toHaveLength(10);
      expect(result.status).toBe(VideoStatus.DRAFT);
      expect(result.uploadId).toBeTruthy();
      expect(result.parts).toHaveLength(1);
      expect(result.parts[0].url).toContain(result.uploadId);

      const persisted = await videoRepository.findOneBy({ id: result.id });
      expect(persisted?.channel_id).toBe(channel.id);
      expect(persisted?.source_key).toBeTruthy();
      expect(persisted?.upload_id).toBe(result.uploadId);
    });
  });

  describe('completeUpload', () => {
    it('completes a real multipart session and enqueues a real BullMQ job', async () => {
      const channel = await createChannel();
      const draft = await videosService.createDraft(channel.id, {
        title: 'Complete Me',
        filename: 'movie.mp4',
        fileSizeBytes: 2000,
        mimeType: 'video/mp4',
      });

      const putResponse = await fetch(draft.parts[0].url, {
        method: 'PUT',
        body: Buffer.alloc(2000, 'x'),
      });
      expect(putResponse.status).toBe(200);
      const etag = putResponse.headers.get('etag')!;

      const updated = await videosService.completeUpload(draft.id, channel.id, {
        parts: [{ partNumber: 1, etag }],
      });

      expect(updated.status).toBe(VideoStatus.PROCESSING);
      expect(updated.upload_id).toBeNull();

      const jobs = await queue.getJobs(['waiting', 'active', 'completed']);
      expect(jobs.some((j) => j.data.videoId === draft.id)).toBe(true);
    });

    it('rejects completing an already-processing video', async () => {
      const channel = await createChannel();
      const draft = await videosService.createDraft(channel.id, {
        title: 'Already Done',
        filename: 'movie.mp4',
        fileSizeBytes: 1000,
        mimeType: 'video/mp4',
      });
      const putResponse = await fetch(draft.parts[0].url, {
        method: 'PUT',
        body: Buffer.alloc(1000, 'y'),
      });
      const etag = putResponse.headers.get('etag')!;
      await videosService.completeUpload(draft.id, channel.id, {
        parts: [{ partNumber: 1, etag }],
      });

      await expect(
        videosService.completeUpload(draft.id, channel.id, {
          parts: [{ partNumber: 1, etag }],
        }),
      ).rejects.toThrow(UploadAlreadyCompletedException);
    });
  });
});
