import type { ReverseRequest } from "./work-folder-reverse.ts";
import type { CutoverRequest } from "./work-folder-cutover.ts";
import type { FolderCensusRequest } from "./work-folder-census.ts";
import { ContainerProxy } from "@cloudflare/containers";
import { WorkerEntrypoint } from "cloudflare:workers";
import { CloudHomeHost, CloudHomeHostLarge, type HomeActivityReport, type HomeSummary, type PairOutcome } from "./host.ts";
import { CloudHome } from "./cloud-home.ts";
import { HomeOutbound } from "./machine-host.ts";
import { cloudHomeListed, cloudHomeOwner, EVERY_HOME } from "./home-routing.ts";
import { CAPABILITY_CLAIMS_HEADER, edgeDeps, routeAtEdge, type EdgeEnv } from "./edge-routes.ts";
import { admitAtEdge } from "./edge-admission.ts";
import { MACHINE_LABEL, homeIdentity, machineFromHost } from "./identity.ts";
import { homeNamespace, largeHomes, type HomeSize } from "./size.ts";
import { replayable } from "./connect-retry.ts";
import { wakeResponse } from "./waking.ts";
import { placedObject, placedObjectFrom, workerColo } from "../../../../shared/placement.ts";
import { cloudHomeName, FIRST_GENERATION, homeGenerations, routedGeneration } from "./home-generations.ts";
import type { HomeIdentity } from "./identity.ts";

export { CloudHome, CloudHomeHost, CloudHomeHostLarge, ContainerProxy, HomeOutbound };

const CLIENT_IP_HEADER = "x-laterdog-client-ip";
const PAIRING_LABEL = /^[^\p{Cc}]{1,80}$/u;

function hostFor(env: Env, size: HomeSize, machineId: string) {
  const namespace = homeNamespace(env, size);
  return placedObject(namespace, machineId);
}

function cloudHomeFor(env: Env, machineId: string, callerColo: string | null | undefined, generation = FIRST_GENERATION) {
  return placedObjectFrom(env.CLOUD_HOMES, cloudHomeName(machineId, generation), callerColo);
}

async function adoptCloudHome(env: Env, identity: HomeIdentity, callerColo: string | null | undefined) {
  const generation = routedGeneration(env, identity.accountId, callerColo);
  const stub = cloudHomeFor(env, identity.machineId, callerColo, generation);
  await stub.adopt(identity, generation);
  return stub;
}

async function homeFor(env: Env, accountId: string) {
  const identity = await homeIdentity(env.HOME_SECRET, accountId, env.HOME_HOST_SUFFIX);
  const size: HomeSize = (await largeHomes(env)).has(identity.machineId) ? "large" : "standard";
  const cloud = cloudHomeListed(env, accountId);
  const colo = cloud ? await workerColo() : null;
  const generation = routedGeneration(env, accountId, colo);
  const stub = cloud ? cloudHomeFor(env, identity.machineId, colo, generation) : hostFor(env, size, identity.machineId);
  const adopt = () => (cloud ? cloudHomeFor(env, identity.machineId, colo, generation).adopt(identity, generation) : stub.adopt(identity));
  return { identity, size, cloud, stub, adopt };
}

async function adoptedHomeFor(env: Env, accountId: string) {
  const home = await homeFor(env, accountId);
  if (home.size === "large" || home.cloud) await home.adopt();
  return home;
}

async function hostForMachine(env: Env, machineId: string, callerColo: string | null | undefined) {
  const cloud = await cloudHomeOwner(env, machineId);
  if (cloud === EVERY_HOME) return cloudHomeFor(env, machineId, callerColo);
  if (cloud) return adoptCloudHome(env, cloud, callerColo);
  const owner = (await largeHomes(env)).get(machineId);
  if (!owner) return hostFor(env, "standard", machineId);
  const stub = hostFor(env, "large", machineId);
  await stub.adopt(owner);
  return stub;
}

