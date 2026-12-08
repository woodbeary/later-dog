import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GO_MODULE, RUST_CRATES, readPins, toolchainHomes } from "./native-toolchains.mjs";

export const FOLDER_TOOL_CRATE = "deploy/laterdog/work-folder-tool";
export const FOLDER_TOOL_BINARY = "target/release/laterdog-folder";
export const FOLDER_TOOL_TESTS = ["server/laterdog/folder-tool-parity.test.ts", "server/laterdog/engine-folder-sync.native.test.ts"];
export const KERNEL_FUSE_TEST = "TestActualKernelMount";
const CAP_SYS_ADMIN = 21n;
const FUSERMOUNTS = ["/usr/bin/fusermount3", "/bin/fusermount3", "/usr/bin/fusermount", "/bin/fusermount"];

export function cargoCounts(output) {
  const counts = { passed: 0, failed: 0, ignored: 0, results: 0 };
  for (const found of output.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored;/gm)) {
    counts.passed += Number(found[1]);
    counts.failed += Number(found[2]);
    counts.ignored += Number(found[3]);
    counts.results += 1;
  }
  return counts;
}

function skipReason(lines, at) {
  const logged = /^\s+\S+\.go:\d+: (.*)$/;
  for (let index = at - 1; index >= 0 && !/^=== (RUN|CONT|PAUSE)/.test(lines[index]); index--) {
    const found = logged.exec(lines[index]);
    if (found) return found[1];
  }
  return logged.exec(lines[at + 1] ?? "")?.[1] ?? "";
}

export function goResults(output) {
  const lines = output.split("\n");
  const passed = [];
  const failed = [];
  const skipped = [];
  for (const [index, line] of lines.entries()) {
    const found = /^--- (PASS|FAIL|SKIP): (\S+)/.exec(line);
    if (!found) continue;
    if (found[1] === "PASS") passed.push(found[2]);
    else if (found[1] === "FAIL") failed.push(found[2]);
    else skipped.push({ name: found[2], reason: skipReason(lines, index) });
  }
  return { passed, failed, skipped, packageFailed: /^FAIL\s/m.test(output) };
}

export function capabilityBits(status, field) {
  const hex = new RegExp(`^${field}:\\s*([0-9a-f]+)$`, "m").exec(status)?.[1];
  return hex ? BigInt(`0x${hex}`) : 0n;
}

export function kernelFuse({ devFuse, status, setuidFusermount }) {
  const effective = (capabilityBits(status, "CapEff") >> CAP_SYS_ADMIN) & 1n;
  const bounding = (capabilityBits(status, "CapBnd") >> CAP_SYS_ADMIN) & 1n;
  if (!devFuse) return { ok: false, why: "this machine has no usable /dev/fuse" };
  if (effective) return { ok: true, why: "" };
  if (setuidFusermount && bounding) return { ok: true, why: "" };
  return { ok: false, why: `mounting FUSE needs CAP_SYS_ADMIN${setuidFusermount ? "" : " or a setuid fusermount"}, and this run holds no capabilities${setuidFusermount ? " (its bounding set is empty, so setuid fusermount gains none)" : ""}` };
}

export function probeKernelFuse() {
  let devFuse = false;
  try {
    accessSync("/dev/fuse", constants.R_OK | constants.W_OK);
    devFuse = true;
  } catch {}
  const status = existsSync("/proc/self/status") ? readFileSync("/proc/self/status", "utf8") : "";
  const setuidFusermount = FUSERMOUNTS.some((path) => {
    try {
      const seen = statSync(path);
      return seen.uid === 0 && (seen.mode & 0o4000) !== 0;
    } catch { return false; }
  });
  return kernelFuse({ devFuse, status, setuidFusermount });
}

