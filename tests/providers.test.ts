import { expect, it, vi } from "vitest";
import { createS3Uploader } from "../src/upload/S3Uploader";
import { createOSSUploader } from "../src/upload/OSSUploader";

const sdk = vi.hoisted(() => ({
  send: vi.fn(),
  destroy: vi.fn(),
  head: vi.fn(),
  put: vi.fn(),
}));

vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    send = sdk.send;
    destroy = sdk.destroy;
  },
  HeadObjectCommand: class {
    constructor(public input: unknown) {}
  },
  PutObjectCommand: class {
    constructor(public input: unknown) {}
  },
}));
vi.mock("ali-oss", () => ({
  default: class {
    head = sdk.head;
    put = sdk.put;
  },
}));

const meta = { filename: "assets/photo.webp", mime: "image/webp", size: 2 };
const bytes = new Uint8Array([1, 2, 3, 4]).subarray(1, 3);

it("S3 distinguishes 404 from other errors, supplies MIME and destroys the client", async () => {
  const s3 = await createS3Uploader({
    type: "s3",
    dir: "images",
    client: { region: "test" },
    head: { Bucket: "test" },
    put: { Bucket: "test" },
  });
  sdk.send
    .mockRejectedValueOnce({ $metadata: { httpStatusCode: 404 } })
    .mockRejectedValueOnce(new Error("unavailable"));
  expect(await s3.exists("images/photo.webp")).toBe(false);
  await expect(s3.exists("images/photo.webp")).rejects.toThrow("unavailable");
  await s3.upload("images/photo.webp", bytes, meta);
  expect(sdk.send.mock.calls[2][0].input).toEqual({
    Key: "images/photo.webp",
    Bucket: "test",
    Body: bytes,
    ContentType: "image/webp",
  });
  s3.dispose();
  expect(sdk.destroy).toHaveBeenCalledTimes(1);
});

it("OSS handles NoSuchKey and preserves byte offsets and user PUT settings", async () => {
  const oss = await createOSSUploader({
    type: "oss",
    dir: "images",
    client: { bucket: "test", region: "test", accessKeyId: "mock", accessKeySecret: "mock" },
    put: { headers: { "Cache-Control": "public" } },
  });
  sdk.head.mockRejectedValueOnce({ code: "NoSuchKey" }).mockResolvedValueOnce({});
  expect(await oss.exists("images/photo.webp")).toBe(false);
  expect(await oss.exists("images/photo.webp")).toBe(true);
  await oss.upload("images/photo.webp", bytes, meta);
  expect(sdk.put).toHaveBeenCalledWith("images/photo.webp", Buffer.from([2, 3]), {
    mime: "image/webp",
    headers: { "Cache-Control": "public" },
  });
});
