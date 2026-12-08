import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CHECKSUMS_FILE, GO_MODULE, IMAGE_DOCKERFILE, RUST_CRATES, downloadsFor, fetchVerified, goLine, imageTags, install, readChecksums, readPins, rustChannel, sha256, toolchainHomes } from "./native-toolchains.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function copyPins() {
  const dir = mkdtempSync(join(tmpdir(), "native-pins-"));
  scratch.push(dir);
  for (const file of [IMAGE_DOCKERFILE, CHECKSUMS_FILE, join(GO_MODULE, "go.mod"), ...RUST_CRATES.map((crate) => join(crate, "rust-toolchain.toml"))]) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    cpSync(join(root, file), join(dir, file));
  }
  return dir;
}

describe("native toolchain pins", () => {
  it("pins every Rust crate and the Go module to the versions the home image builds with", () => {
    const pins = readPins(root);
    expect(pins.problems).toEqual([]);
    const image = imageTags(readFileSync(join(root, IMAGE_DOCKERFILE), "utf8"));
    expect(image.rust).toMatch(/^\d+\.\d+\.\d+$/);
    expect(image.go).toMatch(/^\d+\.\d+\.\d+$/);
    for (const crate of RUST_CRATES) expect(rustChannel(readFileSync(join(root, crate, "rust-toolchain.toml"), "utf8")), crate).toBe(image.rust);
    expect(goLine(readFileSync(join(root, GO_MODULE, "go.mod"), "utf8"))).toBe(image.go);
    expect(readFileSync(join(root, GO_MODULE, "build.sh"), "utf8")).toContain(`test "$(go env GOVERSION)" = go${image.go} `);
  });

  it("names each disagreement between the image, the crates and go.mod", () => {
    const dir = copyPins();
    writeFileSync(join(dir, RUST_CRATES[1], "rust-toolchain.toml"), '[toolchain]\nchannel = "1.85.0"\n');
    const dockerfile = join(dir, IMAGE_DOCKERFILE);
    writeFileSync(dockerfile, readFileSync(dockerfile, "utf8").replace(/golang:\d+\.\d+\.\d+/, "golang:1.20.0"));
    const problems = readPins(dir).problems;
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/home-save pins Rust 1\.85\.0/);
    expect(problems[1]).toMatch(/builds with golang:1\.20\.0, deploy\/laterdog\/work-folder-mount\/go\.mod says go/);
    rmSync(join(dir, RUST_CRATES[2], "rust-toolchain.toml"));
    expect(readPins(dir).problems).toContain("deploy/laterdog/work-folder-tool has no rust-toolchain.toml channel");
  });

  it("holds a committed SHA-256 for the official rustup-init and Go archive on both processors the machines use", () => {
    const pins = readPins(root);
    const checksums = readChecksums(root);
    for (const arch of ["x64", "arm64"]) {
      const files = downloadsFor(pins, checksums, arch);
      expect(files.error, arch).toBeUndefined();
      expect(files.rust.url).toMatch(new RegExp(`^https://static\\.rust-lang\\.org/rustup/archive/${checksums.rustup.version}/(x86_64|aarch64)-unknown-linux-gnu/rustup-init$`));
      expect(files.go.url).toBe(`https://go.dev/dl/go${pins.go}.linux-${arch === "x64" ? "amd64" : "arm64"}.tar.gz`);
      for (const file of [files.rust, files.go]) expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(downloadsFor(pins, checksums, "ppc64").error).toMatch(/no pinned toolchains/);
    expect(downloadsFor({ ...pins, go: "1.0.0" }, checksums, "x64").error).toBe(`${CHECKSUMS_FILE} has no SHA-256 for go1.0.0.linux-amd64.tar.gz`);
  });

  it("refuses a download whose SHA-256 differs from the committed one", async () => {
    const bytes = Buffer.from("rustup-init");
    const answer = (body: Buffer, status = 200) => (async () => new Response(body, { status })) as never;
    expect(await fetchVerified({ url: "https://x.invalid/a", sha256: sha256(bytes) }, answer(bytes))).toEqual(bytes);
    await expect(fetchVerified({ url: "https://x.invalid/a", sha256: "0".repeat(64) }, answer(bytes))).rejects.toThrow(/not the committed 0{64}; nothing was installed/);
    await expect(fetchVerified({ url: "https://x.invalid/a", sha256: sha256(bytes) }, answer(bytes, 404))).rejects.toThrow(/HTTP 404/);
  });

  it("installs nothing when a download fails its check, and keeps everything under the given home", async () => {
    const home = mkdtempSync(join(tmpdir(), "native-home-"));
    scratch.push(home);
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      return new Response(Buffer.from("tampered"));
    }) as never;
    await expect(install(root, { names: ["go"], home, arch: "x64", fetcher, say: () => {} })).rejects.toThrow(/nothing was installed/);
    await expect(install(root, { names: ["rust"], home, arch: "x64", fetcher, say: () => {} })).rejects.toThrow(/nothing was installed/);
    expect(urls.map((url) => new URL(url).host)).toEqual(["go.dev", "static.rust-lang.org"]);
    expect(readdirSync(home)).toEqual([]);
    const homes = toolchainHomes(home, {}, readPins(root).go);
    expect(homes.cargoHome).toBe(join(home, ".cargo"));
    expect(homes.rustupHome).toBe(join(home, ".rustup"));
    expect(homes.goRoot).toBe(join(home, ".local", `go${readPins(root).go}`));
  });
});
