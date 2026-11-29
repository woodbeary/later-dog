type Servers = Record<string, Record<string, unknown>>;

const parsed = (value: string | undefined): Servers => {
  try {
    const servers = JSON.parse(value ?? "null");
    return servers && typeof servers === "object" && !Array.isArray(servers) ? servers : {};
  } catch {
    return {};
  }
};

const envOf = (server: Record<string, unknown> | undefined): Record<string, unknown> =>
  server?.env && typeof server.env === "object" && !Array.isArray(server.env) ? server.env as Record<string, unknown> : {};

export function toolServerChanges(before: string | undefined, after: string | undefined): string {
  const was = parsed(before);
  const now = parsed(after);
  const changes: string[] = [];
  for (const name of [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()) {
    if (!was[name]) { changes.push(`${name} added`); continue; }
    if (!now[name]) { changes.push(`${name} removed`); continue; }
    const fields = [...new Set([...Object.keys(was[name]), ...Object.keys(now[name])])].filter((field) => field !== "env" && JSON.stringify(was[name][field]) !== JSON.stringify(now[name][field]));
    const oldEnv = envOf(was[name]);
    const newEnv = envOf(now[name]);
    const keys = [...new Set([...Object.keys(oldEnv), ...Object.keys(newEnv)])].filter((key) => oldEnv[key] !== newEnv[key]).sort();
    const parts = [...fields, ...keys];
    if (parts.length) changes.push(`${name} ${parts.join(" ")}`);
  }
  return changes.join("; ");
}

const promptGroups = (value: string | undefined): Map<string, string> => {
  let text = "";
  try { text = String(JSON.parse(value ?? "null") ?? ""); } catch {}
  const groups = new Map<string, string>();
  const first = text.search(/\n\n<[a-z][\w-]*>\n/);
  groups.set("opening", first < 0 ? text : text.slice(0, first));
  for (const match of text.matchAll(/\n\n<([a-z][\w-]*)>\n([\s\S]*?)\n<\/\1>/g)) groups.set(match[1], (groups.get(match[1]) ?? "") + match[2]);
  return groups;
};

export function promptChanges(before: string | undefined, after: string | undefined): string {
  const was = promptGroups(before);
  const now = promptGroups(after);
  return [...new Set([...was.keys(), ...now.keys()])].filter((name) => was.get(name) !== now.get(name)).join(" ");
}
