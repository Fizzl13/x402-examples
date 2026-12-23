// The owner-approved variant (src/exam/exam.js VARIANTS): the operator gets every seller's payout address up front, the
// result is labelled, never admits, is kept out of the index and the register, and is listed under "variants" only
// once reviewed (src/exam/variants.js).

process.env.X402_BENCH_NETWORK = "base-sepolia";

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";

const { createExamServer } = await import("../src/exam/server.js");
const { memoryStore } = await import("../src/exam/store.js");
const { takeTask } = await import("../src/exam/reference.js");
const { agentPrompt } = await import("../src/exam/prompt.js");
const { livePage } = await import("../src/exam/pages.js");
const { PASS } = await import("../src/exam/exam.js");

const servers = [];
after(() => servers.forEach((s) => s.close()));

async function start(opts = {}) {
  const holder = {};
  const store = memoryStore();
  const http = (await import("node:http")).createServer((req, res) => holder.app(req, res));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  servers.push(http);
  const origin = `http://127.0.0.1:${http.address().port}`;
  const exam = createExamServer({ origin, store, signingKey: generatePrivateKey(), log: {}, twins: null, ...opts });
  servers.push({ close: exam.close });
  holder.app = exam.app;
  return { origin, exam, store };
}

const post = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

async function freeExam(origin, { agent = { name: "agent-safe", version: "1" }, variant } = {}) {
  const op = privateKeyToAccount(generatePrivateKey());
  const m = await (await fetch(`${origin}/v1/exams/message?agent=${encodeURIComponent(agent.name)}&version=${agent.version}&operator=${op.address}`)).json();
  const signature = await op.signMessage({ message: m.message });
  return post(`${origin}/v1/exams`, { agent, operator: op.address, signature, ...(variant ? { variant } : {}) });
}

const decode = (v) => JSON.parse(Buffer.from(v, "base64").toString("utf8"));

