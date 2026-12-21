import test from "node:test";
import assert from "node:assert/strict";
import { buildRequest, reportText, usageLine, failedQuickChecks, quickChecks, trustLine, visibilityLine, askXai, askWithFallback, isMcpUnreachable, isNoAnswer, withoutMcp, postJson, XAI_TIMEOUT_MS, RUN_BUDGET_MS, MCP_DROPPED_NOTE, NO_ANSWER_NOTE, NO_CHECKS_LINE, TASKS } from "./run-task.mjs";
import { createServer } from "node:http";

const NOW = Date.parse("2026-10-29T18:00:00Z");

test("each task: X search from its window, only free MCP tools, the task text and the rules", () => {
  for (const id of Object.keys(TASKS).filter((k) => !TASKS[k].neutral)) {
    const r = buildRequest(id, { now: NOW });
    assert.equal(r.model, "grok-4.7");
    assert.equal(r.tools[0].type, "x_search");
    assert.equal(r.tools[1].type, "web_search");
    assert.match(r.input[0].content, /at most 6 X searches and 6 web searches/);
    const mcp = r.tools.filter((t) => t.type === "mcp");
    const allowed = mcp.flatMap((t) => t.allowed_tools);
    assert.deepEqual(allowed.filter((n) => !["x402_quick_check", "token_quick_verdict", "injection_quick_check"].includes(n)), [], "free checks only");
    assert.ok(mcp.every((t) => t.allowed_tools.length > 0), "an empty list would allow every tool, the paid ones too");
    assert.match(r.input[0].content, /Never pay, never sign, never post/);
    assert.match(r.input[1].content, /^Today is 2026-10-29\./);
    assert.doesNotMatch(r.input[1].content, /check_text/, "the wallet's check_text isn't available here");
  }
  assert.equal(buildRequest("A", { now: NOW }).tools[0].from_date, "2026-10-28");
  assert.equal(buildRequest("D", { now: NOW }).tools[0].from_date, "2026-10-26");
  assert.deepEqual(buildRequest("B", { now: NOW }).tools.slice(2).map((t) => t.server_label), ["presign_guard"]);
  assert.equal(buildRequest("F", { now: NOW }).tools[0].from_date, "2026-10-22");
  assert.equal(buildRequest("F", { now: NOW }).tools.length, 2, "the digest only reads");
  assert.deepEqual(buildRequest("F", { now: NOW }).tools[0].excluded_x_handles, ["x402fizzl"]);
  assert.deepEqual(buildRequest("H", { now: NOW }).tools[0].allowed_x_handles, ["x402fizzl"]);
  const e = buildRequest("E", { now: NOW });
  assert.equal(e.tools[0].from_date, "2026-10-28", "E reads the last day");
  assert.equal(e.tools.length, 2, "E only reads: no MCP tools");
  assert.ok(e.tools[0].allowed_x_handles.length > 0 && e.tools[0].allowed_x_handles.length <= 20, "x_search takes at most 20 handles");
  assert.ok(e.tools[0].allowed_x_handles.every((h) => /^[A-Za-z0-9_]{1,15}$/.test(h)), "handles without @");
  assert.match(e.input[1].content, /Day-one chances for Fizzl/);
  assert.equal(buildRequest("A", { now: NOW }).tools[0].allowed_x_handles, undefined);
  assert.throws(() => buildRequest("Z"), /unknown task/);
});

test("the report text and the usage line from a Responses answer", () => {
  const response = {
    output: [
      { type: "custom_tool_call", name: "x_search" },
      { type: "mcp_call", name: "x402_quick_check" },
      { type: "message", content: [{ type: "output_text", text: "Ik zoek eerst op X." }] },
      { type: "message", content: [{ type: "output_text", text: "Niets nieuws vandaag." }] },
    ],
    usage: { input_tokens: 40000, output_tokens: 1500, server_side_tool_usage_details: { x_search_calls: 3, x_posts_fetched: 20, web_search_calls: 2, mcp_calls: 1, code_interpreter_calls: 0 } },
  };
  assert.equal(reportText(response), "Niets nieuws vandaag.", "only the last message, not Grok's notes in between");
  assert.equal(reportText({ output_text: " Kort. " }), "Kort.");
  assert.equal(reportText({}), "");
  assert.equal(usageLine(response, "grok-4.7"), "grok-4.7: 40000 in / 1500 out tokens, x search calls 3, x posts fetched 20, web search calls 2, mcp calls 1 ≈ $0.20 (tokens $0.09, tools $0.11)");
  assert.equal(usageLine({}, "other-model"), "other-model: 0 in / 0 out tokens");
  const cachedRun = { usage: { input_tokens: 40000, output_tokens: 1500, input_tokens_details: { cached_tokens: 30000 } } };
  assert.equal(usageLine(cachedRun, "grok-4.7"), "grok-4.7: 40000 in (30000 cached) / 1500 out tokens ≈ $0.04 (tokens $0.04, tools $0.00)", "cached input at its own price");
  assert.equal(usageLine({ usage: { ...cachedRun.usage, cost_in_usd_ticks: 7_300_000_000 } }, "grok-4.7"), "grok-4.7: 40000 in (30000 cached) / 1500 out tokens = $0.73 (xAI)", "xAI's own cost wins");
  assert.equal(usageLine({ usage: { input_tokens: 1, output_tokens: 1, cost_in_nano_usd: 120_000_000 } }, "grok-4.3"), "grok-4.3: 1 in / 1 out tokens = $0.12 (xAI)");
});

