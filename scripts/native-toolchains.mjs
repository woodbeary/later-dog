import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RUST_CRATES = ["deploy/laterdog/home-restore", "deploy/laterdog/home-save", "deploy/laterdog/work-folder-tool"];
export const GO_MODULE = "deploy/laterdog/work-folder-mount";
export const IMAGE_DOCKERFILE = "deploy/laterdog/home/Dockerfile";
export const CHECKSUMS_FILE = "scripts/native-toolchains.json";
export const TOOLCHAINS = ["rust", "go"];

const RUSTUP_TARGETS = { x64: "x86_64-unknown-linux-gnu", arm64: "aarch64-unknown-linux-gnu" };
const GO_ARCHES = { x64: "amd64", arm64: "arm64" };

export function rustChannel(text) {
  return /^\s*channel\s*=\s*"([^"]+)"\s*$/m.exec(text)?.[1];
}

export function goLine(text) {
  return /^go\s+(\S+)\s*$/m.exec(text)?.[1];
}

export function imageTags(text) {
  return { rust: /^FROM\s.*\brust:(\d+\.\d+\.\d+)\b/m.exec(text)?.[1], go: /^FROM\s.*\bgolang:(\d+\.\d+\.\d+)\b/m.exec(text)?.[1] };
}

export function readPins(root) {
  const channels = RUST_CRATES.map((crate) => {
    const file = join(root, crate, "rust-toolchain.toml");
    return { crate, channel: existsSync(file) ? rustChannel(readFileSync(file, "utf8")) : undefined };
  });
  const go = goLine(readFileSync(join(root, GO_MODULE, "go.mod"), "utf8"));
  const image = imageTags(readFileSync(join(root, IMAGE_DOCKERFILE), "utf8"));
  const rust = channels[0].channel;
  const problems = [
    ...channels.filter((pin) => !pin.channel).map((pin) => `${pin.crate} has no rust-toolchain.toml channel`),
    ...channels.filter((pin) => pin.channel && pin.channel !== rust).map((pin) => `${pin.crate} pins Rust ${pin.channel}, ${channels[0].crate} pins ${rust}`),
    ...(!go ? [`${GO_MODULE}/go.mod has no go line`] : []),
    ...(image.rust !== rust ? [`${IMAGE_DOCKERFILE} builds with rust:${image.rust ?? "?"}, the crates pin ${rust ?? "nothing"}`] : []),
    ...(image.go !== go ? [`${IMAGE_DOCKERFILE} builds with golang:${image.go ?? "?"}, ${GO_MODULE}/go.mod says go ${go ?? "nothing"}`] : []),
  ];
  return { rust, go, problems };
}

export function readChecksums(root) {
  return JSON.parse(readFileSync(join(root, CHECKSUMS_FILE), "utf8"));
}

export function downloadsFor(pins, checksums, arch) {
  const target = RUSTUP_TARGETS[arch];
  const goArch = GO_ARCHES[arch];
  if (!target || !goArch) return { error: `no pinned toolchains for the ${arch} processor; ${CHECKSUMS_FILE} covers ${Object.keys(RUSTUP_TARGETS).join(" and ")}` };
  const goFile = `go${pins.go}.linux-${goArch}.tar.gz`;
  const rustup = { url: `https://static.rust-lang.org/rustup/archive/${checksums.rustup.version}/${target}/rustup-init`, sha256: checksums.rustup.sha256?.[target] };
  const go = { url: `https://go.dev/dl/${goFile}`, sha256: checksums.go?.[goFile] };
  const missing = [...(rustup.sha256 ? [] : [`rustup-init ${checksums.rustup.version} for ${target}`]), ...(go.sha256 ? [] : [goFile])];
  if (missing.length) return { error: `${CHECKSUMS_FILE} has no SHA-256 for ${missing.join(" or ")}` };
  return { rust: rustup, go };
}