export function folderToolCounts(report, files = FOLDER_TOOL_TESTS, root = "") {
  const results = Array.isArray(report?.testResults) ? report.testResults : [];
  const named = (file) => results.find((entry) => (entry.name ?? "").replace(`${root}/`, "") === file || (entry.name ?? "").endsWith(`/${file}`));
  const tests = results.flatMap((entry) => entry.assertionResults ?? []);
  return {
    passed: tests.filter((test) => test.status === "passed").length,
    failed: tests.filter((test) => test.status === "failed").length,
    skipped: tests.filter((test) => !["passed", "failed"].includes(test.status)).length,
    files: files.filter((file) => (named(file)?.assertionResults ?? []).some((test) => test.status === "passed")).length,
    missing: files.filter((file) => !(named(file)?.assertionResults ?? []).some((test) => test.status === "passed")),
  };
}

export function summary({ toolchains, crates, go, kernel, folder }) {
  const problems = [];
  const lines = [];
  if (toolchains.problems.length) problems.push(...toolchains.problems);
  else lines.push(`toolchains rust ${toolchains.rust} and go ${toolchains.go} match the image`);
  if (crates) {
    const total = crates.reduce((sum, crate) => ({ passed: sum.passed + crate.counts.passed, failed: sum.failed + crate.counts.failed, ignored: sum.ignored + crate.counts.ignored }), { passed: 0, failed: 0, ignored: 0 });
    for (const crate of crates) {
      lines.push(`cargo test ${crate.crate}: ${crate.counts.passed} passed, ${crate.counts.failed} failed, ${crate.counts.ignored} ignored, exit ${crate.code}`);
      if (crate.code !== 0 || crate.counts.failed) problems.push(`cargo test --locked failed in ${crate.crate}`);
      if (!crate.counts.passed) problems.push(`cargo test --locked ran no tests in ${crate.crate}`);
      if (crate.counts.ignored) problems.push(`cargo test --locked ignored ${crate.counts.ignored} test(s) in ${crate.crate}`);
    }
    lines.push(`cargo ${total.passed} passed, ${total.failed} failed, ${total.ignored} ignored in ${crates.length} crates`);
  }
  if (go) {
    const allowed = go.results.skipped.filter((test) => test.name === KERNEL_FUSE_TEST && !kernel.ok);
    const unexpected = go.results.skipped.filter((test) => !allowed.includes(test));
    const notRun = allowed.map((test) => `${test.name} (${kernel.why})`);
    lines.push(`go ${go.results.passed.length} passed, ${go.results.failed.length} failed, ${go.results.skipped.length} not run${notRun.length ? `: ${notRun.join(", ")}` : ""}`);
    if (go.code !== 0 || go.results.failed.length || go.results.packageFailed) problems.push(`go test failed in ${GO_MODULE}${go.results.failed.length ? `: ${go.results.failed.join(", ")}` : ""}`);
    if (!go.results.passed.length) problems.push(`go test ran no tests in ${GO_MODULE}`);
    if (kernel.ok && !go.results.passed.includes(KERNEL_FUSE_TEST)) problems.push(`${KERNEL_FUSE_TEST} did not pass on a machine that can mount FUSE`);
    for (const test of unexpected) problems.push(`go test skipped ${test.name}${test.reason ? ` (${test.reason})` : ""}`);
  }
  if (folder) {
    lines.push(`folder tool ${folder.counts.passed} passed, ${folder.counts.failed} failed, ${folder.counts.skipped} skipped in ${folder.counts.files} files`);
    if (folder.build !== 0) problems.push(`cargo build --release --locked failed in ${FOLDER_TOOL_CRATE}`);
    if (folder.code !== 0 || folder.counts.failed) problems.push("the folder tool tests failed");
    if (folder.counts.skipped) problems.push(`${folder.counts.skipped} folder tool test(s) skipped`);
    for (const file of folder.counts.missing) problems.push(`${file} ran no passing test`);
  }
  return [...lines.map((line) => `native: ${line}`), ...problems.map((problem) => `native: problem: ${problem}`)];
}

function step(say, title, command, args, options) {
  say(`\n$ ${title}`);
  const out = spawnSync(command, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...options });
  const text = `${out.stdout ?? ""}${out.stderr ?? ""}`;
  say(text.trimEnd());
  if (out.error) say(String(out.error.message));
  return { code: out.status ?? 1, text };
}