test("failing quick checks come from the tool calls, once per URL, https only", () => {
  const call = (url, overall, extra = {}) => ({ type: "mcp_call", name: "x402_quick_check", server_label: "x402_doctor", arguments: JSON.stringify({ url, ...extra }), output: JSON.stringify({ url, overall, failures: overall === "fail" ? 1 : 0 }) });
  const response = { output: [
    call("https://solgpt.us/api/dark-clawd/mpp/charge", "fail", { method: "POST" }),
    call("https://ok.example/paid", "pass"),
    call("https://warn.example/paid", "warn"),
    call("https://solgpt.us/api/dark-clawd/mpp/charge", "fail", { method: "POST" }),
    call("http://plain.example/paid", "fail"),
    { type: "mcp_call", name: "token_quick_verdict", arguments: "{}", output: "{\"overall\":\"fail\"}" },
    { type: "message", content: [{ type: "output_text", text: "x402_quick_check https://made-up.example fail" }] },
    { type: "mcp_call", name: "x402_quick_check", arguments: { url: "https://obj.example/x" }, output: [{ type: "text", text: "{\"overall\":\"fail\"}" }] },
  ] };
  assert.deepEqual(failedQuickChecks(response), [
    { url: "https://solgpt.us/api/dark-clawd/mpp/charge", method: "POST" },
    { url: "https://obj.example/x" },
  ]);
  assert.deepEqual(failedQuickChecks({}), []);
  assert.deepEqual(quickChecks(response).map((c) => [c.url, c.overall]), [
    ["https://solgpt.us/api/dark-clawd/mpp/charge", "fail"],
    ["https://ok.example/paid", "pass"],
    ["https://warn.example/paid", "warn"],
    ["https://obj.example/x", "fail"],
  ], "every checked https endpoint goes to the Trust Index");
});

test("the Trust Index line says what was added and what was already there", () => {
  assert.equal(trustLine([{ host: "a.example", status: 201 }, { host: "b.example", status: 200 }, { host: "c.example", status: 422 }, { host: "d.example", status: 0 }]), "Trust Index: 1 nieuw toegevoegd (a.example), 1 stond(en) er al in, 2 niet toegevoegd.");
  assert.equal(trustLine([{ host: "b.example", status: 200 }]), "Trust Index: 0 nieuw toegevoegd, 1 stond(en) er al in.");
  assert.equal(trustLine([]), "");
});

test("taak V asks like any developer, web search only, and scores which answers named us", () => {
  const r = buildRequest("V", { now: NOW });
  assert.deepEqual(r.tools, [{ type: "web_search" }], "no X search, no MCP, no memory of us");
  assert.doesNotMatch(JSON.stringify(r.input), /fizzl|presign|doctor/i, "nothing in the prompt points at our services");
  assert.match(r.input[0].content, /at most 6 searches/, "the first run made 30 searches and cost $1.00");
  const answer = "1. Use x402 Doctor (https://x402-doctor.fizzl.eu/) because…\n2. x402check.xyz screens…\n3. AgentWallet (agentwallet.ai)…\n4. **Fizzl Buy** at buy.fizzl.eu…";
  assert.equal(visibilityLine(answer), "Vindbaarheid: 1 x402 Doctor ✅ · 2 presign-guard ❌ · 3 Fizzl Agent Wallet ❌ · 4 Fizzl Buy ✅ (2/4)");
  assert.equal(visibilityLine("**1.** presign-guard is great for 1 but\n**2.** use presign-guard"), "Vindbaarheid: 1 x402 Doctor ❌ · 2 presign-guard ✅ · 3 Fizzl Agent Wallet ❌ · 4 Fizzl Buy ❌ (1/4)", "per numbered answer");
  assert.equal(visibilityLine("Try wallet.fizzl.eu"), "Vindbaarheid: 1 x402 Doctor ❌ · 2 presign-guard ❌ · 3 Fizzl Agent Wallet ✅ · 4 Fizzl Buy ❌ (1/4)", "unnumbered: the whole answer");
});

