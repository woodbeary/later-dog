#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTAINER = path.join(ROOT, "deploy/laterdog/computers/container");
const MIRROR = "https://deb.debian.org/debian/";
export const TOOLS_ROOT = "opt/laterdog-tools";
export const TOOLS_BIN = `${TOOLS_ROOT}/bin`;

export const FILES = [
  { from: "box-agent.mjs", to: "usr/local/lib/laterdog/box-agent.mjs", mode: 0o644 },
  { from: "box-shared.mjs", to: "usr/local/lib/laterdog/box-shared.mjs", mode: 0o644 },
  { from: "box-pack.mjs", to: "usr/local/lib/laterdog/box-pack.mjs", mode: 0o644 },
  { from: "box-disposable.mjs", to: "usr/local/lib/laterdog/box-disposable.mjs", mode: 0o644 },
  { from: "box-answer.mjs", to: "usr/local/lib/laterdog/box-answer.mjs", mode: 0o644 },
  { from: "enter-dog", to: "usr/local/lib/laterdog/enter-dog", mode: 0o755 },
  { from: "dog-sudo", to: "usr/local/lib/laterdog/dog-sudo", mode: 0o755 },
  { from: "dog-start", to: "usr/local/lib/laterdog/dog-start", mode: 0o755 },
  { from: "dog-env.sh", to: "usr/local/lib/laterdog/dog-env.sh", mode: 0o644 },
  { from: "dog-env.sh", to: "etc/profile.d/laterdog-dog.sh", mode: 0o644 },
  { from: "dog-apt", to: "usr/local/lib/laterdog/dog-apt", mode: 0o755 },
  { from: "dog-bin/apt", to: "usr/local/lib/laterdog/bin/apt", mode: 0o755 },
  { from: "dog-bin/apt-get", to: "usr/local/lib/laterdog/bin/apt-get", mode: 0o755 },
  { from: "dog-bin/laterdog-artifacts", to: "usr/local/lib/laterdog/bin/laterdog-artifacts", mode: 0o755 },
];

export const NETWORK_PACKAGES = [
  { file: "pool/main/n/nftables/nftables_1.1.3-1_amd64.deb", sha256: "2ddfa61baaf3a76e2c499db9e521ba6affb226f85af0b6fef739f346ac5f0c39" },
  { file: "pool/main/n/nftables/libnftables1_1.1.3-1_amd64.deb", sha256: "c7cbee3dce8452ae5c3c4269f6f52e96b896d36a46ea3c490e0e11e8ff359896" },
  { file: "pool/main/libn/libnftnl/libnftnl11_1.2.9-1_amd64.deb", sha256: "1b3eae46bfb9c6ab44e404797fb45278045f926d73974a84097ad47a3e27d983" },
  { file: "pool/main/libm/libmnl/libmnl0_1.0.5-3_amd64.deb", sha256: "4ec9c1096e0b954e3bdb03a62314ee7f49999045d3d55be3e4ded520ffc9baf5" },
  { file: "pool/main/j/jansson/libjansson4_2.14-2+b3_amd64.deb", sha256: "60707a62fe6c1228c3389b12a13ca4efd76defc5532473e547a29e99cf7d2a6e" },
  { file: "pool/main/i/iptables/libxtables12_1.8.11-2_amd64.deb", sha256: "4de5aa59faef5e98d6ba9f5f521a915be5641f224f597862f8d29e8319e8db16" },
  { file: "pool/main/i/iproute2/iproute2_6.15.0-1_amd64.deb", sha256: "7b2dcade4a83ded723fcab21c5a53c47f29352c9c5e1661a089a1e481b3fb48a" },
  { file: "pool/main/libb/libbpf/libbpf1_1.5.0-3_amd64.deb", sha256: "04c96ead3024888d80d08c8d08cc8cf4589f4614627acc69519f87ffb5adc1c2" },
  { file: "pool/main/libt/libtirpc/libtirpc3t64_1.3.6+ds-1_amd64.deb", sha256: "ef4536c09bf5063554310e22d586ae90990100ba66d2fe7c35660e9e658913b6" },
  { file: "pool/main/libt/libtirpc/libtirpc-common_1.3.6+ds-1_all.deb", sha256: "300f582e2c9151a8d329568c705cadc76252c417147312fe331c4560d2c7a6c3" },
];

