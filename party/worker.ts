import { routePartykitRequest } from "partyserver";
import type KaraokeRoom from "./index";
import type Registry from "./registry";
import type SearchEndpoint from "./search";
import type TokenEndpoint from "./token";

export { default as KaraokeRoom } from "./index";
export { default as Registry } from "./registry";
export { default as SearchEndpoint } from "./search";
export { default as TokenEndpoint } from "./token";

export interface Env extends Record<string, unknown> {
  Main: DurableObjectNamespace<KaraokeRoom>;
  Registry: DurableObjectNamespace<Registry>;
  Token: DurableObjectNamespace<TokenEndpoint>;
  Search: DurableObjectNamespace<SearchEndpoint>;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return (await routePartykitRequest(request, env)) ?? new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