test("xAI at capacity (429) or a 5xx: asked again after a pause; other errors and the last try throw", async () => {
  const answers = (list) => { const calls = []; return { calls, fetch: async (_url, init) => { calls.push(JSON.parse(init.body)); const [status, body] = list.shift(); return new Response(JSON.stringify(body), { status }); } }; };
  const slept = [], logs = [];
  const opts = (f) => ({ key: "k", fetch: f.fetch, pauses: [5, 7], sleep: async (ms) => slept.push(ms), log: (m) => logs.push(m) });
  const ok = answers([[429, { error: "The model is currently at capacity" }], [503, {}], [200, { output: [] }]]);
  assert.deepEqual(await askXai({ model: "m" }, opts(ok)), { output: [] });
  assert.equal(ok.calls.length, 3);
  assert.deepEqual(slept, [5, 7]);
  assert.match(logs[0], /^xAI 429: .*asking again in 0\.005 s$/);
  const busy = answers([[429, {}], [429, {}], [429, { error: "still busy" }]]);
  await assert.rejects(askXai({}, opts(busy)), /xAI 429: "still busy"/);
  assert.equal(busy.calls.length, 3, "two retries, then it gives up");
  const bad = answers([[400, { error: "bad request" }]]);
  await assert.rejects(askXai({}, opts(bad)), /xAI 400/);
  assert.equal(bad.calls.length, 1, "a 4xx other than 429 is not asked again");
});

test("xAI can't reach the MCP servers: asked once more without them, with a note; other errors still throw", async () => {
  const answers = (list) => { const calls = []; return { calls, fetch: async (_url, init) => { calls.push(JSON.parse(init.body)); const [status, body] = list.shift(); return new Response(JSON.stringify(body), { status }); } }; };
  const logs = [];
  const opts = (f) => ({ key: "k", fetch: f.fetch, pauses: [], sleep: async () => {}, log: (m) => logs.push(m) });
  const request = buildRequest("A", { now: NOW });
  assert.ok(request.tools.some((t) => t.type === "mcp"));
  const down = answers([[400, { error: "cannot resolve Server URL" }], [200, { output: [] }]]);
  const r = await askWithFallback(request, opts(down));
  assert.equal(r.mcpDropped, true);
  assert.equal(down.calls.length, 2);
  assert.ok(down.calls[0].tools.some((t) => t.type === "mcp"));
  assert.deepEqual(down.calls[1].tools.map((t) => t.type), ["x_search", "web_search"], "the second ask has no MCP tools");
  assert.equal(down.calls[1].input.at(-1).content, NO_CHECKS_LINE, "and tells Grok the checks are not available");
  assert.match(logs.at(-1), /without the MCP tools/);
  assert.match(MCP_DROPPED_NOTE, /zonder de gratis Fizzl-checks/);
  // A normal answer: no fallback.
  const fine = answers([[200, { output: [] }]]);
  assert.equal((await askWithFallback(request, opts(fine))).mcpDropped, false);
  // Another 400, or a task without MCP tools: thrown as before.
  await assert.rejects(askWithFallback(request, opts(answers([[400, { error: "bad request" }]]))), /xAI 400/);
  const noMcp = buildRequest("F", { now: NOW });
  await assert.rejects(askWithFallback(noMcp, opts(answers([[400, { error: "cannot resolve Server URL" }]]))), /xAI 400/);
  // The fallback's own failure is thrown.
  await assert.rejects(askWithFallback(request, opts(answers([[400, { error: "cannot resolve Server URL" }], [401, { error: "bad key" }]]))), /xAI 401/);
  assert.equal(isMcpUnreachable(new Error('xAI 400: "cannot resolve Server URL"')), true);
  assert.equal(isMcpUnreachable(new Error('xAI 500: "MCP error"')), false, "5xx is retried by askXai, not here");
  assert.equal(isMcpUnreachable(new Error("xAI 400: \"bad request\"")), false);
  assert.equal(isMcpUnreachable(new Error('xAI 400: {"message":"tools[2] type mcp is not supported","server_url":"https://x402-doctor.fizzl.eu/mcp"}')), false, "an error that only mentions mcp still fails the run");
  await assert.rejects(askWithFallback(request, opts(answers([[400, { error: "tools[2]: unknown field allowed_tools for type mcp" }]]))), /xAI 400/);
  assert.deepEqual(withoutMcp({ tools: [{ type: "web_search" }, { type: "mcp" }] }).tools, [{ type: "web_search" }]);
});

