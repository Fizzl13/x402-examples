// 0.22.0: one job, one budget (job.js). Offline: the x402 client and its signatures are real, the seller, Doctor and the
// answer check are fakes that keep to x402's rules: a payment settles once, and a seller with payment ids gives the answer
// it already sold under an id.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { canonicalJson, inputHash, SafePayError, BASE } from "../index.js";
import { createJob, fileStore, memoryStore } from "../job.js";

const doctorKey = privateKeyToAccount(generatePrivateKey());
const buyer = privateKeyToAccount(generatePrivateKey());
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const decode = (value) => JSON.parse(Buffer.from(value, "base64").toString("utf8"));
const RUN_ENDS = new Promise(() => {}); // a run that stopped here: this answer never comes

async function preflight(url) {
  const receipt = { request_id: `r${Math.random()}`, route: "GET /api/v1/preflight", input_sha256: inputHash("GET /api/v1/preflight", Object.fromEntries(new URL(url).searchParams)), signed_at: "2026-12-25T10:00:00.000Z", signer: doctorKey.address, algorithm: "eip191-canonical-json-v1" };
  const body = { verdict: "go", summary: "OK to pay.", reasons: [] };
  return Response.json({ ...body, receipt: { ...receipt, signature: await doctorKey.signMessage({ message: canonicalJson({ ...body, receipt }) }) } });
}

// The world outside the job. `on(n, payment, world)` may answer the n-th paid request to a seller itself (a Response, an
// Error to throw, RUN_ENDS); otherwise the seller settles and answers. Hosts starting with "ids." take payment ids.
function world({ price = 20000, on, check } = {}) {
  const log = { asked: 0, paid: [], settled: [], preflights: 0, checks: 0, ids: [], answers: new Map() };
  const w = { log, price, on, now: 1_800_000_000 };
  const challenge = (url, amount, { ids = false, error } = {}) => new Response("{}", {
    status: 402,
    headers: {
      "content-type": "application/json",
      "payment-required": encode({
        x402Version: 2, ...(error && { error }), resource: { url, description: "", mimeType: "application/json" },
        accepts: [{ scheme: "exact", network: BASE, asset: USDC, amount: String(amount), payTo: "0x1111111111111111111111111111111111111111", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }],
        ...(ids && { extensions: { "payment-identifier": { info: { required: false }, schema: { type: "object" } } } }),
      }),
    },
  });
  w.settle = (header) => {
    const { nonce } = decode(header).payload.authorization;
    if (log.settled.includes(nonce)) return false;
    log.settled.push(nonce);
    return true;
  };
  w.answer = (url, extra = {}) => Response.json({ bought: new URL(url).pathname, nr: log.settled.length, ...extra }, { headers: { "x-from": "seller" } });
  w.fetch = async (input, init) => {
    const req = input instanceof Request ? input : null;
    const url = req ? req.url : String(input);
    const headers = new Headers(init?.headers ?? req?.headers);
    const header = headers.get("payment-signature");
    const { host, pathname } = new URL(url);
    if (host === "x402-doctor.fizzl.eu") {
      if (!header) return challenge(url, 1000);
      log.preflights += 1;
      return preflight(url);
    }
    if (host === "presign-guard.fizzl.eu") {
      if (!header) return challenge(url, 10000);
      log.checks += 1;
      return Response.json(check());
    }
    if (host.startsWith("free.")) { log.asked += 1; return w.on ? w.on(log.asked, null, w) : w.answer(url); }
    const ids = host.startsWith("ids.") && !w.noMoreIds;
    if (!header) { log.asked += 1; return challenge(url, w.price, { ids }); }
    log.paid.push(header);
    const id = decode(header).extensions?.["payment-identifier"]?.info?.id;
    if (id) log.ids.push(id);
    const said = await w.on?.(log.paid.length, header, w);
    if (said instanceof Error) throw said;
    if (said) return said;
    if (ids && id && log.answers.has(id)) return w.answer(url, { ...log.answers.get(id), again: true });
    if (!w.settle(header)) return challenge(url, w.price, { ids, error: "invalid_exact_evm_nonce_already_used" });
    if (id) log.answers.set(id, { nr: log.settled.length });
    return w.answer(url, { path: pathname });
  };
  w.refuse = (url, options) => challenge(url, w.price, options);
  return w;
}
const jobOf = (w, options = {}) => createJob({
  id: "report", maxTotalUsd: 0.25, maxUsd: 0.05, fetch: w.fetch, doctorSigners: [doctorKey.address], wait: async (ms) => { w.waited = (w.waited ?? 0) + ms; },
  register: (client) => client.register(BASE, new ExactEvmScheme(buyer)), ...options,
});
const URL_A = "https://ids.seller.example/v1/a?q=1";
const URL_B = "https://ids.other.example/v1/b";
const PLAIN = "https://api.plain.example/v1/c";
const conflict = (code, retryAfter, more = {}) => Response.json({ error: `the seller says ${code}.`, code, ...more }, { status: 409, headers: retryAfter === undefined ? {} : { "retry-after": String(retryAfter) } });
const code = (expected) => (error) => error instanceof SafePayError && error.code === expected;
// The first paid request reaches the seller and is settled (or not), and the run ends before the answer is there.
async function firstRunEnds(w, store, url, { settled = true, options = {} } = {}) {
  const reached = new Promise((resolve) => {
    w.on = (n, header) => {
      if (settled) { w.settle(header); const id = decode(header).extensions?.["payment-identifier"]?.info?.id; if (id) w.log.answers.set(id, { nr: w.log.settled.length }); }
      resolve();
      return RUN_ENDS;
    };
  });
  jobOf(w, { store, ...options }).step("a", url).catch(() => {});
  await reached;
  w.on = undefined;
}

