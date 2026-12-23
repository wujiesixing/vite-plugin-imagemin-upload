import type { S3UploadTarget, UploadFileMeta } from "../types";

export async function createS3Uploader(target: S3UploadTarget) {
  const { S3Client, HeadObjectCommand, PutObjectCommand } = await import("@aws-sdk/client-s3");
  const client = new S3Client(target.client);
  return {
    async exists(key: string) {
      try {
        await client.send(new HeadObjectCommand({ ...target.head, Key: key }));
        return true;
      } catch (error) {
        const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (
          err.name === "NotFound" ||
          err.name === "NoSuchKey" ||
          err.$metadata?.httpStatusCode === 404
        )
          return false;
        throw error;
      }
    },
    async upload(key: string, buffer: Uint8Array, meta: UploadFileMeta) {
      await client.send(
        new PutObjectCommand({
          ContentType: meta.mime,
          ...target.put,
          Key: key,
          Body: buffer,
        }),
      );
    },
    dispose: () => client.destroy(),
  };
}