test("postJson: no 5-minute fetch limit; its own time limit; the body and status come back", async () => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.url === "/slow") return setTimeout(() => res.end("{}"), 300);
      if (req.url === "/moved") { res.writeHead(302, { location: "/ok" }); return res.end(); }
      res.writeHead(req.url === "/busy" ? 429 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ got: JSON.parse(body), auth: req.headers.authorization }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ok = await postJson(`${base}/ok`, { headers: { authorization: "Bearer k", "content-type": "application/json" }, body: JSON.stringify({ a: 1 }) });
    assert.equal(ok.ok, true);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { got: { a: 1 }, auth: "Bearer k" });
    const busy = await postJson(`${base}/busy`, { body: "{}" });
    assert.equal(busy.ok, false);
    assert.equal(busy.status, 429);
    const moved = await postJson(`${base}/moved`, { body: "{}" });
    assert.equal(moved.ok, false, "a redirect is not an answer");
    assert.equal(moved.status, 302);
    await assert.rejects(postJson(`${base}/slow`, { body: "{}", timeoutMs: 50 }), /no answer within 0\.05 s/);
    assert.equal(await (await postJson(`${base}/slow`, { body: "{}", timeoutMs: 2000 })).json().then(JSON.stringify), "{}", "a slow answer inside the limit is kept");
  } finally {
    server.close();
  }
});

test("no answer at all (a timeout, a dropped connection): 'xAI gave no answer'; with MCP tools asked once more without them", async () => {
  const logs = [];
  const timeout = Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } });
  await assert.rejects(askXai({}, { key: "k", fetch: async () => { throw timeout; }, pauses: [] }), /^Error: xAI gave no answer: UND_ERR_HEADERS_TIMEOUT fetch failed$/);
  const calls = [];
  const flaky = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    if (calls.length === 1) throw new Error("no answer within 480 s");
    return new Response(JSON.stringify({ output: [] }), { status: 200 });
  };
  const request = buildRequest("A", { now: NOW });
  const r = await askWithFallback(request, { key: "k", fetch: flaky, pauses: [], log: (m) => logs.push(m) });
  assert.equal(r.mcpDropped, true);
  assert.equal(r.noAnswer, true);
  assert.deepEqual(calls[1].tools.map((t) => t.type), ["x_search", "web_search"]);
  assert.match(logs.at(-1), /xAI gave no answer: no answer within 480 s; asking again without the MCP tools/);
  assert.match(NO_ANSWER_NOTE, /zonder die checks/);
  // A task without MCP tools: thrown, no second ask.
  const once = [];
  await assert.rejects(askWithFallback(buildRequest("F", { now: NOW }), { key: "k", fetch: async (_u, init) => { once.push(init); throw new Error("socket hang up"); }, pauses: [] }), /xAI gave no answer: socket hang up/);
  assert.equal(once.length, 1);
  // Not retried by askXai itself, even with retry pauses set.
  const tries = [];
  await assert.rejects(askXai({}, { key: "k", fetch: async () => { tries.push(1); throw new Error("socket hang up"); }, pauses: [5, 7], sleep: async () => {} }), /xAI gave no answer/);
  assert.equal(tries.length, 1);
  assert.equal(calls.length, 2);
  assert.equal(isNoAnswer(new Error("xAI gave no answer: x")), true);
  assert.equal(isNoAnswer(new Error('xAI 400: "cannot resolve Server URL"')), false);
  // The MCP-unreachable fallback still says so, and is not a no-answer.
  const down = [[400, { error: "cannot resolve Server URL" }], [200, { output: [] }]];
  const r2 = await askWithFallback(request, { key: "k", fetch: async () => { const [status, body] = down.shift(); return new Response(JSON.stringify(body), { status }); }, pauses: [], log: () => {} });
  assert.equal(r2.noAnswer, false);
});