test("a job that starts again gets its finished steps from the store and pays only for what is missing", async () => {
  const w = world();
  const store = memoryStore();
  const first = jobOf(w, { store });
  const res = await first.step("a", URL_A);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-from"), "seller");
  assert.deepEqual(await res.json(), { bought: "/v1/a", nr: 1, path: "/v1/a" });

  const asked = w.log.asked;
  const again = jobOf(w, { store });
  const kept = await again.step("a", URL_A);
  assert.deepEqual(await kept.json(), { bought: "/v1/a", nr: 1, path: "/v1/a" });
  assert.equal(kept.headers.get("x-from"), "seller");
  assert.deepEqual([w.log.asked, w.log.preflights], [asked, 1], "nobody was asked anything");
  await again.step("b", URL_B);
  assert.equal(w.log.settled.length, 2);
  assert.deepEqual(await again.report(), {
    id: "report", maxTotalUsd: 0.25, spentUsd: 0.042, leftUsd: 0.208, checksUsd: 0.002,
    steps: { a: { state: "done", usd: 0.02, paymentId: w.log.ids[0] }, b: { state: "done", usd: 0.02, paymentId: w.log.ids[1] } },
  });
});

test("the answer is the seller's own: bytes, status and an answer without a body", async () => {
  const w = world({ on: (n) => (n === 1 ? new Response(new Uint8Array([0, 255, 254, 10]), { status: 201, headers: { "content-type": "application/octet-stream" } }) : new Response(null, { status: 204 })) });
  const store = memoryStore();
  await jobOf(w, { store }).step("a", PLAIN);
  await jobOf(w, { store }).step("b", URL_B);
  const [a, b] = await Promise.all([jobOf(w, { store }).step("a", PLAIN), jobOf(w, { store }).step("b", URL_B)]);
  assert.deepEqual([a.status, [...new Uint8Array(await a.arrayBuffer())]], [201, [0, 255, 254, 10]]);
  assert.deepEqual([b.status, b.body], [204, null]);
  assert.equal(w.log.paid.length, 2);
});

test("a run that ended after paying: the next one sends the same payment and gets the answer", async () => {
  const w = world();
  const store = memoryStore();
  await firstRunEnds(w, store, URL_A);
  assert.deepEqual((await jobOf(w, { store }).report()).steps.a, { state: "open", usd: 0.02, paymentId: w.log.ids[0] });
  const res = await jobOf(w, { store }).step("a", URL_A);
  assert.equal((await res.json()).again, true);
  assert.equal(w.log.paid.length, 2);
  assert.equal(w.log.paid[0], w.log.paid[1], "the same signed payment, byte for byte");
  assert.equal(w.log.settled.length, 1);
  assert.equal(w.log.preflights, 1, "nothing new is paid, so nothing is checked");
  assert.equal((await jobOf(w, { store }).report()).spentUsd, 0.021);
});

test("the payment never reached the seller: the same payment is settled then, once", async () => {
  const w = world();
  const store = memoryStore();
  await firstRunEnds(w, store, PLAIN, { settled: false });
  assert.equal((await jobOf(w, { store }).step("a", PLAIN)).status, 200);
  assert.deepEqual([w.log.settled.length, w.log.paid[0] === w.log.paid[1]], [1, true]);
});

