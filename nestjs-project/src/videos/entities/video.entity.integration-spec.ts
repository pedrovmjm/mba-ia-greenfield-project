import { DataSource, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { User } from '../../users/entities/user.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { Video, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;
  async function createChannel(): Promise<Channel> {
    const user = await userRepository.save(
      userRepository.create({
        email: `video_user_${++counter}@example.com`,
        password: 'hashed',
      }),
    );
    return channelRepository.save(
      channelRepository.create({
        name: `Channel ${counter}`,
        nickname: `chan${counter}`,
        user_id: user.id,
      }),
    );
  }

  function baseVideo(channelId: string, overrides: Partial<Video> = {}) {
    return videoRepository.create({
      channel_id: channelId,
      slug: `slug${++counter}`,
      title: 'My Video',
      mime_type: 'video/mp4',
      file_size_bytes: '1000',
      ...overrides,
    });
  }

  it('should default status to draft', async () => {
    const channel = await createChannel();
    const video = await videoRepository.save(baseVideo(channel.id));

    expect(video.status).toBe(VideoStatus.DRAFT);
  });

  it('should enforce unique slug constraint', async () => {
    const channel = await createChannel();
    await videoRepository.save(baseVideo(channel.id, { slug: 'dupslug' }));

    await expect(
      videoRepository.save(baseVideo(channel.id, { slug: 'dupslug' })),
    ).rejects.toThrow();
  });

  it('should reject a video with a non-existent channel_id (FK constraint)', async () => {
    await expect(
      videoRepository.save(baseVideo('00000000-0000-0000-0000-000000000000')),
    ).rejects.toThrow();
  });

  it('should reject a null title (not-null constraint)', async () => {
    const channel = await createChannel();
    await expect(
      videoRepository.save(
        baseVideo(channel.id, { title: null as unknown as string }),
      ),
    ).rejects.toThrow();
  });

  it('should load the related channel via the ManyToOne relation', async () => {
    const channel = await createChannel();
    await videoRepository.save(baseVideo(channel.id, { slug: 'relslug' }));

    const found = await videoRepository.findOne({
      where: { slug: 'relslug' },
      relations: ['channel'],
    });

    expect(found?.channel.id).toBe(channel.id);
  });

  it('should allow nullable fields to be null by default', async () => {
    const channel = await createChannel();
    const video = await videoRepository.save(baseVideo(channel.id));

    expect(video.source_key).toBeNull();
    expect(video.thumbnail_key).toBeNull();
    expect(video.duration_seconds).toBeNull();
    expect(video.metadata).toBeNull();
    expect(video.processing_error).toBeNull();
    expect(video.upload_id).toBeNull();
  });
});
