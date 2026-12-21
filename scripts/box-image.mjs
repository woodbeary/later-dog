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

export function checked(bytes, sha256) {
  const found = createHash("sha256").update(bytes).digest("hex");
  if (found !== sha256) throw new Error(`a network package did not match its checksum (${found}, expected ${sha256})`);
  return bytes;
}

export async function unpackPackage(item, work, stage) {
  const response = await fetch(MIRROR + item.file, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${item.file}: ${response.status}`);
  const deb = path.join(work, path.basename(item.file));
  fs.writeFileSync(deb, checked(Buffer.from(await response.arrayBuffer()), item.sha256));
  const parts = path.join(work, `${path.basename(item.file)}.parts`);
  fs.mkdirSync(parts);
  run("ar", ["x", deb], { cwd: parts });
  const data = fs.readdirSync(parts).find((name) => name.startsWith("data.tar"));
  if (!data) throw new Error(`${item.file} has no data part`);
  run("tar", ["-xf", path.join(parts, data), "-C", stage, "--exclude=./usr/share/doc", "--exclude=./usr/share/man", "--exclude=./usr/share/lintian"]);
}

export async function main(argv) {
  const options = parseArgs(argv);
  const work = fs.mkdtempSync(path.join(options.work ?? os.tmpdir(), "laterdog-box-image-"));
  try {
    const stage = path.join(work, "root");
    fs.mkdirSync(stage);
    for (const item of NETWORK_PACKAGES) await unpackPackage(item, work, stage);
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
