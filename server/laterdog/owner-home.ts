import { z } from "zod";
import { readCapped } from "./cloud-computers.ts";
import { trialUsage, type IncludedTrial } from "./included-trial.ts";

export const OWNER_KNOWN_MS = 15 * 60_000;
export const OWNER_RETRY_MS = 60_000;
const TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const usageAnswer = z.object({ owner: z.boolean() });

export interface OwnerHomeDeps {
  fetch?: typeof fetch;
  now?: () => number;
  trial?: () => IncludedTrial | null;
}

interface Known {
  token: string;
  owner: boolean;
  until: number;
}

class AnswerTooLarge extends Error {}

export function createOwnerHome(deps: OwnerHomeDeps = {}): () => Promise<boolean> {
  const send = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const trialOf = deps.trial ?? trialUsage;
  let known: Known | undefined;
  let asking: Promise<boolean> | undefined;

  const remember = (token: string, owner: boolean, forMs: number) => {
    known = { token, owner, until: now() + forMs };
    return owner;
  };

  async function ask(trial: IncludedTrial): Promise<boolean> {
    const lastKnown = known?.token === trial.token && known.owner;
    try {
      const response = await send(`${trial.api}/usage?days=1`, {
        headers: { authorization: `Bearer ${trial.token}`, accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 401 || response.status === 404) return remember(trial.token, false, OWNER_KNOWN_MS);
      if (!response.ok) return remember(trial.token, lastKnown, OWNER_RETRY_MS);
      const body = await readCapped(response, MAX_ANSWER_BYTES, () => new AnswerTooLarge());
      const parsed = usageAnswer.safeParse(JSON.parse(body.toString("utf8")));
      return parsed.success
        ? remember(trial.token, parsed.data.owner, OWNER_KNOWN_MS)
        : remember(trial.token, lastKnown, OWNER_RETRY_MS);
    } catch {
      return remember(trial.token, lastKnown, OWNER_RETRY_MS);
    }
  }

  return async () => {
    const trial = trialOf();
    if (!trial) return false;
    if (known?.token === trial.token && now() < known.until) return known.owner;
    asking ??= ask(trial).finally(() => { asking = undefined; });
    return asking;
  };
}

export const ownerHome = createOwnerHome();
