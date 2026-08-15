import type { Job } from 'bullmq';
import { Repository } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { VideoProcessor } from './video.processor';

describe('VideoProcessor — onFailed', () => {
  let processor: VideoProcessor;
  let videoRepository: jest.Mocked<Repository<Video>>;

  beforeEach(() => {
    videoRepository = {
      update: jest.fn(),
      findOneByOrFail: jest.fn(),
    } as unknown as jest.Mocked<Repository<Video>>;
    const storageService = {} as StorageService;
    processor = new VideoProcessor(videoRepository, storageService);
  });

  function buildJob(
    attemptsMade: number,
    attempts: number,
  ): Job<{ videoId: string }> {
    return {
      data: { videoId: 'video-1' },
      attemptsMade,
      opts: { attempts },
    } as unknown as Job<{ videoId: string }>;
  }

  it('does not flip status to error while attempts remain', async () => {
    await processor.onFailed(buildJob(1, 3), new Error('transient failure'));

    expect(videoRepository.update).not.toHaveBeenCalled();
  });

  it('flips status to error with processing_error once attempts are exhausted', async () => {
    await processor.onFailed(buildJob(3, 3), new Error('ffprobe failed'));

    expect(videoRepository.update).toHaveBeenCalledWith('video-1', {
      status: VideoStatus.ERROR,
      processing_error: 'ffprobe failed',
    });
  });

  it('is a no-op when job is undefined', async () => {
    await processor.onFailed(undefined, new Error('unrelated'));

    expect(videoRepository.update).not.toHaveBeenCalled();
  });
});
