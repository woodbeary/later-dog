export const MAC_TARGET = /^mac\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface MacScreenJoin {
  socket: string;
  user: string;
}

export class MacScreenProblem extends Error {}

export function macScreenSocket(joinUrl: string, base = location.href): string {
  const socket = new URL(`${joinUrl.split(/[?#]/)[0]!.replace(/\/?$/, "/")}websockify`, base);
  socket.protocol = socket.protocol === "https:" ? "wss:" : "ws:";
  return socket.href;
}

export async function joinMacScreen(target: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<MacScreenJoin> {
  const response = await request(`/api/computer-screens/${target.slice("mac/".length)}/join`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}", credentials: "same-origin", cache: "no-store", signal,
  });
  const answer: { joinUrl?: unknown; user?: unknown; error?: unknown } = await response.json().catch(() => ({}));
  if (!response.ok || typeof answer.joinUrl !== "string") throw new MacScreenProblem(typeof answer.error === "string" ? answer.error : "");
  return { socket: macScreenSocket(answer.joinUrl), user: typeof answer.user === "string" ? answer.user : "" };
}
