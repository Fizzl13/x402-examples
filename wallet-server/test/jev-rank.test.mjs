// Search ranked by meaning (src/jev-rank.js) and its use in catalog.search: Jev reorders the best keyword
// matches; off or failing keeps the keyword order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRanker } from "../src/jev-rank.js";
import { createCatalog, xIsTwitter } from "../src/catalog.js";

const quiet = { warn() {} };
const jev = (scoreOf, status = 200) => {
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    if (status !== 200) return new Response("{}", { status });
    const answers = Object.fromEntries(Object.entries(body.questions).map(([id, q]) => [id, { type: "score", score: scoreOf(q.instructions.service.description) }]));
    return Response.json({ model: "jev-test", answers, usage: {} });
  };
  return { fetch, calls };
};
const items = [
  { url: "https://a.test/news", host: "a.test", description: "Token news headlines" },
  { url: "https://b.test/honeypot", host: "b.test", description: "Honeypot and rug-pull check for a token before you buy" },
  { url: "https://c.test/price", host: "c.test", description: "Token price feed" },
];

test("ranker: Jev's scores reorder the matches, with a relevance; cached per query; off or failing keeps the order", async () => {
  const j = jev((d) => (d.startsWith("Honeypot") ? 3 : d.includes("price") ? 1 : 0.2));
  const r = createRanker({ apiKey: "k", fetch: j.fetch, log: quiet });
  const out = await r.rank("is this token safe to buy", items);
  assert.deepEqual(out.map((x) => x.host), ["b.test", "c.test", "a.test"]);
  assert.equal(out[0].relevance, 1);
  assert.equal(j.calls[0].url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(j.calls[0].headers.authorization, "Bearer k");
  assert.equal(j.calls[0].body.state.query, "is this token safe to buy");
  await r.rank("is this token safe to buy", items);
  assert.equal(j.calls.length, 1); // cached
  assert.deepEqual((await createRanker({ apiKey: "", fetch: j.fetch }).rank("q", items)).map((x) => x.host), ["a.test", "b.test", "c.test"]);
  assert.deepEqual((await createRanker({ apiKey: "k", fetch: jev(() => 0, 529).fetch, sleep: async () => {}, log: quiet }).rank("q", items)).map((x) => x.host), ["a.test", "b.test", "c.test"]);
});

// TypeSafe that fails in the given ways first ("lost": the connection, "late": no answer in time, a number: that status),
// and then answers.
const shaky = (ways, headers = {}) => {
  const j = jev((d) => (d.startsWith("Honeypot") ? 3 : 0));
  let n = 0;
  const waits = [], lines = [];
  const fetch = async (url, init) => {
    const way = ways[n++];
    if (way === "lost") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    if (way === "late") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (way) return new Response("{}", { status: way, headers });
    return j.fetch(url, init);
  };
  const r = createRanker({ apiKey: "k", fetch, sleep: async (ms) => { waits.push(ms); }, log: { warn: (line) => lines.push(line) } });
  return { rank: () => r.rank("is this token safe", items), waits, lines, asked: () => n };
};
const KEYWORDS = ["a.test", "b.test", "c.test"];

test("ranker: a lost connection, no answer in time, a 429 or a 5xx gets another try, and then it is ranked by meaning", async () => {
  for (const ways of [["lost"], ["late"], [429], [500], [529], ["lost", 503]]) {
    const s = shaky(ways), out = await s.rank();
    assert.deepEqual([out[0].host, out[0].relevance, s.asked()], ["b.test", 1, ways.length + 1], String(ways));
    assert.deepEqual(s.lines, []);
    assert.ok(s.waits.every((ms, i) => ms >= 250 * 2 ** i && ms < 500 * 2 ** i), `${s.waits}`);
  }
});

test("ranker: after three tries the keyword order stays, without a relevance, and the log says why; the next search asks again", async () => {
  const s = shaky(["lost", "lost", "lost"]), out = await s.rank();
  assert.deepEqual(out.map((x) => x.host), KEYWORDS);
  assert.ok(out.every((x) => x.relevance === undefined));
  assert.equal(s.asked(), 3);
  assert.deepEqual(s.lines, ["[jev] search TypeError: fetch failed (ECONNRESET)"]);
  assert.equal((await s.rank())[0].host, "b.test");
});

test("ranker: a request that is refused is not sent again, and a wait that doesn't fit is not waited", async () => {
  for (const [ways, headers, line] of [[[400], {}, "HTTP 400"], [[402], {}, "HTTP 402"], [[429], { "retry-after": "30" }, "HTTP 429"]]) {
    const s = shaky(ways, headers);
    assert.deepEqual((await s.rank()).map((x) => x.host), KEYWORDS);
    assert.deepEqual([s.asked(), s.waits, s.lines], [1, [], [`[jev] search ${line}`]]);
  }
  const s = shaky([429], { "retry-after": "2" });
  assert.equal((await s.rank())[0].host, "b.test");
  assert.deepEqual(s.waits, [2000]);
});

test("ranker: all tries together stay within the time a search may take", async () => {
  let at = 1_800_000_000_000, n = 0;
  const start = at;
  const fetch = async () => { n++; at += 2500; throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
  const r = createRanker({ apiKey: "k", fetch, now: () => at, sleep: async (ms) => { at += ms; }, log: quiet });
  assert.deepEqual((await r.rank("q", items)).map((x) => x.host), KEYWORDS);
  assert.equal(n, 2);
  assert.ok(at - start <= 6000);
});

test("ranker: a missing score is asked for again at the next search, a complete answer is kept", async () => {
  let whole = false, n = 0;
  const j = jev((d) => (d.startsWith("Honeypot") ? 3 : 0));
  const fetch = async (url, init) => {
    n++;
    const body = await (await j.fetch(url, init)).json();
    if (!whole) delete body.answers.c1;
    return Response.json(body);
  };
  const r = createRanker({ apiKey: "k", fetch, log: quiet });
  assert.deepEqual((await r.rank("safe token", items)).map((x) => [x.host, x.relevance]), [["a.test", 0], ["c.test", 0], ["b.test", null]]);
  whole = true;
  assert.equal((await r.rank("safe token", items))[0].relevance, 1);
  await r.rank("safe token", items);
  assert.equal(n, 2);
});

test("ranker: a single match is judged too, so it can be told that it isn't what was asked", async () => {
  const r = createRanker({ apiKey: "k", fetch: jev(() => 0).fetch, log: quiet });
  assert.deepEqual((await r.rank("weather in London", items.slice(0, 1))).map((x) => [x.host, x.relevance]), [["a.test", 0]]);
  assert.deepEqual(await r.rank("weather in London", []), []);
});

test("catalog.search: best-sort with words uses the ranker; cheap-sort does not", async () => {
  const usdc = (amount) => ({ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount, payTo: "0x1111111111111111111111111111111111111111" });
  const catalogItems = [
    { resource: "https://a.test/news", description: "Token news headlines", accepts: [usdc("1000")] },
    { resource: "https://b.test/honeypot", description: "Honeypot and rug-pull check for a token before you buy", accepts: [usdc("5000")] },
  ];
  const j = jev((d) => (d.startsWith("Honeypot") ? 3 : 0));
  const catalog = createCatalog({ url: "https://catalog.test/d", fetch: async () => Response.json({ items: catalogItems }), ranker: createRanker({ apiKey: "k", fetch: j.fetch, log: quiet }) });
  const best = await catalog.search("token");
  assert.deepEqual(best.results.map((r) => r.host), ["b.test", "a.test"]);
  assert.equal(best.results[0].relevance, 1);
  const cheap = await catalog.search("token", { sort: "cheap" });
  assert.deepEqual(cheap.results.map((r) => r.host), ["a.test", "b.test"]);
});

test("catalog.search: X as the social network finds the listings that say Twitter, and is judged as such", async () => {
  const usdc = (amount) => ({ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount, payTo: "0x1111111111111111111111111111111111111111" });
  const catalogItems = [
    { resource: "https://substack.test/list", description: "Get a publication's posts, newest first, or search them by keyword", accepts: [usdc("4000")] },
    { resource: "https://birds.test/find", description: "Find tweets on Twitter by keyword", accepts: [usdc("5000")] },
  ];
  const j = jev((d) => (d.includes("Twitter") ? 3 : 1));
  const catalog = createCatalog({ url: "https://catalog.test/d", fetch: async () => Response.json({ items: catalogItems }), ranker: createRanker({ apiKey: "k", fetch: j.fetch, log: quiet }) });
  const out = await catalog.search("latest posts on X");
  assert.deepEqual(out.results.map((r) => r.host), ["birds.test", "substack.test"]);
  assert.equal(out.query, "latest posts on X", "the answer names the question as it was asked");
  assert.equal(j.calls[0].body.state.query, "latest posts on X (Twitter)");
  // Another X finds what it found before.
  assert.deepEqual((await catalog.search("latest posts on X Layer")).results.map((r) => r.host), ["substack.test"]);
});

test("xIsTwitter: only an X that is the social network", () => {
  const same = (q) => assert.equal(xIsTwitter(q), q);
  const is = (q, to) => assert.equal(xIsTwitter(q), to);
  is("search recent posts on X", "search recent posts on X (Twitter)");
  is("what do people say on x about bitcoin?", "what do people say on X (Twitter) about bitcoin?");
  is("posts from X, newest first", "posts from X (Twitter), newest first");
  is("latest news on X.", "latest news on X (Twitter).");
  is("posts on x.com about Solana", "posts on X (Twitter) about Solana");
  is("berichten op X over bitcoin", "berichten op X (Twitter) over bitcoin");
  is("posts on X and Reddit", "posts on X (Twitter) and Reddit");
  is("X profile of a user", "X (Twitter) profile of a user");
  is("get x followers", "get X (Twitter) followers");
  is("search X for posts about bitcoin", "search X (Twitter) for posts about bitcoin");
  is("latest posts from x.com/elonmusk", "latest posts from X (Twitter)/elonmusk");
  is("posts on X/Reddit about AI", "posts on X (Twitter)/Reddit about AI");
  is("X-posts over bitcoin", "X (Twitter)-posts over bitcoin");
  is("trending on X 24h", "trending on X (Twitter) 24h");
  is("X sentiment for SOL", "X (Twitter) sentiment for SOL");
  for (const q of ["search tweets on X", "posts on X (Twitter)", "USDC balance on X Layer", "distance from x to y", "derivative of f on x = 3", "tokens on x402", "is x.com up", "afstand van x naar y", "distance from x to z", "slope on x/y", "Gen X trends", "Malcolm X profile", "news on X Games", "search x.com", "labels on x-rays", "solve 2x + 3", "gene on X chromosome", "10 x 5", "SpaceX posts", "", "weather in London"]) same(q);
  assert.equal(xIsTwitter(undefined), "");
});
