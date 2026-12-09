import { CGROUP_MEMORY_CURRENT, CGROUP_MEMORY_MAX, cgroupBytes, readSystemFile } from "./home-health-log.ts";

export const CGROUP_MEMORY_STAT = "/sys/fs/cgroup/memory.stat";

export function containerAvailableBytes(read: (path: string) => string | null = readSystemFile): number | null {
  const limit = cgroupBytes(read(CGROUP_MEMORY_MAX));
  const current = cgroupBytes(read(CGROUP_MEMORY_CURRENT));
  if (limit === null || current === null) return null;
  const stat = read(CGROUP_MEMORY_STAT) ?? "";
  const counted = (name: string) => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);
  const droppable = Math.max(0, counted("file") - counted("shmem"));
  return Math.max(0, limit - Math.max(0, current - droppable));
}

export function homeAvailableBytes(): number {
  return containerAvailableBytes() ?? process.availableMemory();
}
