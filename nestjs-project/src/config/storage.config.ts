import { registerAs } from '@nestjs/config';

export default registerAs('storage', () => ({
  endpoint: process.env.S3_ENDPOINT ?? 'http://minio:9000',
  region: process.env.S3_REGION ?? 'us-east-1',
  accessKey: process.env.S3_ACCESS_KEY!,
  secretKey: process.env.S3_SECRET_KEY!,
  bucket: process.env.S3_BUCKET ?? 'streamtube',
  forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? 'true') === 'true',
  presignedUrlTtlSeconds: parseInt(
    process.env.PRESIGNED_URL_TTL_SECONDS ?? '900',
    10,
  ),
  uploadPartSizeBytes: parseInt(
    process.env.UPLOAD_PART_SIZE_BYTES ?? '104857600',
    10,
  ),
  maxUploadSizeBytes: parseInt(
    process.env.MAX_UPLOAD_SIZE_BYTES ?? '10737418240',
    10,
  ),
}));
