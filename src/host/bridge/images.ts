import type { ImageMediaType, PromptContentPart } from '../dsh.js';
import type { InboundImage } from './inbound.js';

/**
 * WeCom images are downloaded and decrypted by the SDK, then handed to DSH as
 * the same base64 `image` prompt blocks its own attachment upload produces.
 * Validation happens here as early as possible so a bad batch never registers
 * a round; DSH remains the final authority on image dimensions and pixels.
 */

const DEFAULT_MEDIA_TYPES: readonly ImageMediaType[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Subset of `ctx.attachments.imageLimits` this bridge applies before submitting. */
export interface ImageLimits {
  readonly mediaTypes?: readonly string[];
  readonly maxImagesPerMessage?: number;
  readonly maxImageBytes?: number;
  readonly maxMessageImageBytes?: number;
}

/** The SDK method used to fetch an inbound message's image. */
export interface ImageDownloadClient {
  downloadFile?(url: string, aesKey?: string): Promise<{ readonly buffer?: unknown }>;
}

type ImagePart = Extract<PromptContentPart, { readonly type: 'image' }>;

export class ImageInputError extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = 'ImageInputError';
  }
}

/** Media type verified from magic bytes; WeCom callbacks do not declare one. */
export function detectImageMediaType(buffer: unknown): ImageMediaType | undefined {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return undefined;
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  const head6 = buffer.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return undefined;
}

const EXTENSIONS: Record<ImageMediaType, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
};

/** Download and validate every image in message order. */
export async function downloadImages(
  client: ImageDownloadClient,
  images: readonly InboundImage[],
  limits?: ImageLimits,
): Promise<ImagePart[]> {
  if (typeof client.downloadFile !== 'function') {
    throw new ImageInputError('当前连接不支持下载图片。');
  }
  const mediaTypes = Array.isArray(limits?.mediaTypes) && limits.mediaTypes.length
    ? limits.mediaTypes : DEFAULT_MEDIA_TYPES;
  const maxImages = Number.isFinite(limits?.maxImagesPerMessage) ? limits!.maxImagesPerMessage! : 20;
  const maxImageBytes = Number.isFinite(limits?.maxImageBytes) ? limits!.maxImageBytes! : 50 * 1024 * 1024;
  const maxTotalBytes = Number.isFinite(limits?.maxMessageImageBytes)
    ? limits!.maxMessageImageBytes! : 200 * 1024 * 1024;
  if (images.length > maxImages) throw new ImageInputError(`一次最多发送 ${maxImages} 张图片。`);
  const parts: ImagePart[] = [];
  let total = 0;
  for (let index = 0; index < images.length; index++) {
    const downloaded = await client.downloadFile(images[index]!.url, images[index]!.aeskey);
    const buffer = downloaded?.buffer;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new ImageInputError(`第 ${index + 1} 张图片内容为空或下载失败。`);
    }
    if (buffer.length > maxImageBytes) {
      throw new ImageInputError(`第 ${index + 1} 张图片超过大小上限（${Math.round(maxImageBytes / 1024 / 1024)} MB）。`);
    }
    total += buffer.length;
    if (total > maxTotalBytes) throw new ImageInputError('图片总大小超过上限。');
    const mediaType = detectImageMediaType(buffer);
    if (!mediaType || !mediaTypes.includes(mediaType)) {
      throw new ImageInputError(`第 ${index + 1} 张图片格式不支持，仅支持 PNG、JPEG、GIF、WebP。`);
    }
    parts.push({
      type: 'image',
      mediaType,
      data: buffer.toString('base64'),
      name: `wecom-image-${index + 1}.${EXTENSIONS[mediaType]}`,
    });
  }
  return parts;
}