export class WorkFolderMigrationApi extends WorkerEntrypoint<Env> {
  async reverse(accountId: string, nonce: string, request: ReverseRequest) {
    const { identity, stub } = await homeFor(this.env, accountId);
    return stub.controlWorkFolderReverse(identity.machineId, nonce, request);
  }
  async cutover(accountId: string, nonce: string, request: CutoverRequest) {
    const { identity, stub } = await homeFor(this.env, accountId);
    return stub.controlWorkFolderCutover(identity.machineId, nonce, request);
  }

  async census(accountId: string, nonce: string, request: FolderCensusRequest): Promise<ReadableStream> {
    const { identity, stub } = await homeFor(this.env, accountId);
    return stub.readWorkFolderCensus(identity.machineId, nonce, request);
  }
}

export class HomesApi extends WorkerEntrypoint<Env> {
  async open(accountId: string): Promise<HomeSummary> {
    const { identity, size, cloud, stub, adopt } = await homeFor(this.env, accountId);
    if (size === "large" || cloud) await hostFor(this.env, "standard", identity.machineId).reopen();
    await stub.reopen();
    await adopt();
    const summary = await stub.summary();
    if (!summary) throw new Error("The home could not be opened.");
    return summary;
  }

  async summary(accountId: string): Promise<HomeSummary | null> {
    const { stub } = await adoptedHomeFor(this.env, accountId);
    return stub.summary();
  }

  async activity(machineIds: string[]): Promise<HomeActivityReport[]> {
    return Promise.all(machineIds.map(async (machineId) => {
      if (!MACHINE_LABEL.test(machineId)) return { machineId, running: false, busy: null, why: "not a home machine id" };
      return { machineId, ...(await (await hostForMachine(this.env, machineId, await workerColo())).deployActivity()) };
    }));
  }

  async pair(accountId: string, input: { label: string; ttlSeconds: number }): Promise<PairOutcome> {
    if (!PAIRING_LABEL.test(input.label) || !Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < 30 || input.ttlSeconds > 600) {
      throw new Error("Invalid pairing request.");
    }
    const { stub } = await adoptedHomeFor(this.env, accountId);
    return stub.pair(input);
  }

  async remove(accountId: string): Promise<{ removed: number }> {
    const { identity, size } = await homeFor(this.env, accountId);
    const standard = hostFor(this.env, "standard", identity.machineId);
    await standard.bury();
    if ((this.env as Partial<Env>).CLOUD_HOMES) {
      for (const generation of homeGenerations(this.env, accountId)) await placedObject(this.env.CLOUD_HOMES, cloudHomeName(identity.machineId, generation)).forget();
    }
    if (size === "large" || (await standard.standing()) === "released") await hostFor(this.env, "large", identity.machineId).forget();
    return standard.remove();
  }
}

export const UNREACHED_HEADER = "x-laterdog-unreached";

function unreached(request: Request, machineId: string, error: unknown): Response {
  const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 160);
  console.error(`laterdog home ${machineId}: ${request.method} ${new URL(request.url).pathname} did not reach the home: ${reason}`);
  if (replayable(request)) {
    const waking = wakeResponse(request, "waking");
    waking.headers.set(UNREACHED_HEADER, reason);
    return waking;
  }
  return Response.json({ error: "unreached", delivered: "unknown", reason }, { status: 502, headers: { "cache-control": "no-store", [UNREACHED_HEADER]: reason } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const machineId = machineFromHost(url.hostname, env.HOME_HOST_SUFFIX);
    if (!machineId) return new Response("Not found", { status: 404 });
    const edge = env as unknown as EdgeEnv;
    const admitted = await admitAtEdge(request, { enabled: edge.EDGE_ADMISSION === "on", home: machineId, coordinator: edge.COORDINATOR, claimsHeader: CAPABILITY_CLAIMS_HEADER });
    if (admitted) return admitted;
    const routed = await routeAtEdge(request, edgeDeps(env, machineId));
    if (routed) return routed;
    const headers = new Headers(request.headers);
    headers.set(CLIENT_IP_HEADER, request.headers.get("cf-connecting-ip") ?? "");
    try {
      const stub = await hostForMachine(env, machineId, request.cf?.colo as string | undefined);
      return await stub.fetch(new Request(request, { headers }));
    } catch (error) {
      return unreached(request, machineId, error);
    }
  },
} satisfies ExportedHandler<Env>;
