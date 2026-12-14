const SCREEN_LINK_PATH = /^\/api\/computer-screens\/desktop\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/\d{1,12}\.[A-Za-z0-9_-]{43}\/$/;
const BOX_LINK_PATH = /^\/api\/box-screens\/desktop\/([\w-]{1,64})\/\d{1,12}\.[A-Za-z0-9_-]{43}\/$/;

export interface MacScreenPage {
  link: string;
  macId: string;
  name: string;
  dog: boolean;
}

export function macScreenSocket(link: string, base = location.href): string {
  const socket = new URL(`${link.split(/[?#]/)[0]!.replace(/\/?$/, "/")}websockify`, base);
  socket.protocol = socket.protocol === "https:" ? "wss:" : "ws:";
  return socket.href;
}

export function macScreenPage(params: URLSearchParams): MacScreenPage | null {
  const link = params.get("screen") ?? "";
  const mac = SCREEN_LINK_PATH.exec(link);
  const dog = mac ? null : BOX_LINK_PATH.exec(link);
  const match = mac ?? dog;
  if (!match) return null;
  return { link, macId: match[1]!, name: params.get("name") ?? "", dog: dog !== null };
}

export function macScreenViewerUrl(joinUrl: string, name: string, base = location.href): string | null {
  let link: URL;
  try {
    link = new URL(joinUrl, base);
  } catch {
    return null;
  }
  if (!SCREEN_LINK_PATH.test(link.pathname) && !BOX_LINK_PATH.test(link.pathname)) return null;
  return `${new URL(base).origin}/desktop-viewer#${new URLSearchParams({ screen: link.pathname, name })}`;
}

export const GONE_TRIES = 4;
export const GONE_WAIT_MS = 1500;

export interface MacScreenGone { words: string; ended: boolean }

export async function macScreenGoneSoon(link: string, away: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<MacScreenGone> {
  for (let attempt = 1; ; attempt++) {
    const gone = await macScreenGone(link, away, signal, request);
    if (gone.words || attempt >= GONE_TRIES || signal.aborted) return gone;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, GONE_WAIT_MS);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }
}

export async function macScreenGone(link: string, away: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<MacScreenGone> {
  const response = await request(`${link}status`, { credentials: "omit", cache: "no-store", signal });
  const answer: { state?: unknown; problem?: unknown; error?: unknown } = await response.json().catch(() => ({}));
  if (!response.ok) return { words: typeof answer.error === "string" ? answer.error : "", ended: response.status === 404 };
  if (answer.state === "sleeping") return { words: away, ended: false };
  if (answer.state === "error" && typeof answer.problem === "string") return { words: answer.problem, ended: false };
  return { words: "", ended: false };
}