export function toolchainHomes(home = homedir(), env = process.env, go = "") {
  const cargoHome = env.CARGO_HOME || join(home, ".cargo");
  const rustupHome = env.RUSTUP_HOME || join(home, ".rustup");
  const goRoot = join(home, ".local", `go${go}`);
  return { cargoHome, rustupHome, goRoot, path: [join(cargoHome, "bin"), join(goRoot, "bin")] };
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function fetchVerified({ url, sha256: expected }, fetcher = fetch) {
  const response = await fetcher(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = sha256(bytes);
  if (actual !== expected) throw new Error(`${url} has SHA-256 ${actual}, not the committed ${expected}; nothing was installed`);
  return bytes;
}

function run(command, args, options = {}) {
  const out = spawnSync(command, args, { encoding: "utf8", ...options });
  return { code: out.status ?? 1, text: `${out.stdout ?? ""}${out.stderr ?? ""}`.trim() };
}

export function installedRust(homes, version) {
  const rustc = join(homes.cargoHome, "bin", "rustc");
  if (!existsSync(rustc)) return false;
  const seen = run(rustc, [`+${version}`, "--version"], { env: { ...process.env, CARGO_HOME: homes.cargoHome, RUSTUP_HOME: homes.rustupHome } });
  return seen.code === 0 && seen.text.startsWith(`rustc ${version} `);
}

export function installedGo(homes, version) {
  const go = join(homes.goRoot, "bin", "go");
  if (!existsSync(go)) return false;
  const seen = run(go, ["env", "GOVERSION"], { env: { ...process.env, GOTOOLCHAIN: "local" } });
  return seen.code === 0 && seen.text === `go${version}`;
}

export async function install(root, { names = TOOLCHAINS, home = homedir(), arch = process.arch, fetcher = fetch, say = console.log } = {}) {
  const pins = readPins(root);
  if (pins.problems.length) throw new Error(`the pinned versions disagree: ${pins.problems.join("; ")}`);
  const files = downloadsFor(pins, readChecksums(root), arch);
  if (files.error) throw new Error(files.error);
  const homes = toolchainHomes(home, process.env, pins.go);
  const scratch = mkdtempSync(join(home, ".native-toolchains-"));
  try {
    if (names.includes("rust")) {
      if (installedRust(homes, pins.rust)) say(`rust ${pins.rust} is already installed in ${homes.rustupHome}`);
      else {
        const rustupInit = join(scratch, "rustup-init");
        writeFileSync(rustupInit, await fetchVerified(files.rust, fetcher));
        chmodSync(rustupInit, 0o755);
        say(`rustup-init verified: ${files.rust.url} ${files.rust.sha256}`);
        const env = { ...process.env, CARGO_HOME: homes.cargoHome, RUSTUP_HOME: homes.rustupHome, RUSTUP_INIT_SKIP_PATH_CHECK: "yes" };
        const made = run(rustupInit, ["-y", "--no-modify-path", "--profile", "minimal", "--default-toolchain", pins.rust], { env, stdio: ["ignore", "inherit", "inherit"] });
        if (made.code !== 0) throw new Error(`rustup-init exited ${made.code}`);
        if (!installedRust(homes, pins.rust)) throw new Error(`rustup-init finished but rustc ${pins.rust} does not run from ${homes.cargoHome}/bin`);
        say(`rust ${pins.rust} installed in ${homes.rustupHome}, commands in ${homes.cargoHome}/bin`);
      }
    }
    if (names.includes("go")) {
      if (installedGo(homes, pins.go)) say(`go ${pins.go} is already installed in ${homes.goRoot}`);
      else {
        const archive = join(scratch, "go.tar.gz");
        writeFileSync(archive, await fetchVerified(files.go, fetcher));
        say(`go archive verified: ${files.go.url} ${files.go.sha256}`);
        const unpacked = join(scratch, "unpacked");
        mkdirSync(unpacked);
        const untar = run("tar", ["-xzf", archive, "-C", unpacked]);
        if (untar.code !== 0) throw new Error(`could not unpack ${files.go.url}: ${untar.text}`);
        mkdirSync(join(home, ".local"), { recursive: true });
        rmSync(homes.goRoot, { recursive: true, force: true });
        renameSync(join(unpacked, "go"), homes.goRoot);
        if (!installedGo(homes, pins.go)) throw new Error(`go ${pins.go} does not run from ${homes.goRoot}/bin`);
        say(`go ${pins.go} installed in ${homes.goRoot}`);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { pins, homes };
}

async function main(argv) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const [command, ...names] = argv;
  const unknown = names.filter((name) => !TOOLCHAINS.includes(name));
  if (command !== "install" || unknown.length) {
    console.error(`usage: node scripts/native-toolchains.mjs install [${TOOLCHAINS.join("] [")}]`);
    return 2;
  }
  if (process.platform !== "linux") {
    console.error(`native toolchains: the pinned toolchains are for Linux; this is ${process.platform}`);
    return 2;
  }
  await install(root, { names: names.length ? names : TOOLCHAINS });
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    console.error(`native toolchains: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
