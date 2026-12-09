import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function withRemoteBucket(bucketName, use) {
  const { getPlatformProxy } = await import("wrangler");
  const dir = await mkdtemp(join(tmpdir(), "laterdog-bucket-"));
  const configPath = join(dir, "wrangler.json");
  await writeFile(configPath, JSON.stringify({ name: "laterdog-release", compatibility_date: "2025-11-01", r2_buckets: [{ binding: "BUCKET", bucket_name: bucketName, remote: true }] }));
  const proxy = await getPlatformProxy({ configPath, remoteBindings: true, persist: false });
  try {
    return await use(proxy.env.BUCKET);
  } finally {
    await proxy.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}