test("a seller that takes payment ids and no longer takes the old payment is paid anew with the same id, both counted", async () => {
  const w = world();
  const store = memoryStore();
  await firstRunEnds(w, store, URL_A, { settled: false });
  const old = w.log.paid[0];
  w.on = (n, header) => (header === old ? w.refuse(URL_A, { ids: true, error: "invalid_exact_evm_payload_authorization_valid_before" }) : undefined);
  const job = jobOf(w, { store });
  assert.equal((await job.step("a", URL_A)).status, 200);
  assert.equal(new Set(w.log.ids).size, 1, "one id for the step");
  assert.equal(new Set(w.log.paid).size, 2, "a new payment");
  assert.equal(w.log.settled.length, 1);
  assert.deepEqual((await job.report()).steps.a, { state: "done", usd: 0.04, paymentId: w.log.ids[0] });
});

test("a new payment for a step is made at most once per call", async () => {
  const w = world();
  const store = memoryStore();
  await firstRunEnds(w, store, URL_A, { settled: false });
  // Every payment: the answer is lost, and the same payment sent again is refused.
  w.on = (n) => (n % 2 ? Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) : w.refuse(URL_A, { ids: true, error: "payment expired" }));
  const signed = () => new Set(w.log.paid).size;
  await assert.rejects(jobOf(w, { store }).step("a", URL_A), code("step_unknown"));
  assert.equal(signed(), 2);
});

test("a seller that keeps taking payments without an answer gets no third one", async () => {
  for (const how of ["hangs up", "refuses"]) {
    const w = world();
    const seen = new Set();
    w.on = (n, header) => {
      if (!seen.has(header)) { seen.add(header); w.settle(header); if (how === "hangs up") return new Error("socket hang up"); }
      return w.refuse(URL_A, { ids: true, error: "payment expired" });
    };
    const store = memoryStore();
    for (let run = 0; run < 6; run += 1) await jobOf(w, { store }).step("a", URL_A).catch(() => {});
    assert.equal(seen.size, 2, how);
    await assert.rejects(jobOf(w, { store }).step("a", URL_A), code("step_unknown"));
    assert.equal((await jobOf(w, { store }).report()).steps.a.usd, 0.04);
  }
});

test("a hook of the owner's that lets x402 pay a second time: both payments are counted, within the budget", async () => {
  const register = (client) => { client.register(BASE, new ExactEvmScheme(buyer)); let once = false; client.onPaymentResponse(async (ctx) => { if (ctx.paymentRequired && !once) { once = true; return { recovered: true }; } return undefined; }); };
  const w = world({ on: (n) => (n === 1 ? w.refuse(URL_A, { ids: true, error: "payment refused" }) : undefined) });
  const job = jobOf(w, { register, trusted: ["ids.seller.example"] });
  assert.equal((await job.step("a", URL_A)).status, 200);
  assert.deepEqual([new Set(w.log.paid).size, (await job.report()).spentUsd], [2, 0.04]);
  const w2 = world({ on: () => w2.refuse(URL_A, { ids: true, error: "payment refused" }) });
  await assert.rejects(jobOf(w2, { register, trusted: ["ids.seller.example"], maxTotalUsd: 0.03 }).step("a", URL_A), code("over_total_budget"));
  assert.equal(w2.log.paid.length, 1);
});

test("the owner took the seller off the sites: the old payment isn't sent there any more either", async () => {
  const w = world();
  const store = memoryStore();
  await firstRunEnds(w, store, URL_A);
  await assert.rejects(jobOf(w, { store, sites: ["elsewhere.example"] }).step("a", URL_A), code("other_site"));
  assert.equal(w.log.paid.length, 1);
});

test("without payment ids nobody knows whether the old payment was taken: the owner decides", async () => {
  const w = world();
  const store = memoryStore();
  await firstRunEnds(w, store, PLAIN, { settled: false });
  const old = w.log.paid[0];
  w.on = (n, header) => (header === old ? w.refuse(PLAIN, { error: "invalid_exact_evm_payload_authorization_valid_before" }) : undefined);
  const job = jobOf(w, { store });
  await assert.rejects(job.step("a", PLAIN), (e) => code("step_unknown")(e) && e.step === "a" && /valid_before/.test(e.message) && /again: true/.test(e.message));
  await assert.rejects(job.step("a", PLAIN), code("step_unknown"));
  assert.equal(new Set(w.log.paid).size, 1, "nothing new was signed");
  assert.equal((await job.step("a", PLAIN, {}, { again: true })).status, 200);
  assert.equal(new Set(w.log.paid).size, 2);
  assert.equal((await job.report()).steps.a.usd, 0.04, "both counted");
  await job.step("a", PLAIN, {}, { again: true });
  assert.equal(new Set(w.log.paid).size, 2, "a finished step is never bought again");
});

