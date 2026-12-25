// Search ranked by meaning: TypeSafe's Jev scores how well each of the best keyword matches answers what
// the person or agent asked ("is this token safe?" puts a token checker first even when its description
// says "honeypot", not "safe"). One request for up to 40 candidates; answers cached per query for 10 minutes.
// Off without TYPESAFE_API_KEY. A lost connection, no (readable) answer in time, a 429 or a 5xx gets up to two more tries, all
// of it within totalMs; then the keyword order stays, without a relevance. (On 24 Dec 2026 three of ten searches in one second
// lost their connection, and one of those three put the wrong service first.)
const API = "https://api.typesafe.ai/v1/systemone";
const LEVELS = [
  "Unrelated: does something else than what the query asks",
  "Loosely related: same area, but not what the query asks",
  "Partly answers the query",
  "Does exactly what the query asks",
];

const TRIES = 3;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

export function createRanker({ apiKey = process.env.TYPESAFE_API_KEY, fetch: fetchImpl = globalThis.fetch, timeoutMs = 2500, totalMs = 6000, sleep = pause, max = 40, model = process.env.JEV_MODEL || "jev-latest", now = () => Date.now(), log = console } = {}) {
  const cache = new Map(); // `${query}\n${urls}` -> { at, scores }
  const enabled = Boolean(apiKey) && process.env.JEV_CHECK !== "off";

  // The answers to one request, or null. The wait between two tries grows and differs per search, so searches that
  // failed together don't come back together.
  async function ask(body) {
    const end = now() + totalMs;
    let why = "";
    for (let i = 1; i <= TRIES; i++) {
      let asked = 0;
      try {
        const res = await fetchImpl(API, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, end - now()))),
        });
        if (res.ok) return (await res.json())?.answers ?? {};
        why = `HTTP ${res.status}`;
        if (res.status !== 429 && res.status < 500) break;
        asked = 1000 * Number(res.headers.get("retry-after")) || 0;
      } catch (err) {
        why = `${err.name}: ${err.message}${err.cause?.code ? ` (${err.cause.code})` : ""}`;
      }
      const wait = Math.max(asked, 250 * 2 ** (i - 1) * (1 + Math.random()));
      // Not worth a try that would have less than half a second left.
      if (i === TRIES || now() + wait + 500 > end) break;
      await sleep(wait);
    }
    log.warn?.(`[jev] search ${why}`);
    return null;
  }

  // results: [{ url, host, description, ... }] in keyword order. Returns the same items, the first `max`
  // reordered by Jev's score (ties keep the keyword order), the rest after them unchanged.
  async function rank(query, results) {
    if (!enabled || !query || !results.length) return results;
    const head = results.slice(0, max), tail = results.slice(max);
    const key = `${query.toLowerCase()}\n${head.map((r) => r.url).join(" ")}`;
    let hit = cache.get(key);
    if (!hit || now() - hit.at > 600_000) {
      const questions = {};
      head.forEach((r, i) => {
        questions[`c${i}`] = {
          type: "score",
          instructions: { service: { host: r.host, description: (r.description || "").slice(0, 300), method: r.method || null }, question: "How well does `service` do what `query` asks for? Judge by what the service does, not by shared words." },
          criteria: LEVELS,
        };
      });
      const answers = await ask(JSON.stringify({ model, state: { query }, questions }));
      if (!answers) return results;
      const scores = head.map((_, i) => (typeof answers[`c${i}`]?.score === "number" ? answers[`c${i}`].score : null));
      if (scores.every((s) => s === null)) return results;
      hit = { at: now(), scores };
      // With a score missing the next search asks again.
      if (scores.every((s) => s !== null)) cache.set(key, hit);
      if (cache.size > 300) cache.delete(cache.keys().next().value);
    }
    const order = head.map((r, i) => ({ r, i, s: hit.scores[i] ?? -1 })).sort((a, b) => b.s - a.s || a.i - b.i);
    return [...order.map((o) => ({ ...o.r, relevance: o.s >= 0 ? Math.round((o.s / 3) * 100) / 100 : null })), ...tail];
  }

  return { enabled, rank };
}
