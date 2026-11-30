export const CONNECT_RETRY_MS = 5_000;
export const CONNECT_RETRY_EVERY_MS = 250;
const CONNECT_FAILURES = [/^Error proxying request to container/, /^Container suddenly disconnected/];

export function replayable(request: Request): boolean {
  return request.method === "GET" || request.method === "HEAD";
}

export async function connectFailed(response: Response): Promise<boolean> {
  if (response.status !== 500) return false;
  const text = await response.clone().text().catch(() => "");
  return CONNECT_FAILURES.some((failure) => failure.test(text));
}

export async function fetchThroughRestart(
  send: (request: Request) => Promise<Response>,
  request: Request,
  { waitMs = CONNECT_RETRY_MS, everyMs = CONNECT_RETRY_EVERY_MS, now = Date.now, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) } = {},
): Promise<Response> {
  if (!replayable(request)) return send(request);
  const until = now() + waitMs;
  let last = await attempt(send, request);
  while (await stillFailing(last) && now() < until && !request.signal?.aborted) {
    await sleep(everyMs);
    if (last instanceof Response) last.body?.cancel().catch(() => undefined);
    last = await attempt(send, request);
  }
  if (last instanceof Response) return last;
  throw last.error;
}

type Attempt = Response | { error: unknown };

async function attempt(send: (request: Request) => Promise<Response>, request: Request): Promise<Attempt> {
  try {
    return await send(new Request(request));
  } catch (error) {
    return { error };
  }
}

async function stillFailing(last: Attempt): Promise<boolean> {
  return !(last instanceof Response) || (await connectFailed(last));
}