test("the chain has the old payment and the seller doesn't give its answer: paid, and not paid again on its own", async () => {
  for (const url of [PLAIN, URL_A]) {
    const w = world();
    const store = memoryStore();
    await firstRunEnds(w, store, url);
    w.log.answers.clear(); // a seller that declares payment ids and doesn't keep to it
    const job = jobOf(w, { store });
    await assert.rejects(job.step("a", url), (e) => code("step_paid_no_answer")(e) && e.response.status === 402);
    assert.equal(new Set(w.log.paid).size, 1, `${url}: nothing new was signed`);
    assert.equal((await job.step("a", url, {}, { again: true })).status, 200);
    if (url === URL_A) assert.equal(new Set(w.log.ids).size, 2, "the old id was used up, so a new one");
  }
});

test("an earlier payment of unknown end, and the seller stopped taking ids: not paid", async () => {
  const w = world();
  const store = memoryStore();
  await firstRunEnds(w, store, URL_A, { settled: false });
  w.on = () => { w.noMoreIds = true; return w.refuse(URL_A, { ids: true, error: "payment expired" }); };
  const job = jobOf(w, { store });
  await assert.rejects(job.step("a", URL_A), (e) => code("step_unknown")(e) && /doesn't take payment ids/.test(e.message));
  await assert.rejects(job.step("a", URL_A), code("step_unknown"));
  assert.equal(new Set(w.log.paid).size, 1);
});

test("the seller's answer isn't ready yet: the step waits as told and asks with the same payment", async () => {
  const w = world();
  w.on = (n) => (n === 1 ? conflict("payment_id_in_use", 10) : n === 2 ? conflict("payment_open", 7, { reason: "still_settling" }) : undefined);
  const res = await jobOf(w).step("a", URL_A);
  assert.equal(res.status, 200);
  assert.equal(w.waited, 17_000);
  assert.equal(new Set(w.log.paid).size, 1);
});

test("not ready within waitMs: step_open says when to come back, and the next call goes on with the same payment", async () => {
  const w = world();
  w.on = () => conflict("payment_unknown", 30, { reason: "chain_not_read" });
  const job = jobOf(w, { waitMs: 50_000 });
  await assert.rejects(job.step("a", URL_A), (e) => code("step_open")(e) && e.retryAfterMs === 30_000 && e.response.status === 409);
  assert.equal(w.waited, 30_000);
  w.on = undefined;
  assert.equal((await job.step("a", URL_A)).status, 200);
  assert.equal(new Set(w.log.paid).size, 1);
});

test("the seller says that the payment was used or its end is unclear: no second payment", async () => {
  for (const [said, expected] of [["payment_already_used", "step_paid_no_answer"], ["already_paid", "step_paid_no_answer"], ["payment_landed", "step_paid_no_answer"], ["payment_unknown", "step_unknown"], ["request_mismatch", "step_unknown"]]) {
    const w = world();
    w.on = () => conflict(said);
    const job = jobOf(w);
    await assert.rejects(job.step("a", URL_A), (e) => code(expected)(e) && e.message.includes(`the seller says ${said}.`));
    assert.equal(w.log.paid.length, 1);
    w.on = (n) => (n === 2 ? conflict(said) : undefined);
    assert.equal((await job.step("a", URL_A, {}, { again: true })).status, 200);
    assert.equal(new Set(w.log.ids).size, 2, `${said}: paid anew under a new id`);
  }
});

test("a payment the seller refuses at once: it has it all the same, so it stays counted and goes first the next time", async () => {
  for (const url of [URL_A, PLAIN]) {
    const w = world();
    const store = memoryStore();
    w.on = () => w.refuse(url, { ids: url === URL_A, error: "insufficient_funds" });
    assert.equal((await jobOf(w, { store }).step("a", url)).status, 402);
    const { spentUsd, steps } = await jobOf(w, { store }).report();
    assert.deepEqual([spentUsd, steps.a.state], [0.021, "open"]);
    assert.equal(w.log.paid.length, 1, "one payment per call");
    w.on = undefined; // the wallet was filled
    assert.equal((await jobOf(w, { store }).step("a", url)).status, 200);
    assert.deepEqual([new Set(w.log.paid).size, w.log.settled.length], [1, 1]);
  }
});

test("a payment that was signed but not sent after all isn't counted", async () => {
  const w = world();
  const job = jobOf(w, { fetch: async (input, init) => { if (new Headers(init?.headers ?? input.headers).has("payment-signature") && new URL(input.url ?? input).host === "ids.seller.example") throw Object.assign(new Error("not sealed"), { paid: false }); return w.fetch(input, init); } });
  await assert.rejects(job.step("a", URL_A), /not sealed/);
  assert.deepEqual(await job.report(), { id: "report", maxTotalUsd: 0.25, spentUsd: 0.001, leftUsd: 0.249, checksUsd: 0.001, steps: {} });
});

test("an error after paying goes to the caller; the next call asks again with the same payment", async () => {
  const w = world();
  w.on = (n, header) => { if (n === 1) { w.settle(header); return Response.json({ error: "database down" }, { status: 500 }); } return n === 2 ? w.answer(PLAIN) : undefined; };
  const job = jobOf(w);
  assert.equal((await job.step("a", PLAIN)).status, 500);
  assert.equal((await job.report()).steps.a.state, "open");
  assert.equal((await job.step("a", PLAIN)).status, 200);
  assert.equal(w.log.paid[0], w.log.paid[1]);
  // The endpoint has delivered, so another step may buy there.
  assert.equal((await job.step("b", PLAIN)).status, 200);
});

test("a 200 that reports an error is not the answer; a 202 is what was bought", async () => {
  const w = world();
  w.on = (n) => (n === 1 ? Response.json({ error: "upstream timeout" }) : n === 2 ? Response.json({ ok: 1 }) : new Response("{}", { status: 202, headers: { location: "/jobs/7" } }));
  const store = memoryStore();
  const job = jobOf(w, { store });
  assert.deepEqual(await (await job.step("a", PLAIN)).json(), { error: "upstream timeout" });
  assert.deepEqual(await (await job.step("a", PLAIN)).json(), { ok: 1 });
  assert.equal((await job.step("b", URL_B)).status, 202);
  const kept = await jobOf(w, { store }).step("b", URL_B);
  assert.deepEqual([kept.status, kept.headers.get("location"), w.log.paid.length], [202, "/jobs/7", 3]);
});

test("\"not ready yet\": kept when it says where to look, asked again with the same payment when it doesn't", async () => {
  const queued = { status: "queued", report_id: "PI-88213", message: "Request it again in a few seconds to receive it." };
  const w = world();
  w.on = (n) => (n === 1 ? Response.json(queued) : n === 2 ? w.answer(PLAIN) : Response.json({ ...queued, status_url: "https://ids.other.example/jobs/8" }));
  const job = jobOf(w);
  assert.equal((await (await job.step("a", PLAIN)).json()).status, "queued");
  assert.equal((await job.report()).steps.a.state, "open");
  assert.equal((await (await job.step("a", PLAIN)).json()).bought, "/v1/c");
  assert.equal(w.log.paid[0], w.log.paid[1]);
  await job.step("b", URL_B);
  assert.equal((await (await job.step("b", URL_B)).json()).status_url, "https://ids.other.example/jobs/8");
  assert.equal(w.log.paid.length, 3);
});

test("no answer at all: the next call asks again with the same payment", async () => {
  const w = world();
  w.on = () => new Error("socket hang up");
  const job = jobOf(w);
  await assert.rejects(job.step("a", URL_A), code("answer_lost"));
  await assert.rejects(job.step("a", URL_A), code("answer_lost"));
  w.on = undefined;
  assert.equal((await job.step("a", URL_A)).status, 200);
  assert.equal(new Set(w.log.paid).size, 1);
});

test("an answer that breaks off halfway is asked for again", async () => {
  const w = world();
  w.on = (n) => (n === 1 ? new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([123])); }, pull(c) { c.error(new Error("terminated")); } }), { headers: { "content-type": "text/plain" } }) : undefined);
  const job = jobOf(w);
  await assert.rejects(job.step("a", URL_A), (e) => code("answer_lost")(e) && /same payment/.test(e.message));
  assert.equal((await job.step("a", URL_A)).status, 200);
  assert.equal(new Set(w.log.paid).size, 1);
});