export const TOOL_PACKAGES = [
  { file: "pool/main/r/rust-ripgrep/ripgrep_14.1.1-1+b4_amd64.deb", sha256: "7e0c32510c264c31335fe3b9ae37ab76dcd22f7d1627a0a08518a5bf28b17ac2" },
  { file: "pool/main/p/pcre2/libpcre2-8-0_10.46-1~deb13u3_amd64.deb", sha256: "e226f661d918f04daf38cdbc4806b7ed7d6ef95c7eb0ade692fc350e31970040" },
  { file: "pool/main/j/jq/jq_1.7.1-6+deb13u4_amd64.deb", sha256: "7350392f700e20e46b7ae174a57f54e4ea106dd559753646d629b4e618bf2bff" },
  { file: "pool/main/j/jq/libjq1_1.7.1-6+deb13u4_amd64.deb", sha256: "70bb2cbd66d5ada4349067ae9f61d0560b3b359d4203f2c051ca5773153ae0ba" },
  { file: "pool/main/libo/libonig/libonig5_6.9.9-1+b1_amd64.deb", sha256: "3abee130696244050500bcc7870e3b4cb82ddd87149ece3fd55010c3d4e1d18c" },
  { file: "pool/main/r/rust-fd-find/fd-find_10.2.0-1+b5_amd64.deb", sha256: "1554c6892db7be10d4c6bdbf19f7ad4172826a1b6d01e5cc537b81d6b02db4d1" },
  { file: "pool/main/s/sqlite3/sqlite3_3.46.1-7+deb13u2_amd64.deb", sha256: "877b00bd5ab6a3792fdffebd4aeebe0b8178df3c21f0e06f6a3c5186f7a799d9" },
  { file: "pool/main/s/sqlite3/libsqlite3-0_3.46.1-7+deb13u2_amd64.deb", sha256: "0a459adaffd901109f7811ab65f58e7a957b4907d05539cf3d1184efdcde0468" },
  { file: "pool/main/r/readline/libreadline8t64_8.2-6_amd64.deb", sha256: "eeadf2b5e755c9f183883feea2d9b5b28560284275d5f54d3e55d0923b1d0967" },
  { file: "pool/main/r/readline/readline-common_8.2-6_all.deb", sha256: "f77e8aa0bf0de618f11cb0b21658a4ed60f177d63b3cf26d7fc3706b6d0eaaa9" },
  { file: "pool/main/n/ncurses/libtinfo6_6.5+20250216-2_amd64.deb", sha256: "8b9f6a7983e9418564e48a627518de4c03917b56efe68d7f3e93bd8fffa1cc10" },
  { file: "pool/main/b/btrfs-progs/btrfs-progs_6.14-1_amd64.deb", sha256: "ae3ab86d467b8b765ea1ea3e264c11a07a6f8a73e6b3df665c787d45b9b3491f" },
  { file: "pool/main/l/lzo2/liblzo2-2_2.10-3+b1_amd64.deb", sha256: "f3032201fe2928a87e13f05ce256ff3ac2a7860c7e594dc51ae6d7348a4466ce" },
  { file: "pool/main/r/reiserfsprogs/libreiserfscore0t64_3.6.27-9_amd64.deb", sha256: "138245c2abc72dc0428328da0a5991cae176d51b20552a313f566ccbca7f8a98" },
];

export const PNPM_PACKAGE = {
  version: "10.33.0",
  url: "https://registry.npmjs.org/pnpm/-/pnpm-10.33.0.tgz",
  sha256: "bfcc1bcbad279b13a516c446a75b3c58b6904b45d57a1951411015e50b751a80",
};

export const TOOL_SYMLINKS = [
  { name: "rg", target: "/usr/bin/rg" },
  { name: "jq", target: "/usr/bin/jq" },
  { name: "fd", target: "/usr/bin/fdfind" },
  { name: "sqlite3", target: "/usr/bin/sqlite3" },
  { name: "btrfs", target: "/usr/bin/btrfs" },
  { name: "gh", target: "/usr/bin/gh" },
];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--base") options.base = value();
    else if (arg === "--to") options.to = value();
    else if (arg === "--work") options.work = value();
    else throw new Error(`unknown option ${arg}`);
  }
  if (!options.base || !options.to) throw new Error("--base <task image> and --to <registry/repository:tag> are required");
  return options;
}

