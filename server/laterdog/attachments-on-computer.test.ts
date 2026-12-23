import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { chatAttachmentPath } from "./chat-attachments.ts";
import { computerAttachmentNote, createAttachmentCarrier, namedAttachments, pointAtComputer, type AttachmentComputer } from "./attachments-on-computer.ts";

const NAME = "9dd2572f-7a26-478a-9103-3d8eb9cd4531.m4a";
const OTHER = "8e6c1b6a-0f6d-4f43-8f5e-0c2b0f6f3b11.txt";
const DIR = "/data/.laterdog/attachments";

describe("naming a chat attachment in a computer command", () => {
  it("finds the attachments a command names, wherever the path says they live", () => {
    expect(namedAttachments(`ls -l /data/.laterdog/attachments/${NAME}; cp '/pool/slot-1/tmp/m/data/.laterdog/attachments/${NAME}' x; cat ~/attachments/${OTHER}`)).toEqual([NAME, OTHER]);
    expect(namedAttachments("ls /data/.laterdog/attachments/notes.txt")).toEqual([]);
    expect(namedAttachments(`cd ~/attachments && ls -l ${NAME} && ffprobe ${NAME}`)).toEqual([NAME]);
    expect(namedAttachments(`echo x${NAME} ${NAME}-copy`)).toEqual([]);
  });

  it("points home and engine paths at the computer's copy, and leaves the rest alone", () => {
    const command = `ls -l ${DIR}/${NAME} && ffmpeg -i "/pool/slot-1/tmp/m/data/.laterdog/attachments/${NAME}" out.wav; cat ~/attachments/${NAME} /home/dog/attachments/${NAME} ${DIR}/${OTHER}`;
    expect(pointAtComputer(command, "/home/dog", [NAME])).toBe(
      `ls -l /home/dog/attachments/${NAME} && ffmpeg -i "/home/dog/attachments/${NAME}" out.wav; cat ~/attachments/${NAME} /home/dog/attachments/${NAME} ${DIR}/${OTHER}`,
    );
  });

  it("finds, points at and names attachments stored with no extension or a long one", () => {
    const bare = "3f2c1a9e-7b6d-4e5f-8a1b-2c3d4e5f6a7b";
    const long = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d.excalidraw";
    expect(namedAttachments(`file ${DIR}/${bare}; cat ~/attachments/${long} ~/attachments/${bare}-copy`)).toEqual([bare, long]);
    expect(pointAtComputer(`make -f ${DIR}/${bare}`, "/home/dog", [bare])).toBe(`make -f /home/dog/attachments/${bare}`);
    const text = `<attached-file path="${DIR}/${bare}" name="Makefile" />`;
    expect(computerAttachmentNote(text, DIR)).toBe(`${text}\n\n[later.dog: on your cloud computer, a command that names an attached file finds it at:\n- Makefile: ~/attachments/${bare}]`);
  });

  it("tells the dog where each attached file is on its computer", () => {
    const text = `listen to this\n\n<attached-file path="${DIR}/${NAME}" name="jacob 2.m4a" />\n<attached-file path="/elsewhere/${OTHER}" name="x.txt" />`;
    expect(computerAttachmentNote(text, DIR)).toBe(`${text}\n\n[later.dog: on your cloud computer, a command that names an attached file finds it at:\n- jacob 2.m4a: ~/attachments/${NAME}]`);
    expect(computerAttachmentNote("no files here", DIR)).toBe("no files here");
  });
});