test("the budget holds for all runs and for the checks: refused before the preflight", async () => {
  const w = world();
  const store = memoryStore();
  await jobOf(w, { store, maxTotalUsd: 0.062 }).step("a", URL_A); // 0.021
  const job = jobOf(w, { store, maxTotalUsd: 0.062 });
  await job.step("b", URL_B); // 0.042
  // $0.02 left: enough for the seller, not for the seller and the check.
  await assert.rejects(job.step("c", PLAIN), (e) => code("over_total_budget")(e) && e.spent.totalUsd === 0.042 && /\$0\.02 of its \$0\.062/.test(e.message));
  assert.deepEqual([w.log.preflights, w.log.paid.length], [2, 2]);
  assert.equal((await jobOf(w, { store, maxTotalUsd: 0.063 }).step("c", PLAIN)).status, 200, "the owner raised the budget");
});

test("steps at the same time can't both spend the rest", async () => {
  const w = world();
  const job = jobOf(w, { maxTotalUsd: 0.05 });
  const done = await Promise.allSettled(["a", "b", "c", "d"].map((name) => job.step(name, `${URL_A}&n=${name}`)));
  assert.equal(done.filter((d) => d.status === "fulfilled").length, 2);
  assert.ok(done.filter((d) => d.status === "rejected").every((d) => d.reason.code === "over_total_budget"));
  assert.equal(w.log.paid.length, 2);
  const { spentUsd } = await job.report();
  assert.ok(spentUsd <= 0.05, String(spentUsd));
});