export function checked(bytes, sha256, label = "package") {
  const found = createHash("sha256").update(bytes).digest("hex");
  if (found !== sha256) throw new Error(`a ${label} did not match its checksum (${found}, expected ${sha256})`);
  return bytes;
}

export async function unpackPackage(item, work, stage) {
  const response = await fetch(MIRROR + item.file, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${item.file}: ${response.status}`);
  const deb = path.join(work, path.basename(item.file));
  fs.writeFileSync(deb, checked(Buffer.from(await response.arrayBuffer()), item.sha256, "network package"));
  const parts = path.join(work, `${path.basename(item.file)}.parts`);
  fs.mkdirSync(parts);
  run("ar", ["x", deb], { cwd: parts });
  const data = fs.readdirSync(parts).find((name) => name.startsWith("data.tar"));
  if (!data) throw new Error(`${item.file} has no data part`);
  run("tar", ["-xf", path.join(parts, data), "-C", stage, "--exclude=./usr/share/doc", "--exclude=./usr/share/man", "--exclude=./usr/share/lintian"]);
}

export async function unpackPnpm(pkg, work, stage) {
  const response = await fetch(pkg.url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${pkg.url}: ${response.status}`);
  const tgz = path.join(work, `pnpm-${pkg.version}.tgz`);
  fs.writeFileSync(tgz, checked(Buffer.from(await response.arrayBuffer()), pkg.sha256, "pnpm tarball"));
  const dest = path.join(stage, TOOLS_ROOT, "pnpm");
  fs.mkdirSync(dest, { recursive: true });
  run("tar", ["-xzf", tgz, "--strip-components=1", "-C", dest]);
}

function stripGroupWorldWrite(root) {
  const rootMode = fs.lstatSync(root).mode & 0o777;
  if ((rootMode & 0o022) !== 0) fs.chmodSync(root, rootMode & ~0o022);
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    const mode = fs.lstatSync(full).mode & 0o777;
    if ((mode & 0o022) !== 0) fs.chmodSync(full, mode & ~0o022);
    if (entry.isDirectory()) stripGroupWorldWrite(full);
  }
}

export function installToolLinks(stage) {
  const binDir = path.join(stage, TOOLS_BIN);
  fs.mkdirSync(binDir, { recursive: true });
  fs.chmodSync(path.join(stage, TOOLS_ROOT), 0o755);
  fs.chmodSync(binDir, 0o755);
  for (const link of TOOL_SYMLINKS) {
    const dest = path.join(binDir, link.name);
    fs.rmSync(dest, { force: true });
    fs.symlinkSync(link.target, dest);
  }
  const pnpmShim = path.join(binDir, "pnpm");
  fs.writeFileSync(pnpmShim, '#!/bin/sh\nexec node /opt/laterdog-tools/pnpm/bin/pnpm.cjs "$@"\n');
  fs.chmodSync(pnpmShim, 0o755);
  stripGroupWorldWrite(path.join(stage, TOOLS_ROOT));
}

export async function main(argv) {
  const options = parseArgs(argv);
  const work = fs.mkdtempSync(path.join(options.work ?? os.tmpdir(), "laterdog-box-image-"));
  try {
    const stage = path.join(work, "root");
    fs.mkdirSync(stage);
    for (const item of [...NETWORK_PACKAGES, ...TOOL_PACKAGES]) await unpackPackage(item, work, stage);
    await unpackPnpm(PNPM_PACKAGE, work, stage);
    installToolLinks(stage);
    for (const file of FILES) {
      fs.mkdirSync(path.join(stage, path.dirname(file.to)), { recursive: true });
      fs.copyFileSync(path.join(CONTAINER, file.from), path.join(stage, file.to));
      fs.chmodSync(path.join(stage, file.to), file.mode);
    }
    const layer = path.join(work, "box.tar.gz");
    run("tar", ["--no-mac-metadata", "--no-xattrs", "--no-acls", "--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root", "-C", stage, "-czf", layer, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    run(process.env.CRANE ?? "crane", ["append", "--base", options.base, "--new_layer", layer, "--new_tag", options.to]);
    const digest = run(process.env.CRANE ?? "crane", ["digest", options.to]).trim();
    const repository = options.to.includes("@") ? options.to.split("@")[0] : options.to.replace(/:[^/:]+$/, "");
    const report = { base: options.base, layerBytes: fs.statSync(layer).size, image: `${repository}@${digest}`, at: new Date().toISOString() };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`box image: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
