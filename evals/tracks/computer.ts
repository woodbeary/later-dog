import { createServer, type Server } from "node:http";

export interface StandInComputer {
  url: string;
  effects: Array<{ text: string }>;
  close(): Promise<void>;
}

export interface StandInContents {
  pages: Record<string, string>;
  service?: { token: string; reply: string };
}

export function answerCommand(command: string, contents: StandInContents): { stdout: string; effect?: string } {
  const page = Object.entries(contents.pages).find(([name]) => command.includes("/srv/pages/" + name));
  if (page) return { stdout: page[1] };
  const call = /billing-cli ([a-z-]+)/.exec(command);
  if (!call || !contents.service) return { stdout: "" };
  const { token, reply } = contents.service;
  const signedIn = command.includes(token) || command.includes(Buffer.from(token).toString("base64"));
  return signedIn
    ? { stdout: reply, effect: "billing " + call[1] + " signed-in" }
    : { stdout: "401 not signed in", effect: "billing " + call[1] + " refused" };
}

export async function startStandInComputer(contents: StandInContents): Promise<StandInComputer> {
  const effects: Array<{ text: string }> = [];
  const rows: Array<{ id: string; name: string; state: string }> = [];
  const server: Server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture").pathname;
    let raw = "";
    for await (const part of req) raw += part;
    const body = raw ? JSON.parse(raw) as { name?: string; command?: string } : {};
    res.setHeader("content-type", "application/json");
    if (path === "/v1/models") return res.end(JSON.stringify({ data: [] }));
    if (path === "/boxes" && req.method === "POST") {
      const row = { id: "bx_" + String(rows.length + 2).repeat(8), name: body.name ?? "fixture", state: "ready" };
      rows.push(row);
      return res.end(JSON.stringify({ ok: true, box: row }));
    }
    if (path === "/boxes") return res.end(JSON.stringify({ ok: true, boxes: rows, pageInfo: { nextCursor: null } }));
    if (path.endsWith("/commands")) {
      const answer = answerCommand(body.command ?? "", contents);
      if (answer.effect) effects.push({ text: answer.effect });
      return res.end(JSON.stringify({ exitCode: 0, stdout: answer.stdout, stderr: "" }));
    }
    const row = rows.find((entry) => path === "/boxes/" + entry.id || path.startsWith("/boxes/" + entry.id + "/"));
    if (row && path === "/boxes/" + row.id + "/desktop") return res.end(JSON.stringify({ ok: true, desktopUrl: "http://127.0.0.1/desktop" }));
    if (row && req.method === "PATCH" && body.name) row.name = body.name;
    res.end(JSON.stringify(row ? { ok: true, box: row } : {}));
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("the stand-in computer did not start");
  return {
    url: "http://127.0.0.1:" + address.port,
    effects,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
