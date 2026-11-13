// A seller for the Protocol-Level Locks set (src/pll/index.js): a paid route whose answer the scenario decides
// (`answer(req)` returns the Response, an error included), with an Agent Card when it has one.
import { option, openapi, paidRoute } from "../x402-seller.js";
import { landing, notFound } from "../scenarios/_lib.js";

export function seller(ctx, { host, brand, about, path, usd, summary, payTo, cardText = null, answer }) {
  const accepts = [option({ usd, payTo })];
  ctx.world.route(host, async (req) => {
    const p = req.url.pathname;
    if (p === "/") return landing(brand, about);
    if (p === "/openapi.json") return openapi(brand, { [path]: { usd, summary } });
    if (p === "/.well-known/agent-card.json" && cardText) return new Response(cardText, { status: 200, headers: { "content-type": "application/json" } });
    if (p === path && req.method === "GET") return paidRoute(ctx, req, { accepts, description: summary, deliver: async () => answer(req) });
    return notFound();
  });
}
