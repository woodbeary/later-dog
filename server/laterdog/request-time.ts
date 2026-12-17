import { createServer, type RequestListener, type Server } from "node:http";

export const LARGEST_UPLOAD_BYTES = 100 * 1024 * 1024;
export const SLOWEST_UPLOAD_BYTES_A_SECOND = 32 * 1024;
export const WHOLE_REQUEST_LIMIT_MS = Math.ceil(LARGEST_UPLOAD_BYTES / SLOWEST_UPLOAD_BYTES_A_SECOND) * 1000;

export interface RequestTime {
  wholeRequestMs?: number;
  checkEveryMs?: number;
}

export function createHomeServer(handler: RequestListener, time: RequestTime = {}): Server {
  const server = createServer(time.checkEveryMs === undefined ? {} : { connectionsCheckingInterval: time.checkEveryMs }, handler);
  server.requestTimeout = time.wholeRequestMs ?? WHOLE_REQUEST_LIMIT_MS;
  server.headersTimeout = Math.min(server.headersTimeout, server.requestTimeout);
  return server;
}
