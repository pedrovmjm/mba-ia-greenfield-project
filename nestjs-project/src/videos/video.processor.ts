import { promises as fs, createWriteStream } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import ffmpeg from 'fluent-ffmpeg';
import type { Job } from 'bullmq';
import { Repository, type QueryDeepPartialEntity } from 'typeorm';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';

export interface VideoProcessingJobData {
  videoId: string;
}

function probeAsync(filePath: string): Promise<ffmpeg.FfprobeData> {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, data) => {
      if (err) reject(err instanceof Error ? err : new Error(String(err)));
      else resolve(data);
    });
  });
}

function screenshotAsync(
  filePath: string,
  folder: string,
  filename: string,
  timemark: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    ffmpeg(filePath)
      .screenshots({ timestamps: [timemark], filename, folder })
      .on('end', () => resolve())
      .on('error', (err) => reject(err));
  });
}

@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessor extends WorkerHost {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
  ) {
    super();
  }

  async process(job: Job<VideoProcessingJobData>): Promise<void> {
    const video = await this.videoRepository.findOneByOrFail({
      id: job.data.videoId,
    });

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'streamtube-'));
    try {
      const sourceExt = path.extname(video.source_key!) || '.mp4';
      const sourcePath = path.join(tmpDir, `source${sourceExt}`);
      const sourceStream = await this.storageService.getObjectStream(
        video.source_key!,
      );
      await pipeline(sourceStream, createWriteStream(sourcePath));

      const probeData = await probeAsync(sourcePath);
      const durationSeconds = Math.round(probeData.format.duration ?? 0);
      const videoStream = probeData.streams.find(
        (s) => s.codec_type === 'video',
      );

      const thumbnailFilename = 'thumbnail.jpg';
      const percentOffset = durationSeconds * 0.1;
      const timemark = String(
        Math.min(
          Math.max(percentOffset, 1),
          Math.max(durationSeconds - 0.1, 0.1),
        ),
      );
      await screenshotAsync(sourcePath, tmpDir, thumbnailFilename, timemark);

      const thumbnailKey = this.storageService.buildThumbnailKey(video.id);
      const thumbnailBuffer = await fs.readFile(
        path.join(tmpDir, thumbnailFilename),
      );
      await this.storageService.putObject(
        thumbnailKey,
        thumbnailBuffer,
        'image/jpeg',
      );

      const metadata: Record<string, unknown> = {
        codec: videoStream?.codec_name ?? null,
        width: videoStream?.width ?? null,
        height: videoStream?.height ?? null,
        bitrate: probeData.format.bit_rate ?? null,
      };

      // TypeORM's QueryDeepPartialEntity mapping over a jsonb `Record<string, unknown>`
      // column does not accept a plain object literal for `metadata` — cast the update
      // payload at this boundary (the same cast pattern used for branded-string library
      // types elsewhere in this project, per `typescript-strict.md`).
      await this.videoRepository.update(video.id, {
        status: VideoStatus.READY,
        duration_seconds: durationSeconds,
        thumbnail_key: thumbnailKey,
        metadata,
      } as QueryDeepPartialEntity<Video>);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<VideoProcessingJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) return;

    await this.videoRepository.update(job.data.videoId, {
      status: VideoStatus.ERROR,
      processing_error: error.message,
    });
  }
}
