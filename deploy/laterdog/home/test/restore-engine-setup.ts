import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CRATE = join(import.meta.dirname, "..", "..", "home-restore");
const SAVE_CRATE = join(import.meta.dirname, "..", "..", "home-save");

export function cargo(): string {
  const candidates = [process.env.CARGO, join(process.env.CARGO_HOME ?? join(homedir(), ".cargo"), "bin", "cargo"), "cargo"].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) if (spawnSync(candidate, ["--version"]).status === 0) return candidate;
  throw new Error("The restore engine tests need Rust's cargo: install Rust, or set CARGO (and CARGO_HOME, RUSTUP_HOME) to an existing toolchain");
}

function built(crate: string, name: string, variable: string) {
  if (process.env[variable] && existsSync(process.env[variable]!)) return;
  const build = spawnSync(cargo(), ["build", "--release", "--locked"], { cwd: crate, stdio: ["ignore", "inherit", "inherit"] });
  if (build.status !== 0) throw new Error(`${name} did not build`);
  process.env[variable] = join(crate, "target", "release", name);
}

export default function setup() {
  built(CRATE, "laterdog-restore", "LATERDOG_RESTORE_ENGINE");
  built(SAVE_CRATE, "laterdog-save", "LATERDOG_SAVE_ENGINE_BINARY");
}
