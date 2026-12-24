import { describe, expect, it } from "vitest";
import { COMMAND_SHELL_LEVEL, dogExec } from "../src/box-machine";
import { flushDogWorkFoldersScript } from "../src/box-place-clean";

const childProcessModule = "node:child_process";
const fsModule = "node:fs";
const osModule = "node:os";

const dog = { name: "dog-a", uid: 30001 };

describe("how a command's first shells start on a shared computer", () => {
  it("fixes the shell level over whatever the caller sends", () => {
    const [, options] = dogExec(dog, ["true"], { SHLVL: "0", HOME: "/home/dog/box/dog-a" }, "/home/dog/box/dog-a");
    expect(options.env.SHLVL).toBe(COMMAND_SHELL_LEVEL);
  });

  it("fixes it too where a script on the box enters a dog's place itself", () => {
    expect(flushDogWorkFoldersScript(dog.name, dog.uid)).toContain(` SHLVL=${COMMAND_SHELL_LEVEL} `);
  });

  it("reads no startup file from the dog's folder before the command", async () => {
    const { spawnSync } = await import(childProcessModule);
    const { mkdtempSync, rmSync, writeFileSync } = await import(fsModule);
    const { tmpdir } = await import(osModule);
    const home = mkdtempSync(`${tmpdir()}/laterdog-first-shell-`);
    try {
      writeFileSync(`${home}/.bashrc`, "echo read-from-the-folder\n");
      const nested = (env: Record<string, string>): string =>
        spawnSync("/bin/bash", ["-c", "exec /bin/bash -c 'echo ran'"], { env: { PATH: "/usr/bin:/bin", HOME: home, SSH_CLIENT: "1", ...env }, input: "", encoding: "utf8" }).stdout;
      expect(nested({})).toContain("read-from-the-folder");
      expect(nested({ SHLVL: COMMAND_SHELL_LEVEL })).toBe("ran\n");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
