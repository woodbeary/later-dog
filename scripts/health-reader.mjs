import { homedir } from "node:os";
import { join } from "node:path";
import { MY_HOME_SESSION } from "./dev-connect.mjs";
import { readSession } from "./dev-home-proxy.mjs";

export const KEY_PATH = "/api/health-reader/key";

export const USAGE = `usage: node scripts/health-reader.mjs <mint|revoke> [--session <file> | --home test-<name>]

  mint     make the home's health reader key, replacing any earlier one, and write it to stdout,
           which must be a pipe: node scripts/health-reader.mjs mint | pnpm exec wrangler secret put HOME_HEALTH_KEY --config cloudflare/release-runner/wrangler.jsonc
  revoke   remove the key; whatever held it reads nothing more

The key reads only GET /api/health and GET /api/diagnostics of this one home.`;

export function parseArgs(argv, env = process.env) {
  const [command, ...rest] = argv;
  if (command !== "mint" && command !== "revoke") return USAGE;
  let file = MY_HOME_SESSION;
  while (rest.length) {
    const flag = rest.shift();
    const value = rest.shift();
    if (!value) return `${flag} needs a value\n\n${USAGE}`;
    if (flag === "--session") file = value;
    else if (flag === "--home" && /^test-[a-z0-9-]+$/.test(value)) file = join(env.LATERDOG_TEST_HOME_DIR ?? join(homedir(), ".laterdog-test-home"), `${value}.session.json`);
    else return `${flag} ${value} is not an option\n\n${USAGE}`;
  }
  return { command, file };
}

export async function healthReaderKey({ command, file, fetchImpl = fetch, out, isTTY }) {
  if (command === "mint" && isTTY) throw new Error("mint writes the key only into a pipe, never onto a screen; pipe it into wrangler secret put");
  const home = readSession(file);
  const response = await fetchImpl(new URL(KEY_PATH, home.url.origin), { method: command === "mint" ? "POST" : "DELETE", headers: { authorization: `Bearer ${home.token}` } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`the home answered ${response.status}: ${body.error ?? "no reason"}`);
  if (command === "mint") out(body.key);
  return { origin: home.url.origin, command };
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  if (typeof options === "string") {
    process.stderr.write(`${options}\n`);
    process.exitCode = 2;
  } else {
    healthReaderKey({ ...options, out: (key) => process.stdout.write(key), isTTY: process.stdout.isTTY === true })
      .then(({ origin, command }) => process.stderr.write(`health reader key ${command === "mint" ? "made" : "removed"} on ${origin}\n`))
      .catch((error) => {
        process.stderr.write(`health reader: ${error.message}\n`);
        process.exitCode = 1;
      });
  }
}
