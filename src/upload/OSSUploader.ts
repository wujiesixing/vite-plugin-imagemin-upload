import type { OSSUploadTarget, UploadFileMeta } from "../types";
import { bufferView } from "../utils";

export async function createOSSUploader(target: OSSUploadTarget) {
  const { default: OSS } = await import("ali-oss");
  const client = new OSS(target.client);
  return {
    async exists(key: string) {
      try {
        await client.head(key, target.head);
        return true;
      } catch (error) {
        const err = error as { code?: string; status?: number };
        if (err.code === "NoSuchKey" || err.status === 404) return false;
        throw error;
      }
    },
    async upload(key: string, buffer: Uint8Array, meta: UploadFileMeta) {
      await client.put(key, bufferView(buffer), { mime: meta.mime, ...target.put });
    },
  };
}
