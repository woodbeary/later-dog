import { app, BrowserWindow, desktopCapturer, session, screen } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWindowCapture } from "./mac-screen-capture.mjs";
import { createMacScreenEngine, HELPER_SAYS } from "./mac-screen-engine.mjs";

const userData = fs.mkdtempSync(path.join(os.tmpdir(), "laterdog-mac-screen-"));
app.setPath("userData", userData);
app.dock?.hide();
app.on("window-all-closed", () => {});

const leave = () => {
  fs.rmSync(userData, { recursive: true, force: true });
  app.exit(0);
};

app.whenReady().then(() => {
  const engine = createMacScreenEngine({ capture: createWindowCapture({ BrowserWindow, session, desktopCapturer, screen }) });
  const stream = engine.connect();
  stream.on("data", chunk => process.stdout.write(chunk));
  stream.once("close", reason => {
    process.stderr.write(`${HELPER_SAYS}${reason}\n`);
    process.stdout.write("", leave);
  });
  process.stdin.on("data", chunk => stream.write(chunk));
  process.stdin.once("end", () => stream.destroy());
  process.once("SIGTERM", () => stream.destroy());
}, leave);
