import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

globalThis.__filename ??= fileURLToPath(import.meta.url);
globalThis.__dirname ??= dirname(globalThis.__filename);
