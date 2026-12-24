import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { readTapLabels } from "../server/laterdog/tap-labels.ts";

const dataDir = resolve(process.argv[2] ?? process.env.LATERDOG_HOME ?? join(homedir(), ".laterdog"));
for (const label of readTapLabels(dataDir)) process.stdout.write(`${JSON.stringify(label)}\n`);