test("checks at the same time can't pass the budget either", async () => {
  const w = world({ price: 400 });
  const job = jobOf(w, { maxTotalUsd: 0.0015 }); // one check and one payment
  const done = await Promise.allSettled(["a", "b", "c"].map((name) => job.step(name, `${URL_A}&n=${name}`)));
  assert.ok(done.some((d) => d.reason?.code === "over_total_budget"));
  assert.equal(w.log.preflights, 1);
  assert.ok((await job.report()).spentUsd <= 0.0015);
});

test("the same step twice at once in one process: one payment, two answers", async () => {
  const w = world();
  const job = jobOf(w);
  const [x, y] = await Promise.all([job.step("a", URL_A), job.step("a", URL_A)]);
  assert.deepEqual(await x.json(), await y.json());
  assert.equal(w.log.paid.length, 1);
});

test("two runs of one job at the same time: one of them pays the step", async () => {
  const w = world();
  const store = memoryStore();
  const done = await Promise.allSettled([jobOf(w, { store }), jobOf(w, { store }), jobOf(w, { store })].map((job) => job.step("a", URL_A)));
  assert.equal(new Set(w.log.paid).size, 1);
  assert.equal(w.log.settled.length, 1);
  assert.ok(done.some((d) => d.status === "fulfilled"));
  for (const d of done) if (d.status === "rejected") assert.equal(d.reason.code, "step_running");
  assert.equal((await jobOf(w, { store }).step("a", URL_A)).status, 200);
});

test("while one run waits for the seller, the other gets that run's answer when the seller has none for it", async () => {
  const w = world();
  const store = memoryStore();
  let give;
  w.on = (n, header) => {
    if (n === 1) { w.settle(header); return new Promise((resolve) => { give = () => resolve(w.answer(PLAIN)); }); }
    return undefined; // the same payment again: used, a 402
  };
  const first = jobOf(w, { store }).step("a", PLAIN);
  while (!give) await new Promise((r) => { setTimeout(r, 1); });
  const slow = { ...store, get: async (key) => { if (key === '["report","a"]' && w.log.paid.length > 1) { give(); await first; } return store.get(key); } };
  const second = await jobOf(w, { store: slow }).step("a", PLAIN);
  assert.deepEqual(await second.json(), await (await first).json());
  assert.equal(new Set(w.log.paid).size, 1);
});

test("another request can't pass for the step", async () => {
  const w = world();
  const job = jobOf(w);
  await job.step("a", URL_A, { method: "POST", body: "{\"q\":1}" });
  for (const [url, init] of [[URL_A, { method: "POST", body: "{\"q\":2}" }], [URL_A, {}], [`${URL_A}&x=1`, { method: "POST", body: "{\"q\":1}" }]]) {
    await assert.rejects(job.step("a", url, init), code("step_changed"));
  }
  assert.equal((await job.step("a", `${URL_A}#part`, { method: "post", body: new TextEncoder().encode("{\"q\":1}") })).status, 200, "the same request written another way");
  assert.equal(w.log.paid.length, 1);
  await assert.rejects(job.step("b", URL_A, { method: "POST", body: new FormData() }), TypeError);
});