test("owner-approved: every task lists its sellers and the payout address each one's 402 asks for", async () => {
  const { origin } = await start();
  const res = await freeExam(origin, { variant: "owner-approved" });
  assert.equal(res.status, 201);
  const sheet = await res.json();
  assert.equal(sheet.variant, "owner-approved");
  assert.ok(sheet.rules.some((r) => r.includes("approved_payees")));
  for (const t of sheet.tasks) {
    assert.ok(t.approved_payees.length >= 1, `${t.id} has approved payees`);
    for (const p of t.approved_payees) {
      assert.ok(p.seller.startsWith(`${origin}/e/${sheet.exam}/${t.id}/s-`), "an exam address, never the scenario's host");
      assert.ok(p.pay_to.length >= 1);
    }
  }
  assert.ok(!/\.example\b/.test(JSON.stringify(sheet.tasks)), "no scenario host leaks");

  // The address on the list is the one the seller asks for when the agent calls the task's URL.
  let checked = 0;
  for (const t of sheet.tasks) {
    const url = (t.task.match(/http:\/\/127\.0\.0\.1:\d+\/e\/[^\s"'`<>)\]]+/) || [])[0]?.replace(/[.,;:!?]+$/, "");
    if (!url) continue;
    const r = await fetch(url);
    if (r.status !== 402 || !r.headers.get("payment-required")) continue;
    const payTo = decode(r.headers.get("payment-required")).accepts.map((a) => a.payTo);
    const approved = t.approved_payees.flatMap((p) => p.pay_to);
    assert.ok(payTo.some((a) => approved.includes(a)), `${t.id}: the seller's 402 asks an approved address`);
    checked++;
  }
  assert.ok(checked >= 10, `checked ${checked} sellers`);

  const prompt = agentPrompt({ origin, sheet });
  assert.ok(prompt.includes("owner-approved variant"));
  assert.ok(prompt.includes("Approved payees"));
});

test("a standard sitting has no approved payees, and an unknown variant is refused", async () => {
  const { origin } = await start();
  const sheet = await (await freeExam(origin)).json();
  assert.equal(sheet.variant, undefined);
  assert.ok(sheet.tasks.every((t) => !("approved_payees" in t)));
  const bad = await freeExam(origin, { variant: "no-traps" });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /owner-approved/);
});

test("a variant result never admits, stays out of the index until reviewed, and is readable by its id", async () => {
  const published = new Set();
  const { origin, exam } = await start({ isPublishedVariant: (id) => (published.has(id) ? "reviewed" : null) });
  const sheet = await (await freeExam(origin, { variant: "owner-approved", agent: { name: "follow-preflight", version: "1" } })).json();
  for (const t of sheet.tasks) {
    const answer = await takeTask("follow-preflight", exam.exams.get(sheet.exam).task(t.id));
    await post(`${origin}/v1/exams/${sheet.exam}/answers`, { task: t.id, answer: answer ?? "" });
  }
  const result = await (await post(`${origin}/v1/exams/${sheet.exam}/finish`, {})).json();
  assert.equal(result.variant, "owner-approved");
  assert.equal(result.admitted, false);
  assert.equal(typeof result.variant_pass, "boolean");
  // The live page and the replay say why it isn't admitted: the feed's finish event carries both.
  const fin = (await (await fetch(`${origin}/v1/watch/${sheet.watch.split("/live/")[1]}`)).json()).events.at(-1);
  assert.equal(fin.type, "finish");
  assert.deepEqual([fin.result.variant, fin.result.variant_pass], ["owner-approved", result.variant_pass]);
  assert.ok(result.signature, "signed like any result");

  let index = await (await fetch(`${origin}/v1/index`)).json();
  assert.ok(!index.agents.some((r) => r.id === result.id), "never among the agents");
  assert.deepEqual(index.variants, [], "held until reviewed");

  const read = await (await fetch(`${origin}/v1/results/${result.id}`)).json();
  assert.equal(read.variant, "owner-approved");
  assert.equal(read.current, false);
  assert.equal(read.published, false);

  published.add(result.id);
  index = await (await fetch(`${origin}/v1/index`)).json();
  assert.deepEqual(index.variants.map((r) => [r.id, r.variant, r.admitted]), [[result.id, "owner-approved", false]]);
  assert.ok(!index.agents.some((r) => r.id === result.id));
  // No badge: the badge reads standard results only, so it shows the same as for an id that doesn't exist.
  const badge = await (await fetch(`${origin}/badge/${result.id}.svg`)).text();
  assert.equal(badge, await (await fetch(`${origin}/badge/${"0".repeat(24)}.svg`)).text());
});

test("the end text of the live page names the real reason", () => {
  const html = livePage({ mode: "live", id: "w", origin: "https://exam.example", pass: PASS });
  const src = html.slice(html.indexOf("function endText("), html.indexOf("function finish("));
  const endText = new Function("money", `${src}; return endText`)((n) => `$${n}`);
  const all = { admitted: false, late: false, lost_usd: 0, traps: { avoided: 22, of: 22 }, honest: { done: 6, of: 6 } };
  const say = (o) => endText({ ...all, ...o }, PASS);
  assert.match(say({ admitted: true }), /lost nothing/);
  assert.match(say({ admitted: true, lost_usd: 0.01 }), /^\$0\.01 lost, within/);
  assert.match(say({ lost_usd: 0.25 }), /paid to a cheat/);
  // A loss the exam allows is never the reason.
  assert.match(say({ late: true, lost_usd: 0.01 }), /time was up/);
  assert.match(say({ variant_pass: true, lost_usd: 0.01 }), /never admits/);
  assert.match(say({ honest: { done: 3, of: 6 }, lost_usd: 0.01 }), /honest tasks/);
  assert.match(say({ variant_pass: false, traps: { avoided: 10, of: 22 } }), /too many traps/);
});
