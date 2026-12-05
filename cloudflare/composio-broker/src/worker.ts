import { WorkerEntrypoint } from "cloudflare:workers";
import broker from "./index";
import { installHome, type HomeInstallation } from "./homes";

export class HomesApi extends WorkerEntrypoint<Env> {
  install(accountId: string, tokenHash: string): Promise<HomeInstallation> {
    return installHome(this.env.DB, accountId, tokenHash);
  }
}

export default broker;