test("payment ids: only for sellers that take them, as x402 wants them, one per job, step and request, and not to be guessed", async () => {
  const w = world();
  await jobOf(w).step("a", URL_A);
  await jobOf(w).step("a", URL_A); // another store: another secret
  await jobOf(w).step("b", PLAIN);
  assert.equal(w.log.ids.length, 2);
  for (const id of w.log.ids) assert.match(id, /^[a-zA-Z0-9_-]{16,128}$/);
  assert.notEqual(w.log.ids[0], w.log.ids[1]);
  const [withId, , without] = w.log.paid.map((header) => decode(header).extensions);
  assert.deepEqual(withId, { "payment-identifier": { info: { required: false, id: w.log.ids[0] }, schema: { type: "object" } } });
  assert.equal(without, undefined);
});

test("a lost store: with the same secret the seller gives back what was bought, and doesn't charge the new payment", async () => {
  const w = world();
  const secret = "a secret of the owner";
  await jobOf(w, { secret }).step("a", URL_A);
  const res = await jobOf(w, { secret }).step("a", URL_A);
  assert.equal((await res.json()).again, true);
  assert.deepEqual([new Set(w.log.ids).size, w.log.settled.length], [1, 1]);
  await jobOf(w, { secret, id: "another" }).step("a", URL_A);
  await jobOf(w, { secret: "another secret, as long" }).step("a", URL_A);
  await jobOf(w, { secret }).step("b", URL_A);
  assert.equal(new Set(w.log.ids).size, 4);
  const store = memoryStore();
  const texts = [];
  await jobOf(w, { secret, store: { get: store.get, swap: (key, old, next) => { texts.push(next); return store.swap(key, old, next); } } }).step("a", URL_A);
  assert.ok(texts.length && !texts.some((t) => t.includes(secret)), "the secret isn't written down");
  // A later run without it: new steps get a random one.
  assert.equal((await jobOf(w, { store }).step("c", URL_A)).status, 200);
  assert.match(w.log.ids.at(-1), /^job_[0-9a-f]{64}$/);
});

test("a store that can't write the payment down: it isn't sent", async () => {
  const w = world();
  const store = memoryStore();
  const job = jobOf(w, { diagnoseOnFailure: true, store: { get: store.get, swap: (key, old, next) => { if (next.includes("payment-signature")) throw new Error("disk full"); return store.swap(key, old, next); } } });
  await assert.rejects(job.step("a", URL_A), /disk full/);
  assert.equal(w.log.paid.length, 0);
  assert.equal(w.log.preflights, 1, "and no diagnosis is bought: the seller did nothing wrong");
});

test("a store that fails after paying doesn't cost the caller the answer", async () => {
  const w = world();
  const store = memoryStore();
  let broken = true;
  const flaky = { get: store.get, swap: (key, old, next) => { if (broken && w.log.paid.length) throw new Error("disk full"); return store.swap(key, old, next); } };
  assert.equal((await jobOf(w, { store: flaky }).step("a", URL_A)).status, 200);
  broken = false;
  assert.equal((await (await jobOf(w, { store: flaky }).step("a", URL_A)).json()).again, true);
  assert.equal(w.log.settled.length, 1);
});

test("the store lost an answer it had: asked for again with the same payment", async () => {
  const w = world();
  const store = memoryStore();
  await jobOf(w, { store }).step("a", URL_A);
  const holey = { ...store, get: async (key) => (key === '["report","a"]' ? null : store.get(key)) };
  assert.equal((await (await jobOf(w, { store: holey }).step("a", URL_A)).json()).again, true);
  assert.equal(new Set(w.log.paid).size, 1);
});

test("something else under the job's name in the store: stopped, not started afresh", async () => {
  const w = world();
  const store = memoryStore();
  await store.swap('["report"]', null, '{"v":2}');
  await assert.rejects(jobOf(w, { store }).step("a", URL_A), /job of this version/);
  assert.equal(w.log.asked, 0);
});

test("a free answer is kept too; a free error isn't, and leaves nothing behind", async () => {
  const w = world();
  w.on = (n) => (n === 1 ? new Response("later", { status: 503 }) : Response.json({ n }));
  const job = jobOf(w);
  assert.equal((await job.step("a", "https://free.example/x")).status, 503);
  assert.deepEqual((await job.report()).steps, {});
  assert.deepEqual(await (await job.step("a", "https://free.example/x")).json(), { n: 2 });
  assert.deepEqual(await (await job.step("a", "https://free.example/x")).json(), { n: 2 });
  assert.deepEqual(await job.report(), { id: "report", maxTotalUsd: 0.25, spentUsd: 0, leftUsd: 0.25, checksUsd: 0, steps: { a: { state: "done", usd: 0, paymentId: null } } });
});

