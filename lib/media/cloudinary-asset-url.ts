/**
 * Resolve MediaAsset.storagePath (Cloudinary public_id OR full URL)
 * into a deliverable CDN URL. Used by Media Library thumbs and SEO embeds.
 */

import { cloudinaryUrl } from "@/lib/help/cloudinary";

export function cloudName(): string | null {
  if (process.env.CLOUDINARY_CLOUD_NAME?.trim()) {
    return process.env.CLOUDINARY_CLOUD_NAME.trim();
  }
  const fromUrl = process.env.CLOUDINARY_URL?.match(
    /cloudinary:\/\/[^@]+@(.+)$/,
  )?.[1];
  return fromUrl?.trim() || null;
}

/** True when path is already an absolute http(s) URL. */
export function isAbsoluteMediaUrl(path: string): boolean {
  return /^https?:\/\//i.test(path);
}

/** The only hosts a stored media path may send a browser to (RA-8350). */
const ALLOWED_MEDIA_HOSTS = ["res.cloudinary.com"];

function isAllowedMediaUrl(url: string): boolean {
  try {
    const { host, username, password } = new URL(url);
    return ALLOWED_MEDIA_HOSTS.includes(host) && !username && !password;
  } catch {
    return false;
  }
}

/**
 * Build a Cloudinary delivery URL for a stored path/public_id.
 * Returns null when Cloudinary is not configured and path is not absolute, and
 * when the address would leave the allowed media hosts.
 */
export function resolveMediaDeliveryUrl(
  storagePath: string,
  opts: { width?: number; height?: number; quality?: "auto" | number } = {},
): string | null {
  const url = buildMediaDeliveryUrl(storagePath, opts);
  return url && isAllowedMediaUrl(url) ? url : null;
}

function buildMediaDeliveryUrl(
  storagePath: string,
  opts: { width?: number; height?: number; quality?: "auto" | number },
): string | null {
  if (!storagePath?.trim()) return null;

  if (isAbsoluteMediaUrl(storagePath)) {
    // Already a full URL (often Cloudinary secure_url). For thumbs, try to
    // inject a transform segment when it's a standard Cloudinary upload URL.
    if (opts.width || opts.height) {
      const transformed = injectCloudinaryTransform(storagePath, opts);
      if (transformed) return transformed;
    }
    return storagePath;
  }

  const cloud = cloudName();
  if (!cloud) return null;

  try {
    return cloudinaryUrl(storagePath.replace(/^\/+/, ""), {
      cloudName: cloud,
      width: opts.width,
      height: opts.height,
      quality: opts.quality ?? "auto",
      format: "auto",
    });
  } catch {
    return null;
  }
}

/**
 * Insert w_/h_/q_ transforms into a Cloudinary /image/upload/ URL. Everything
 * after /upload/ is kept: a folder such as `job_photos` looks like a transform,
 * and dropping it breaks the photo.
 */
export function injectCloudinaryTransform(
  url: string,
  opts: { width?: number; height?: number; quality?: "auto" | number },
): string | null {
  const match = url.match(
    /^(https?:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.+)$/i,
  );
  if (!match) return null;
  const [, prefix, rest] = match;
  const parts: string[] = [];
  if (opts.width) parts.push(`w_${opts.width}`);
  if (opts.height) parts.push(`h_${opts.height}`);
  if (opts.quality !== undefined) parts.push(`q_${opts.quality}`);
  parts.push("f_auto");
  return `${prefix}${parts.join(",")}/${rest}`;
}
