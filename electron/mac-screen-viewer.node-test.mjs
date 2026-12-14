import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { macScreenViewerTarget } = require("./mac-screen-viewer.cjs");

const MAC = "4f0e2b8a-3c1d-4e5f-8a9b-0c1d2e3f4a5b";
const LINK = `/api/computer-screens/desktop/${MAC}/1999999999.${"A".repeat(43)}/`;
const HOME = "https://jo-home.later.dog";
const page = (hash, origin = HOME, path = "/desktop-viewer") => `${origin}${path}#${hash}`;
const screen = new URLSearchParams({ screen: LINK, user: "jo", name: "Jo's Mac mini" }).toString();

test("opens a Mac's screen page from the Cloud page that asked, named for that Mac", () => {
  assert.deepEqual(macScreenViewerTarget(page(screen), `${HOME}/chat/rex`), { url: page(screen), contextId: `mac-screen:${MAC}` });
  assert.deepEqual(macScreenViewerTarget(page(screen, "http://127.0.0.1:8787"), "http://127.0.0.1:8787/"), {
    url: page(screen, "http://127.0.0.1:8787"), contextId: `mac-screen:${MAC}`,
  });
});

test("opens a dog's screen on the personal box from the Cloud page that asked, as that dog's own viewer", () => {
  const DOG = "68c2e89e-6ee5-42cd-b989-14281015611c";
  const box = new URLSearchParams({ screen: `/api/box-screens/desktop/${DOG}/1999999999.${"B".repeat(43)}/`, name: "heloc" }).toString();
  assert.deepEqual(macScreenViewerTarget(page(box), `${HOME}/chat/heloc`), { url: page(box), contextId: DOG });
  assert.throws(() => macScreenViewerTarget(page(box, "https://other.later.dog"), `${HOME}/`), /opens only from the later.dog Cloud/);
  const wrong = new URLSearchParams({ screen: `/api/box-screens/desktop/${DOG}/1999999999.short/` }).toString();
  assert.throws(() => macScreenViewerTarget(page(wrong), `${HOME}/`), /not a screen link/);
});

test("refuses a screen page on any other origin than the page asking", () => {
  assert.throws(() => macScreenViewerTarget(page(screen, "https://other.later.dog"), `${HOME}/`), /opens only from the later.dog Cloud/);
  assert.throws(() => macScreenViewerTarget(page(screen, "https://jo-home.later.dog.evil"), `${HOME}/`), /opens only from the later.dog Cloud/);
  assert.throws(() => macScreenViewerTarget(page(screen), "not a page"), /can't open a Mac's screen/);
});

test("refuses anything that is not a Mac screen page", () => {
  const bad = [
    page(screen, HOME, "/"),
    page(screen, HOME, "/desktop-viewer/"),
    `${HOME}/desktop-viewer?x=1#${screen}`,
    page(`target=local/shared&${screen}`),
    page(new URLSearchParams({ screen: `https://evil.example${LINK}` }).toString()),
    page(new URLSearchParams({ screen: LINK.replace(/\/$/, "/websockify") }).toString()),
    page(new URLSearchParams({ screen: LINK.replace(MAC, "not-a-mac") }).toString()),
    page("name=jo"),
  ];
  for (const url of bad) assert.throws(() => macScreenViewerTarget(url, `${HOME}/`), /not a screen link/, url);
  assert.throws(() => macScreenViewerTarget(`http://jo-home.later.dog/desktop-viewer#${screen}`, "http://jo-home.later.dog/"), /HTTPS/);
});
