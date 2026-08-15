import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { DataSource, Repository } from 'typeorm';
import type { Job } from 'bullmq';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import storageConfig from '../config/storage.config';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { VideoProcessor, VideoProcessingJobData } from './video.processor';

const execFileAsync = promisify(execFile);
const ALL_ENTITIES = [User, Channel, Video];

describe('VideoProcessor (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let processor: VideoProcessor;
  let fixturePath: string;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);

    storageService = new StorageService(storageConfig());
    await storageService.onModuleInit();

    processor = new VideoProcessor(videoRepository, storageService);

    // Generate a tiny, real, valid mp4 fixture on the fly (no binary asset
    // committed to the repo) — 3s of synthetic color-bars at 10fps.
    fixturePath = path.join(
      os.tmpdir(),
      `streamtube-fixture-${Date.now()}.mp4`,
    );
    await execFileAsync('ffmpeg', [
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=3:size=320x240:rate=10',
      '-pix_fmt',
      'yuv420p',
      fixturePath,
    ]);
  }, 30000);

  afterAll(async () => {
    await fs.rm(fixturePath, { force: true });
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;
  async function createProcessingVideo(): Promise<Video> {
    const user = await userRepository.save(
      userRepository.create({
        email: `worker_${++counter}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `Worker Channel ${counter}`,
        nickname: `wchan${counter}`,
        user_id: user.id,
      }),
    );
    const video = await videoRepository.save(
      videoRepository.create({
        channel_id: channel.id,
        slug: `wslug${counter}`,
        title: 'Fixture Video',
        mime_type: 'video/mp4',
        file_size_bytes: '1',
        status: VideoStatus.PROCESSING,
        source_key: storageService.buildVideoKey(`fixture-${counter}`, '.mp4'),
      }),
    );

    const fixtureBuffer = await fs.readFile(fixturePath);
    await storageService.putObject(
      video.source_key!,
      fixtureBuffer,
      'video/mp4',
    );

    return video;
  }

  function buildJob(videoId: string): Job<VideoProcessingJobData> {
    return { data: { videoId } } as unknown as Job<VideoProcessingJobData>;
  }

  it('extracts duration + metadata, generates a thumbnail, and flips status to ready', async () => {
    const video = await createProcessingVideo();

    await processor.process(buildJob(video.id));

    const updated = await videoRepository.findOneByOrFail({ id: video.id });
    expect(updated.status).toBe(VideoStatus.READY);
    expect(updated.duration_seconds).toBeGreaterThanOrEqual(2);
    expect(updated.duration_seconds).toBeLessThanOrEqual(4);
    expect(updated.thumbnail_key).toBe(
      storageService.buildThumbnailKey(video.id),
    );
    expect(updated.metadata).toMatchObject({ codec: expect.any(String) });

    const thumbnailUrl = await storageService.presignGetObject(
      updated.thumbnail_key!,
      { disposition: 'inline' },
    );
    const response = await fetch(thumbnailUrl);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('image');
  }, 30000);

  it('throws when the source object is not a valid video (worker retry/failure path)', async () => {
    const video = await createProcessingVideo();
    // Overwrite the uploaded fixture with garbage bytes.
    await storageService.putObject(
      video.source_key!,
      Buffer.from('not a real video'),
      'video/mp4',
    );

    await expect(processor.process(buildJob(video.id))).rejects.toThrow();
  }, 30000);
});
