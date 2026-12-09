import {
  signStoredMediaUrl,
  type MediaOwner,
} from "@/lib/storage/sign-stored-url";

/** RA-8929: a pin's media is signed only when it belongs to `owner`'s job. */
export async function signEvidencePinUrls<
  T extends {
    fileUrl?: string | null;
    thumbnailUrl?: string | null;
  },
>(pin: T, owner: MediaOwner): Promise<T> {
  const [fileUrl, thumbnailUrl] = await Promise.all([
    signStoredMediaUrl(pin.fileUrl, owner),
    signStoredMediaUrl(pin.thumbnailUrl, owner),
  ]);

  return { ...pin, fileUrl, thumbnailUrl };
}
