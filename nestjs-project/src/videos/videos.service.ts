import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Inject } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { extname } from 'path';
import { Repository, QueryFailedError } from 'typeorm';
import {
  UploadAlreadyCompletedException,
  UploadPartMismatchException,
  VideoNotFoundException,
  VideoNotOwnedException,
  VideoNotReadyException,
} from '../common/exceptions/domain.exception';
import storageConfig from '../config/storage.config';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { CreateVideoDto } from './dto/create-video.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { Video, VideoStatus } from './entities/video.entity';
import { generateVideoSlug } from './slug.util';

const PG_UNIQUE_VIOLATION = '23505';
const SLUG_COLUMN = 'slug';
const MAX_SLUG_RETRIES = 5;

export interface CreateDraftResult {
  id: string;
  slug: string;
  status: VideoStatus;
  uploadId: string;
  partSizeBytes: number;
  parts: { partNumber: number; url: string }[];
}

function isPgUniqueViolationOnColumn(err: unknown, column: string): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const e = err as unknown as { code?: string; detail?: string };
  return (
    e.code === PG_UNIQUE_VIOLATION &&
    typeof e.detail === 'string' &&
    e.detail.includes(column)
  );
}

function extFromFilenameOrMime(filename: string, mimeType: string): string {
  const fromFilename = extname(filename);
  if (fromFilename) return fromFilename;
  const subtype = mimeType.split('/')[1] ?? 'bin';
  return `.${subtype}`;
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoQueue: Queue,
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {}

  async createDraft(
    channelId: string,
    dto: CreateVideoDto,
  ): Promise<CreateDraftResult> {
    const video = await this.insertDraftWithUniqueSlug(channelId, dto);

    const ext = extFromFilenameOrMime(dto.filename, dto.mimeType);
    const sourceKey = this.storageService.buildVideoKey(video.id, ext);
    const { uploadId } = await this.storageService.createMultipartUpload(
      sourceKey,
      dto.mimeType,
    );

    const partSizeBytes = this.config.uploadPartSizeBytes;
    const partCount = Math.ceil(dto.fileSizeBytes / partSizeBytes);
    const parts = await Promise.all(
      Array.from({ length: partCount }, (_, i) => i + 1).map(
        async (partNumber) => ({
          partNumber,
          url: await this.storageService.presignUploadPart(
            sourceKey,
            uploadId,
            partNumber,
          ),
        }),
      ),
    );

    await this.videoRepository.update(video.id, {
      source_key: sourceKey,
      upload_id: uploadId,
    });

    return {
      id: video.id,
      slug: video.slug,
      status: video.status,
      uploadId,
      partSizeBytes,
      parts,
    };
  }

  private async insertDraftWithUniqueSlug(
    channelId: string,
    dto: CreateVideoDto,
  ): Promise<Video> {
    for (let attempt = 0; attempt <= MAX_SLUG_RETRIES; attempt++) {
      const slug = generateVideoSlug();
      try {
        return await this.videoRepository.save(
          this.videoRepository.create({
            channel_id: channelId,
            slug,
            title: dto.title,
            mime_type: dto.mimeType,
            file_size_bytes: String(dto.fileSizeBytes),
            status: VideoStatus.DRAFT,
          }),
        );
      } catch (err) {
        if (
          isPgUniqueViolationOnColumn(err, SLUG_COLUMN) &&
          attempt < MAX_SLUG_RETRIES
        ) {
          continue;
        }
        throw err;
      }
    }
    throw new Error('Slug conflict could not be resolved after max retries');
  }

  async completeUpload(
    videoId: string,
    ownerChannelId: string,
    dto: CompleteUploadDto,
  ): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    if (video.channel_id !== ownerChannelId) {
      throw new VideoNotOwnedException();
    }
    if (video.status !== VideoStatus.DRAFT) {
      throw new UploadAlreadyCompletedException();
    }

    try {
      await this.storageService.completeMultipartUpload(
        video.source_key!,
        video.upload_id!,
        dto.parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })),
      );
    } catch {
      throw new UploadPartMismatchException();
    }

    video.status = VideoStatus.PROCESSING;
    video.upload_id = null;
    await this.videoRepository.save(video);

    await this.videoQueue.add('process', { videoId: video.id });

    return video;
  }

  async findBySlug(slug: string): Promise<Video> {
    const video = await this.videoRepository.findOne({ where: { slug } });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  private assertReady(video: Video): void {
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }
  }

  async getStreamRedirectUrl(slug: string): Promise<string> {
    const video = await this.findBySlug(slug);
    this.assertReady(video);
    return this.storageService.presignGetObject(video.source_key!, {
      disposition: 'inline',
    });
  }

  async getDownloadRedirectUrl(slug: string): Promise<string> {
    const video = await this.findBySlug(slug);
    this.assertReady(video);
    const ext = video.source_key ? extname(video.source_key) : '';
    return this.storageService.presignGetObject(video.source_key!, {
      disposition: 'attachment',
      filename: `${video.title}${ext}`,
    });
  }
}
