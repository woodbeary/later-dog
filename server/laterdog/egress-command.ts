import { EGRESS_HOST, EGRESS_PORT } from "./egress-frames.ts";

export const EGRESS_PROXY_URL = `http://${EGRESS_HOST}:${EGRESS_PORT}`;
export const EGRESS_WEB_PORTS: ReadonlySet<number> = new Set([80, 443]);
export const EGRESS_DIRECT_HOSTS: readonly string[] = [
  "localhost", "127.0.0.1", "::1",
  ".later.dog",
  ".anthropic.com", ".claude.ai", ".claude.com",
  ".openai.com", ".chatgpt.com",
  ".x.ai", ".cursor.com", ".cursor.sh",
  "gateway.ai.cloudflare.com", "generativelanguage.googleapis.com", "cloudcode-pa.googleapis.com", "oauth2.googleapis.com",
  "registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org",
  "deb.debian.org", "security.debian.org", "archive.ubuntu.com", "security.ubuntu.com",
  "github.com", ".github.com", ".githubusercontent.com", "gitlab.com", "bitbucket.org",
];

export interface EgressCommand {
  ready: string;
  env: readonly string[];
  exports: string;
}

export const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function bareHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
}

export function directHost(host: string, extra: Iterable<string> = []): boolean {
  const bare = bareHost(host);
  for (const entry of [...EGRESS_DIRECT_HOSTS, ...extra]) {
    const domain = bareHost(entry).replace(/^\./, "");
    if (domain && (bare === domain || bare.endsWith(`.${domain}`))) return true;
  }
  return false;
}

export function egressProxyEnv(extra: Iterable<string> = []): Record<string, string> {
  const skip = [...new Set([...EGRESS_DIRECT_HOSTS, ...extra])].join(",");
  return {
    HTTPS_PROXY: EGRESS_PROXY_URL, HTTP_PROXY: EGRESS_PROXY_URL, https_proxy: EGRESS_PROXY_URL, http_proxy: EGRESS_PROXY_URL,
    NO_PROXY: skip, no_proxy: skip, NODE_USE_ENV_PROXY: "1",
  };
}

export const EGRESS_LISTENING = `(: </dev/tcp/${EGRESS_HOST}/${EGRESS_PORT}) 2>/dev/null`;

export const startEgressDaemon = (path: string) => `setsid -f nohup node ${shellQuote(path)} daemon >/dev/null 2>&1 </dev/null`;

export function egressCommand(path: string, extra: Iterable<string> = []): EgressCommand {
  const env = egressProxyEnv(extra);
  return {
    ready: [
      "laterdog_egress=",
      `if ${EGRESS_LISTENING}; then laterdog_egress=1; elif test -f ${shellQuote(path)} && command -v setsid >/dev/null; then ${startEgressDaemon(path)}; ` +
        `for _ in $(seq 1 20); do sleep 0.1; if ${EGRESS_LISTENING}; then laterdog_egress=1; break; fi; done; fi`,
    ].join("\n"),
    env: Object.entries(env).map(([name, value]) => `\${laterdog_egress:+${name}=${value}}`),
    exports: `if test -n "$laterdog_egress"; then export ${Object.entries(env).map(([name, value]) => `${name}=${shellQuote(value)}`).join(" ")}; fi`,
  };
}

export function withEgressExports(command: string, proxy: EgressCommand): string {
  return `${proxy.ready}\n${proxy.exports}\n${command}`;
}
