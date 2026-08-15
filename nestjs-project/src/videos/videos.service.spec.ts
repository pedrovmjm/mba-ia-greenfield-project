import { Repository } from 'typeorm';
import {
  UploadAlreadyCompletedException,
  UploadPartMismatchException,
  VideoNotFoundException,
  VideoNotOwnedException,
  VideoNotReadyException,
} from '../common/exceptions/domain.exception';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosService } from './videos.service';

const mockStorageConfig = {
  uploadPartSizeBytes: 104857600,
};

function buildVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: 'video-1',
    channel_id: 'channel-1',
    slug: 'abc1234567',
    title: 'My Video',
    status: VideoStatus.DRAFT,
    mime_type: 'video/mp4',
    file_size_bytes: '1000',
    source_key: 'videos/video-1/source.mp4',
    thumbnail_key: null,
    duration_seconds: null,
    metadata: null,
    processing_error: null,
    upload_id: 'upload-1',
    created_at: new Date(),
    updated_at: new Date(),
    channel: undefined as any,
    ...overrides,
  };
}

describe('VideosService — findBySlug / completeUpload', () => {
  let videosService: VideosService;
  let videoRepository: jest.Mocked<Repository<Video>>;
  let storageService: jest.Mocked<StorageService>;
  let queue: { add: jest.Mock };

  beforeEach(() => {
    videoRepository = {
      findOne: jest.fn(),
      save: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    } as unknown as jest.Mocked<Repository<Video>>;
    storageService = {
      completeMultipartUpload: jest.fn(),
      buildVideoKey: jest.fn(),
      createMultipartUpload: jest.fn(),
      presignUploadPart: jest.fn(),
      presignGetObject: jest.fn(),
    } as unknown as jest.Mocked<StorageService>;
    queue = { add: jest.fn() };

    videosService = new VideosService(
      videoRepository,
      storageService,
      queue as any,
      mockStorageConfig as any,
    );
  });

  describe('completeUpload', () => {
    it('throws VideoNotFoundException when the video does not exist', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        videosService.completeUpload('missing-id', 'channel-1', {
          parts: [{ partNumber: 1, etag: 'etag1' }],
        }),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('throws VideoNotOwnedException when the video belongs to another channel', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({ channel_id: 'other-channel' }),
      );

      await expect(
        videosService.completeUpload('video-1', 'channel-1', {
          parts: [{ partNumber: 1, etag: 'etag1' }],
        }),
      ).rejects.toThrow(VideoNotOwnedException);
    });

    it('throws UploadAlreadyCompletedException when status is not draft', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({ status: VideoStatus.PROCESSING }),
      );

      await expect(
        videosService.completeUpload('video-1', 'channel-1', {
          parts: [{ partNumber: 1, etag: 'etag1' }],
        }),
      ).rejects.toThrow(UploadAlreadyCompletedException);
    });

    it('throws UploadPartMismatchException when storage rejects the parts', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());
      storageService.completeMultipartUpload.mockRejectedValue(
        new Error('parts mismatch'),
      );

      await expect(
        videosService.completeUpload('video-1', 'channel-1', {
          parts: [{ partNumber: 1, etag: 'etag1' }],
        }),
      ).rejects.toThrow(UploadPartMismatchException);
    });

    it('transitions status to processing and enqueues a job on success', async () => {
      const video = buildVideo();
      videoRepository.findOne.mockResolvedValue(video);
      storageService.completeMultipartUpload.mockResolvedValue(undefined);
      videoRepository.save.mockImplementation(async (v) => v as Video);

      const result = await videosService.completeUpload(
        'video-1',
        'channel-1',
        {
          parts: [{ partNumber: 1, etag: 'etag1' }],
        },
      );

      expect(result.status).toBe(VideoStatus.PROCESSING);
      expect(result.upload_id).toBeNull();
      expect(queue.add).toHaveBeenCalledWith('process', { videoId: 'video-1' });
    });
  });

  describe('findBySlug', () => {
    it('throws VideoNotFoundException when no video matches the slug', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(videosService.findBySlug('missing')).rejects.toThrow(
        VideoNotFoundException,
      );
    });

    it('returns the video when found', async () => {
      const video = buildVideo();
      videoRepository.findOne.mockResolvedValue(video);

      await expect(videosService.findBySlug(video.slug)).resolves.toBe(video);
    });
  });

  describe('getStreamRedirectUrl / getDownloadRedirectUrl', () => {
    it('throws VideoNotReadyException when the video is not ready', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({ status: VideoStatus.PROCESSING }),
      );

      await expect(
        videosService.getStreamRedirectUrl('abc1234567'),
      ).rejects.toThrow(VideoNotReadyException);
      await expect(
        videosService.getDownloadRedirectUrl('abc1234567'),
      ).rejects.toThrow(VideoNotReadyException);
    });

    it('returns a presigned inline URL for streaming when ready', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({ status: VideoStatus.READY }),
      );
      storageService.presignGetObject.mockResolvedValue(
        'https://minio/inline-url',
      );

      const url = await videosService.getStreamRedirectUrl('abc1234567');

      expect(url).toBe('https://minio/inline-url');
      expect(storageService.presignGetObject).toHaveBeenCalledWith(
        'videos/video-1/source.mp4',
        { disposition: 'inline' },
      );
    });

    it('returns a presigned attachment URL for download when ready', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({ status: VideoStatus.READY }),
      );
      storageService.presignGetObject.mockResolvedValue(
        'https://minio/attachment-url',
      );

      const url = await videosService.getDownloadRedirectUrl('abc1234567');

      expect(url).toBe('https://minio/attachment-url');
      expect(storageService.presignGetObject).toHaveBeenCalledWith(
        'videos/video-1/source.mp4',
        { disposition: 'attachment', filename: 'My Video.mp4' },
      );
    });
  });
});
