import { readFile } from "node:fs/promises";
import { uptime } from "node:os";

export async function machineUptimeSeconds(read = readFile) {
  try {
    const seconds = Number.parseFloat((await read("/proc/uptime", "utf8")).split(/\s+/)[0]);
    return Number.isFinite(seconds) ? seconds : uptime();
  } catch {
    return uptime();
  }
}

export function startTiming({ now = () => performance.now(), machineUp = null } = {}) {
  const started = now();
  const marks = [];
  let last = started;
  const seconds = (ms) => Math.round(ms / 100) / 10;
  return {
    mark(name) {
      const at = now();
      marks.push({ name, ms: at - last });
      last = at;
    },
    sinceStart() {
      return now() - started;
    },
    line(answeredMs) {
      const machine = machineUp === null ? "" : `the machine had been up ${seconds(machineUp * 1000)} s when the start script began; `;
      const parts = marks.filter((mark) => mark.ms >= 50).map((mark) => `${mark.name} ${seconds(mark.ms)} s`);
      return `start: ${machine}${parts.join(", ")}${parts.length ? "; " : ""}the server answered ${seconds(answeredMs)} s after the start script began`;
    },
  };
}

export async function whenServerAnswers(port, { timeoutMs = 600_000, intervalMs = 100, fetcher = fetch, alive = () => true } = {}) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline && alive()) {
    try {
      const response = await fetcher(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return true;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}
