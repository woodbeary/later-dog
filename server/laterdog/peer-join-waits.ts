export type PeerJoin = "join" | "starting" | "on-person" | "account-wait" | "held" | "busy" | "free";

export interface PeerJoinFacts {
  generation(threadId: string): string | undefined;
  queued(requestId: string): boolean;
  joining(requestId: string): boolean;
  state(requestId: string): PeerJoin;
}

export interface SettledWait {
  requestId: string;
  state: PeerJoin;
}

interface Wait {
  threadId: string;
  generation: string;
}

const waitsFromArrival: ReadonlySet<PeerJoin> = new Set(["starting", "on-person", "held"]);
const keepsWaiting: ReadonlySet<PeerJoin> = new Set(["starting", "on-person", "account-wait", "held"]);

export class PeerJoinWaits {
  private readonly waits = new Map<string, Wait>();

  waitToJoin(requestId: string, threadId: string, generation: string | undefined, arrivedTo: PeerJoin): boolean {
    if (!generation || !waitsFromArrival.has(arrivedTo)) return false;
    this.waits.set(requestId, { threadId, generation });
    return true;
  }

  waiting(requestId: string): boolean {
    return this.waits.has(requestId);
  }

  followTurn(threadId: string, generation: string, sameRequest: boolean): string[] {
    const released: string[] = [];
    for (const [requestId, wait] of this.waits) {
      if (wait.threadId !== threadId || wait.generation === generation) continue;
      if (sameRequest) { wait.generation = generation; continue; }
      this.waits.delete(requestId);
      released.push(requestId);
    }
    return released;
  }

  due(facts: PeerJoinFacts): SettledWait[] {
    const settled: SettledWait[] = [];
    for (const [requestId, wait] of this.waits) {
      if (!facts.queued(requestId) || facts.generation(wait.threadId) !== wait.generation) { this.waits.delete(requestId); continue; }
      if (facts.joining(requestId)) continue;
      const state = facts.state(requestId);
      if (keepsWaiting.has(state)) continue;
      this.waits.delete(requestId);
      settled.push({ requestId, state });
    }
    return settled;
  }
}
