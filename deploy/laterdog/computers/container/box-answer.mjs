import { createReadStream, rmSync } from "node:fs";
import { pipeline } from "node:stream/promises";

export function send(res, status, body) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function sendPacked(res, packed) {
  res.writeHead(200, { "content-type": "application/gzip", "content-length": String(packed.bytes), "x-laterdog-sha256": packed.sha256 });
  try {
    await pipeline(createReadStream(packed.file), res);
    return true;
  } catch {
    res.destroy();
    return false;
  } finally {
    rmSync(packed.file, { force: true });
  }
}

const told = (failure) => (failure instanceof Error ? failure.stack ?? failure.message : String(failure));

export function staysUp(running, say) {
  running.on("unhandledRejection", (failure) => say(`laterdog box: kept running after a failure no step caught: ${told(failure)}\n`));
  running.on("uncaughtException", (failure) => say(`laterdog box: kept running after an error no step caught: ${told(failure)}\n`));
}