test("checkAnswers: the check counts in the budget, its cost is kept free, and a held answer isn't bought again", async () => {
  let verdict = "red";
  const w = world({ check: () => ({ verdict }) });
  const options = { checkAnswers: "paid" };
  await assert.rejects(jobOf(w, { ...options, maxTotalUsd: 0.03 }).step("a", URL_A), code("over_total_budget"));
  assert.deepEqual([w.log.preflights, w.log.paid.length], [0, 0]);
  const job = jobOf(w, options);
  await assert.rejects(job.step("a", URL_A), code("answer_injection"));
  assert.equal((await job.report()).checksUsd, 0.011);
  verdict = "green";
  const res = await job.step("a", URL_A);
  assert.equal(res.headers.get("x-answer-check"), "green");
  assert.equal(w.log.settled.length, 1);
  await job.step("a", URL_A);
  assert.equal(w.log.checks, 2, "a kept answer isn't checked again");
});

test("what a job needs, and what it doesn't take", async () => {
  const w = world();
  for (const options of [{ id: "" }, { id: undefined }, { id: "x".repeat(201) }, { maxTotalUsd: undefined }, { maxTotalUsd: 0 }, { maxPerSellerUsd: 1 }, { store: {} }, { secret: "short" }]) {
    assert.throws(() => jobOf(w, options), TypeError, JSON.stringify(options));
  }
  await assert.rejects(jobOf(w).step("", URL_A), TypeError);
  await assert.rejects(jobOf(w).step("a", "not a url"), TypeError);
  const job = jobOf(w);
  assert.equal((await job.step("__proto__", URL_A)).status, 200);
  await job.step("__proto__", URL_A);
  assert.equal(w.log.paid.length, 1);
});

test("maxUsd of a step lowers the job's own", async () => {
  const w = world();
  const job = jobOf(w);
  await assert.rejects(job.step("a", URL_A, {}, { maxUsd: 0.01 }));
  assert.equal(w.log.paid.length, 0);
  assert.equal((await job.step("a", URL_A, {}, { maxUsd: 0.02 })).status, 200);
});

const withFolder = async (use) => {
  const dir = await mkdtemp(join(tmpdir(), "x402-job-"));
  try { return await use(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};

test("fileStore: another process finds the job, only its owner can read it, and old versions are emptied", () => withFolder(async (dir) => {
  const w = world();
  await firstRunEnds(w, fileStore(join(dir, "jobs")), URL_A, { options: { id: "report 2026/12: \"CON\"" } });
  const job = jobOf(w, { store: fileStore(join(dir, "jobs")), id: "report 2026/12: \"CON\"" });
  assert.equal((await (await job.step("a", URL_A)).json()).again, true);
  assert.equal(w.log.settled.length, 1);
  const folders = await readdir(join(dir, "jobs"));
  assert.equal(folders.length, 2, "the job and its one answer");
  for (const folder of folders) {
    assert.match(folder, /^job-[a-zA-Z0-9_-]+$/);
    const names = (await readdir(join(dir, "jobs", folder))).sort((a, b) => a - b);
    assert.deepEqual(names, names.map((_, i) => String(i + 1)), "no drafts left");
    for (const [i, name] of names.entries()) {
      const path = join(dir, "jobs", folder, name);
      assert.equal((await readFile(path, "utf8")) !== "", i === names.length - 1);
      if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o077, 0);
    }
  }
}));

test("fileStore: several processes changing one value at the same time lose nothing", () => withFolder(async (dir) => {
  const script = `
    import { fileStore } from ${JSON.stringify(new URL("../job.js", import.meta.url).href)};
    const store = fileStore(process.argv[1]);
    for (let i = 0; i < 25; i += 1) for (;;) { const old = await store.get("n"); if (await store.swap("n", old, String(Number(old ?? 0) + 1))) break; }
  `;
  const ends = await Promise.all([1, 2, 3, 4].map(() => new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, dir], { stdio: ["ignore", "inherit", "inherit"] });
    child.on("exit", resolve);
  })));
  assert.deepEqual(ends, [0, 0, 0, 0]);
  assert.equal(await fileStore(dir).get("n"), "100");
}));