describe("an attachment read from the computer side", () => {
  let server: Server;
  let root = "";
  let remote = "";
  let attachments = "";
  let tools: typeof import("../cloud-computer-tools.ts");
  const cfg = { box: { token: "synthetic-box-key" } } as AppConfig;
  const bash = (command: string) => new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn("bash", ["-c", command], { cwd: remote, env: { PATH: process.env.PATH, HOME: remote }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
  const computer: AttachmentComputer & { writes: string[] } = {
    computerId: "cmp_fake1",
    writes: [],
    exec: (command) => bash(command),
    write: async (path, bytes) => { computer.writes.push(path); mkdirSync(dirname(join(remote, path)), { recursive: true }); writeFileSync(join(remote, path), bytes); },
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "laterdog-attach-computer-"));
    remote = join(root, "computer-home");
    attachments = join(root, "home", ".laterdog", "attachments");
    mkdirSync(remote, { recursive: true });
    mkdirSync(attachments, { recursive: true });
    writeFileSync(join(attachments, NAME), Buffer.from("voice memo bytes"));
    writeFileSync(join(attachments, OTHER), "another chat's file");
    server = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      if (!(req.url ?? "").endsWith("/commands")) { res.writeHead(404); res.end(); return; }
      res.end(JSON.stringify(await bash((JSON.parse(body) as { command: string }).command)));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture did not bind");
    vi.stubEnv("LATERDOG_BOX_API", `http://127.0.0.1:${address.port}`);
    vi.stubEnv("LATERDOG_CLOUD_BOAT_TOKEN", undefined);
    tools = await import("../cloud-computer-tools.ts");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await removeTempDir(root);
  });

  it("copies this chat's attachment to the computer when a command names it by its home path, so the command can read it", async () => {
    const carry = createAttachmentCarrier();
    const messages = [{ role: "user", text: `here <attached-file path="${join(attachments, NAME)}" name="jacob 2.m4a" />`, attachments: [{ path: join(attachments, NAME) }] }];
    const chat = { owned: (name: string) => chatAttachmentPath(join(attachments, name), attachments, messages), computer: async () => computer };
    const exec = (command: string) => tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal,
      gate: async () => ({ held: false }), assertActive: () => {},
      attachments: (_boxId, asked) => carry(asked, chat),
    }) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

    const read = JSON.parse((await exec(`cat ${join(attachments, NAME)}`)).content[0]!.text);
    expect(read).toMatchObject({ exitCode: 0, stdout: "voice memo bytes" });
    expect(readFileSync(join(remote, "attachments", NAME), "utf8")).toBe("voice memo bytes");

    const again = JSON.parse((await exec(`wc -c < ~/attachments/${NAME}`)).content[0]!.text);
    expect(again.stdout.trim()).toBe("16");
    expect(computer.writes).toEqual([`attachments/.parts/${NAME}.0000`]);
    expect(readdirSync(join(remote, "attachments", ".parts"))).toEqual([]);

    await exec(`cat ${join(attachments, OTHER)}`);
    expect(computer.writes).toEqual([`attachments/.parts/${NAME}.0000`]);
    expect(existsSync(join(remote, "attachments", OTHER))).toBe(false);
  });

  it.each([
    ["no extension", ""],
    ["a long extension", ".excalidraw"],
    ["an image", ".png"],
  ])("copies an attachment a command names by itself after moving into the folder (%s)", async (_case, extension) => {
    const name = `${randomUUID()}${extension}`;
    const source = join(attachments, name);
    writeFileSync(source, `bytes of ${name}`);
    const messages = [{ role: "user", text: `<attached-file path="${source}" name="sent${extension}" />`, attachments: [{ path: source }] }];
    const chat = { owned: (asked: string) => chatAttachmentPath(join(attachments, asked), attachments, messages), computer: async () => ({ ...computer, computerId: `cmp_bare_${name}` }) };
    const command = `cd ~/attachments && cat ${name}`;

    expect(await createAttachmentCarrier()(command, chat)).toBe(command);
    expect(await bash(command)).toMatchObject({ exitCode: 0, stdout: `bytes of ${name}` });
  });

  const owning = (source: string, on: AttachmentComputer) => {
    const messages = [{ role: "user", text: `<attached-file path="${source}" name="sent.txt" />`, attachments: [{ path: source }] }];
    return { owned: (asked: string) => chatAttachmentPath(join(attachments, asked), attachments, messages), computer: async () => on };
  };

  it("keeps what was changed in the computer's copy when a restarted home sees the file named again", async () => {
    const name = `${randomUUID()}.txt`;
    const source = join(attachments, name);
    writeFileSync(source, "original\n");
    const copy = join(remote, "attachments", name);
    const chat = owning(source, computer);
    await createAttachmentCarrier()(`cd ~/attachments && cat ${name}`, chat);
    appendFileSync(copy, "changed on the computer\n");

    for (const command of [`cd ~/attachments && cat ${name}`, `cat ~/attachments/${name}`, `cat ${source}`]) {
      await createAttachmentCarrier()(command, chat);
      expect(readFileSync(copy, "utf8")).toBe("original\nchanged on the computer\n");
    }
    expect(computer.writes.filter((path) => path.includes(name))).toHaveLength(1);

    const unanswering = { ...computer, exec: async (command: string) => command.startsWith("test -e ") ? { exitCode: null, stdout: "" } : bash(command) };
    await createAttachmentCarrier()(`cat ${source}`, owning(source, unanswering));
    expect(readFileSync(copy, "utf8")).toBe("original\nchanged on the computer\n");
  });

  it("still runs a command that only mentions an attached file's name when the file cannot be copied", async () => {
    const name = `${randomUUID()}.txt`;
    const source = join(attachments, name);
    writeFileSync(source, "bytes");
    const full: AttachmentComputer = { computerId: "cmp_full", exec: (command) => bash(command), write: async () => { throw new Error("No space left on device"); } };
    const mention = `echo done with ${name}`;
    const carry = createAttachmentCarrier();

    expect(await carry(mention, owning(source, full))).toBe(mention);
    await expect(carry(`cat ~/attachments/${name}`, owning(source, full))).rejects.toThrow("No space left on device");
    const unreachable = { ...owning(source, full), computer: async () => { throw new Error("The computer did not answer"); } };
    expect(await carry(mention, unreachable)).toBe(mention);
    await expect(carry(`cat ${source}`, unreachable)).rejects.toThrow("The computer did not answer");
    rmSync(source);
    expect(await carry(mention, owning(source, computer))).toBe(mention);

    writeFileSync(source, "bytes");
    expect(await carry(mention, owning(source, computer))).toBe(mention);
    expect(readFileSync(join(remote, "attachments", name), "utf8")).toBe("bytes");
  });

  it("leaves a command alone, without reaching for the computer, when it names no attachment this chat owns", async () => {
    let asked = 0;
    const chat = { owned: (name: string) => chatAttachmentPath(join(attachments, name), attachments, []), computer: async () => { asked += 1; return computer; } };
    const carry = createAttachmentCarrier();

    for (const command of ["ls -la ~/attachments", `cat ${OTHER}`, `cd ~/attachments && cat ${NAME}`, `resume ${randomUUID()}`]) {
      expect(await carry(command, chat)).toBe(command);
    }
    expect(asked).toBe(0);
  });

  it.each([
    ["one byte over a part", 4 * 1024 + 1],
    ["exactly three parts", 3 * 4 * 1024],
    ["many parts", 10 * 4 * 1024 + 7],
  ])("carries an attachment bigger than one write in parts and joins it on the computer (%s)", async (_case, size) => {
    const name = `${randomUUID()}.zip`;
    const source = join(attachments, name);
    const bytes = randomBytes(size);
    writeFileSync(source, bytes);
    const writeLimit = 5 * 1024;
    const capped: AttachmentComputer & { writes: Array<{ path: string; bytes: number }> } = {
      computerId: `cmp_capped_${size}`,
      writes: [],
      exec: (command) => bash(command),
      write: async (path, written) => {
        if (written.byteLength > writeLimit) throw new Error(`Files are limited to ${writeLimit} bytes.`);
        capped.writes.push({ path, bytes: written.byteLength });
        mkdirSync(dirname(join(remote, path)), { recursive: true });
        writeFileSync(join(remote, path), written);
      },
    };
    const carry = createAttachmentCarrier({ partBytes: 4 * 1024 });
    const messages = [{ role: "user", text: `<attached-file path="${source}" name="Research.zip" />`, attachments: [{ path: source }] }];
    const chat = { owned: (asked: string) => chatAttachmentPath(join(attachments, asked), attachments, messages), computer: async () => capped };

    const command = await carry(`unzip -l ${source}`, chat);

    expect(command).toBe(`unzip -l ${join(remote, "attachments", name)}`);
    expect(readFileSync(join(remote, "attachments", name)).equals(bytes)).toBe(true);
    expect(capped.writes.length).toBe(Math.ceil(size / (4 * 1024)));
    expect(capped.writes.every((write) => write.bytes <= 4 * 1024)).toBe(true);
    expect(readdirSync(join(remote, "attachments")).filter((entry) => entry !== name && entry.startsWith(name.slice(0, 8)))).toEqual([]);
    expect(existsSync(join(remote, "attachments", ".parts")) ? readdirSync(join(remote, "attachments", ".parts")) : []).toEqual([]);

    await carry(`unzip -l ${source}`, chat);
    expect(capped.writes.length).toBe(Math.ceil(size / (4 * 1024)));
  });

  it("copies an attachment once when two commands name it at the same time", async () => {
    const name = `${randomUUID()}.zip`;
    const source = join(attachments, name);
    const bytes = randomBytes(9 * 1024);
    writeFileSync(source, bytes);
    const slow: AttachmentComputer & { writes: string[] } = {
      computerId: "cmp_slow",
      writes: [],
      exec: (command) => bash(command),
      write: async (path, written) => {
        slow.writes.push(path);
        await new Promise((resolve) => setTimeout(resolve, 20));
        mkdirSync(dirname(join(remote, path)), { recursive: true });
        writeFileSync(join(remote, path), written);
      },
    };
    const carry = createAttachmentCarrier({ partBytes: 4 * 1024 });
    const messages = [{ role: "user", text: `<attached-file path="${source}" name="Research.zip" />`, attachments: [{ path: source }] }];
    const chat = { owned: (asked: string) => chatAttachmentPath(join(attachments, asked), attachments, messages), computer: async () => slow };

    const both = await Promise.all([carry(`unzip -l ${source}`, chat), carry(`du -b ${source}`, chat)]);

    expect(both).toEqual([`unzip -l ${join(remote, "attachments", name)}`, `du -b ${join(remote, "attachments", name)}`]);
    expect(slow.writes.length).toBe(3);
    expect(readFileSync(join(remote, "attachments", name)).equals(bytes)).toBe(true);
  });

  it("refuses a carried attachment that did not arrive whole, and leaves no copy behind", async () => {
    const name = `${randomUUID()}.zip`;
    const source = join(attachments, name);
    writeFileSync(source, randomBytes(9 * 1024));
    let dropped = false;
    const lossy: AttachmentComputer = {
      computerId: "cmp_lossy",
      exec: (command) => bash(command),
      write: async (path, written) => {
        mkdirSync(dirname(join(remote, path)), { recursive: true });
        writeFileSync(join(remote, path), dropped ? written : written.subarray(1));
        dropped = true;
      },
    };
    const carry = createAttachmentCarrier({ partBytes: 4 * 1024 });
    const messages = [{ role: "user", text: `<attached-file path="${source}" name="Research.zip" />`, attachments: [{ path: source }] }];
    const chat = { owned: (asked: string) => chatAttachmentPath(join(attachments, asked), attachments, messages), computer: async () => lossy };

    await expect(carry(`unzip -l ${source}`, chat)).rejects.toThrow("The attached file did not arrive whole on the cloud computer, so nothing was run");
    expect(existsSync(join(remote, "attachments", name))).toBe(false);
    expect(existsSync(join(remote, "attachments", ".parts")) ? readdirSync(join(remote, "attachments", ".parts")).filter((entry) => entry.startsWith(name)) : []).toEqual([]);
  });
});