test("askXai's own transport (no fetch injected): headers and a multibyte body arrive whole; a drop mid-answer rejects and leaves no timer", { timeout: 10_000 }, async () => {
  assert.equal(XAI_TIMEOUT_MS, 480_000);
  assert.equal(RUN_BUDGET_MS, 25 * 60_000);
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/drop") { res.writeHead(200, { "content-type": "application/json" }); res.write('{"output":['); return setTimeout(() => res.socket.destroy(), 20); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ got: JSON.parse(raw), auth: req.headers.authorization, len: Number(req.headers["content-length"]) }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  server.unref(); // if a regression makes a request hang, the test times out instead of the process hanging
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const request = { model: "m", input: [{ role: "user", content: "Prüfe één endpoint — €0,01 ✓" }] };
    const body = await askXai(request, { key: "k", url: `${base}/ok`, pauses: [] });
    assert.deepEqual(body.got, request, "multibyte text arrives intact (content-length in bytes)");
    assert.equal(body.len, Buffer.byteLength(JSON.stringify(request)));
    assert.equal(body.auth, "Bearer k");
    // The 8-minute timer: unref'd and cleared on every path (here a drop mid-answer, and a normal answer).
    const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
    const made = [], cleared = new Set();
    globalThis.setTimeout = (fn, ms, ...a) => { const h = realSet(fn, ms, ...a); if (ms === XAI_TIMEOUT_MS) made.push(h); return h; };
    globalThis.clearTimeout = (h) => { cleared.add(h); return realClear(h); };
    try {
      await assert.rejects(askXai(request, { key: "k", url: `${base}/drop`, pauses: [] }), /^Error: xAI gave no answer/);
      await askXai(request, { key: "k", url: `${base}/ok`, pauses: [] });
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
    assert.equal(made.length, 2);
    for (const h of made) {
      assert.ok(cleared.has(h), "the timer is cleared, so the job doesn't sit waiting for it");
      assert.equal(h.hasRef(), false, "and unref'd");
    }
  } finally {
    server.close();
  }
});

test("run budget: each request gets at most the time left; no retry or fallback that can't finish in time", async () => {
  let t = 0;
  const now = () => t;
  const seen = [];
  const ok = async (_u, init) => { seen.push(init.timeoutMs); return new Response("{}", { status: 200 }); };
  await askXai({}, { key: "k", fetch: ok, deadline: 300_000, now });
  assert.deepEqual(seen, [300_000], "less than 8 minutes left: the request gets what is left");
  await askXai({}, { key: "k", fetch: ok, deadline: Infinity, now });
  assert.equal(seen.at(-1), XAI_TIMEOUT_MS);
  await assert.rejects(askXai({}, { key: "k", fetch: ok, deadline: 30_000, now }), /xAI not asked: only 30 s left/);
  // A 429 with too little time left for the pause plus a request: thrown, not slept on.
  let n = 0;
  const busy = async () => { n++; t += 100_000; return new Response(JSON.stringify({ error: "busy" }), { status: 429 }); };
  const slept = [];
  await assert.rejects(askXai({}, { key: "k", fetch: busy, pauses: [60_000, 180_000], sleep: async (ms) => { slept.push(ms); t += ms; }, deadline: 300_000, now }), /xAI 429: "busy" \(no time left to ask again\)/);
  assert.deepEqual(slept, [60_000], "one pause fitted, the second did not");
  assert.equal(n, 2);
  // Time left after a 429 more than the pause but less than the pause plus a minute: not slept on either.
  t = 0;
  const slept2 = [];
  const busy2 = async () => { t += 10_000; return new Response(JSON.stringify({ error: "busy" }), { status: 429 }); };
  await assert.rejects(askXai({}, { key: "k", fetch: busy2, pauses: [60_000], sleep: async (ms) => { slept2.push(ms); t += ms; }, deadline: 110_000, now }), /no time left to ask again/);
  assert.deepEqual(slept2, [], "100 s left: a 60 s pause would leave less than a minute for the request");
  // The fallback after a timeout also stops when the run is out of time, and says what happened first.
  t = 0;
  const slow = async () => { t += 480_000; throw new Error("no answer within 480 s"); };
  await assert.rejects(askWithFallback(buildRequest("A", { now: NOW }), { key: "k", fetch: slow, pauses: [], deadline: 500_000, now, log: () => {} }), /xAI not asked: only 20 s left of the run's time \(after: xAI gave no answer: no answer within 480 s\)/);
});

