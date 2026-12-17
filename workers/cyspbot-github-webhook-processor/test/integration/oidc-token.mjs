import { WorkerEntrypoint } from "cloudflare:workers";

export default class OidcToken extends WorkerEntrypoint {
  getToken() {
    return "eyJ.integration.workload.identity";
  }
}