export function nativeEnv(root, env = process.env, home = homedir()) {
  const pins = readPins(root);
  const homes = toolchainHomes(home, env, pins.go);
  return { ...env, PATH: [...homes.path, env.PATH ?? ""].join(delimiter), CARGO_HOME: homes.cargoHome, RUSTUP_HOME: homes.rustupHome, GOTOOLCHAIN: "local", GOWORK: "off", GOFLAGS: "-mod=readonly", CARGO_TERM_COLOR: "never" };
}

export function runNative(root, { say = console.log } = {}) {
  const pins = readPins(root);
  const env = nativeEnv(root);
  const problems = [...pins.problems];
  if (process.platform !== "linux") problems.push(`the native tools build and test on Linux only; this is ${process.platform}`);
  for (const crate of RUST_CRATES) {
    const seen = step(say, `rustc --version (${crate})`, "rustc", ["--version"], { cwd: join(root, crate), env });
    if (!seen.text.startsWith(`rustc ${pins.rust} `)) problems.push(`rustc in ${crate} is ${seen.text.split("\n")[0] || "missing"}, not ${pins.rust}: run node scripts/native-toolchains.mjs install`);
  }
  const goVersion = step(say, "go env GOVERSION", "go", ["env", "GOVERSION"], { cwd: join(root, GO_MODULE), env });
  if (goVersion.text.trim() !== `go${pins.go}`) problems.push(`go is ${goVersion.text.trim().split("\n")[0] || "missing"}, not go${pins.go}: run node scripts/native-toolchains.mjs install`);
  const toolchains = { rust: pins.rust, go: pins.go, problems };
  if (problems.length) return summary({ toolchains });
  const crates = RUST_CRATES.map((crate) => {
    const ran = step(say, `cargo test --locked (${crate})`, "cargo", ["test", "--locked"], { cwd: join(root, crate), env });
    return { crate, code: ran.code, counts: cargoCounts(ran.text) };
  });
  const kernel = probeKernelFuse();
  say(`\nkernel FUSE test: ${kernel.ok ? "this machine can mount FUSE, so it runs" : `not run: ${kernel.why}`}`);
  const goRun = step(say, "go test -count=1 -v ./...", "go", ["test", "-count=1", "-v", "./..."], { cwd: join(root, GO_MODULE), env: { ...env, ...(kernel.ok ? { LATERDOG_TEST_KERNEL_FUSE: "1" } : {}) } });
  const go = { code: goRun.code, results: goResults(goRun.text) };
  const build = step(say, `cargo build --release --locked (${FOLDER_TOOL_CRATE})`, "cargo", ["build", "--release", "--locked"], { cwd: join(root, FOLDER_TOOL_CRATE), env });
  const binary = join(root, FOLDER_TOOL_CRATE, FOLDER_TOOL_BINARY);
  const reports = mkdtempSync(join(tmpdir(), "native-folder-tool-"));
  const reportFile = join(reports, "report.json");
  let folder;
  try {
    const tested = build.code === 0
      ? step(say, `vitest run ${FOLDER_TOOL_TESTS.join(" ")}`, "pnpm", ["exec", "vitest", "run", ...FOLDER_TOOL_TESTS, "--reporter=default", "--reporter=json", `--outputFile.json=${reportFile}`], { cwd: root, env: { ...env, LATERDOG_FOLDER_TOOL_TEST_BIN: binary } })
      : { code: 1, text: "" };
    const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : null;
    folder = { build: build.code, code: tested.code, counts: folderToolCounts(report, FOLDER_TOOL_TESTS, root) };
  } finally {
    rmSync(reports, { recursive: true, force: true });
  }
  return summary({ toolchains, crates, go, kernel, folder });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const lines = runNative(root);
  console.log(`\n${lines.join("\n")}`);
  process.exit(lines.some((line) => line.startsWith("native: problem:")) ? 1 : 0);
}
