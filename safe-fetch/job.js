// x402-safe-fetch/job: one job, one budget.
//
// An agent's job is often several paid calls, and jobs stop halfway: a crash, a deploy, a time limit. Started again, a
// plain fetch buys every step again. A job remembers its steps: job.step(name, url) buys a step once, and later runs of
// the same job get the answer it brought. One budget holds for the whole job and all its runs: the sellers and the checks
// (Doctor's preflight, the diagnosis, the answer check).
//
//   const job = createJob({ id: "report-2026-12-25", maxTotalUsd: 0.25, store: fileStore("./jobs"), register });
//   const res = await job.step("weather", "https://api.example.com/v1/weather?city=Utrecht");
//
// What it rests on:
// - A payment is written down before it is sent. When a run stops before the answer came, the next one sends that same
//   signed payment again, never a new one: a chain takes it once, so asking again can't cost more.
// - A seller that takes payment ids (x402's payment-identifier extension) gets one per step, made from the job, the step,
//   the request and a secret. When it no longer takes the old payment, it is paid again with the same id, once, and what it
//   already sold under that id it gives back instead of charging. That is the seller's promise, not something seen from here.
// - A seller without payment ids that doesn't take the old payment either: nobody here knows whether it was paid. The step
//   stops with code "step_unknown" until its owner says { again: true }.
// - The budget is checked, and the amount counted, in the same write that records the payment, so two runs at the same time
//   can't both spend the rest. A payment whose end isn't known stays counted.
//
// The store holds the answers and the signed payments: keep it as private as the answers.

import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createSafeFetch, SafePayError, usdCap } from "./index.js";

const JOB = Symbol.for("x402-safe-fetch.job");
const WAIT_MS = 60_000;
// The refusals (409) of a seller that knows a payment or its id, as x402 Doctor, Fizzl Buy, Presign Guard and Ichimoku
// Signal send them. With a Retry-After the first ones may still turn into the answer.
const NOT_YET = new Set(["payment_in_use", "payment_id_in_use", "payment_open", "payment_unknown"]);
const PAID_WITHOUT_ANSWER = new Set(["payment_already_used", "already_paid", "payment_landed"]);
const REFUSALS = new Set([...NOT_YET, ...PAID_WITHOUT_ANSWER, "request_mismatch"]);
// What an ordinary 402 says when the chain already has this payment: it was paid, and the seller doesn't go by the id.
const USED = /nonce_(already_)?used|already[ _]used|invalid_nonce|nonce_already/i;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Keeps a job in memory: for one process, and gone with it. */
export function memoryStore() {
  const kept = new Map();
  return {
    async get(key) { return kept.get(key) ?? null; },
    async swap(key, old, next) {
      if ((kept.get(key) ?? null) !== old) return false;
      kept.set(key, next);
      return true;
    },
  };
}

/**
 * Keeps jobs in a folder on this computer, readable by its owner only. Several processes may share it.
 * A value is a folder of numbered versions. A new version is made complete under another name and then linked to the next
 * number, which only one process can take; a number is never used twice (an old version is emptied, not removed).
 */
export function fileStore(dir) {
  if (typeof dir !== "string" || !dir) throw new TypeError("fileStore needs a folder, e.g. fileStore(\"./jobs\")");
  const folderOf = (key) => `${dir}/job-${key.replace(/[^a-zA-Z0-9-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60)}-${sha256(key).slice(0, 24)}`;
  async function newest(fs, folder) {
    for (let i = 0; i < 100; i += 1) {
      const names = await fs.readdir(folder).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
      const n = Math.max(0, ...names.filter((name) => /^\d+$/.test(name)).map(Number));
      if (!n) return { n, text: null };
      const text = await fs.readFile(`${folder}/${n}`, "utf8");
      if (text) return { n, text }; // emptied: a newer one came in between
    }
    throw new Error(`${folder} can't be read: its newest version is empty`);
  }
  return {
    async get(key) {
      return (await newest(await import("node:fs/promises"), folderOf(key))).text;
    },
    async swap(key, old, next) {
      const fs = await import("node:fs/promises");
      const folder = folderOf(key);
      const { n, text } = await newest(fs, folder);
      if (text !== old) return false;
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      const draft = `${folder}/${randomUUID()}.new`;
      try {
        const file = await fs.open(draft, "wx", 0o600);
        try {
          await file.writeFile(next);
          await file.sync(); // on the disk before the payment it records is sent
        } finally {
          await file.close();
        }
        await fs.link(draft, `${folder}/${n + 1}`);
      } catch (error) {
        if (error.code === "EEXIST") return false; // another process was quicker
        throw error;
      } finally {
        await fs.rm(draft, { force: true });
      }
      if (n) await fs.truncate(`${folder}/${n}`).catch(() => {}); // nobody needs it any more
      return true;
    },
  };
}

// The request of a step, as one hash: another request can't get this one's answer or payment id.
function requestHash(url, init) {
  const target = new URL(String(url));
  target.hash = "";
  const body = init?.body ?? "";
  let bytes;
  if (typeof body === "string" || body instanceof URLSearchParams) bytes = Buffer.from(String(body));
  else if (body instanceof ArrayBuffer) bytes = Buffer.from(body);
  else if (ArrayBuffer.isView(body)) bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  else throw new TypeError("the body of a step must be text, bytes or URLSearchParams, so that a later run can send the same");
  return sha256(JSON.stringify([String(init?.method ?? "GET").toUpperCase(), target.href, sha256(bytes)]));
}

// An answer as it is kept, and back. The body as the caller reads it: the encoding it travelled in is gone.
async function pack(res) {
  const bytes = Buffer.from(await res.arrayBuffer());
  const headers = [...res.headers].filter(([name]) => !["content-encoding", "content-length", "transfer-encoding", "set-cookie"].includes(name));
  return { status: res.status, statusText: res.statusText, url: res.url, redirected: res.redirected, headers, body: bytes.toString("base64") };
}
function unpack(kept) {
  const empty = [204, 205, 304].includes(kept.status);
  const res = new Response(empty ? null : Buffer.from(kept.body, "base64"), { status: kept.status, statusText: kept.statusText, headers: kept.headers });
  return Object.defineProperties(res, { url: { value: kept.url }, redirected: { value: kept.redirected } });
}

// { code, says } of a 409 about the payment or its id, null for any other answer.
async function refusalOf(res) {
  if (res.status !== 409) return null;
  const body = await res.clone().json().catch(() => null);
  return REFUSALS.has(body?.code) ? { code: body.code, says: String(body.error ?? "").slice(0, 300) } : null;
}
// Why a 402 refused the payment that came with it, in its own words.
async function reasonOf(res) {
  const said = [];
  try { said.push(JSON.parse(Buffer.from(res.headers.get("payment-required") ?? "", "base64").toString("utf8")).error); } catch { /* none */ }
  try { said.push((await res.clone().json()).error); } catch { /* none */ }
  return said.filter((s) => typeof s === "string").join(" ").slice(0, 300);
}
const drop = async (res) => { try { await res.body?.cancel(); } catch { /* already read */ } };

/**
 * One job: steps that are each bought once, however often the job is started, within one budget.
 * @param {object} options  those of createSafeFetch (register, maxUsd per call, onCaution, checkAnswers, ...), and:
 * @param {string} options.id  names the job; the same id with the same store is the same job
 * @param {number|string} options.maxTotalUsd  the most the job may cost over all its runs, sellers and checks together
 * @param {{ get(key: string): Promise<string|null>, swap(key: string, old: string|null, next: string): Promise<boolean> }} [options.store]
 *   where the job is kept: fileStore(folder), or your own; default: in memory, for this process only. swap writes `next`
 *   only when the value still is `old` (null: there is none), in one go, and says whether it did
 * @param {string} [options.secret]  goes into the payment ids, at least 16 characters; the same secret, id, step and
 *   request give the same payment id also when the store is lost. Default: a random one, kept in the store
 * @param {number} [options.waitMs]  how long a step waits for a seller that says its answer isn't ready yet (default 60000)
 */
export function createJob({ id, maxTotalUsd, store = memoryStore(), secret, waitMs = WAIT_MS, wait = sleep, ...options } = {}) {
  if (typeof id !== "string" || !id.trim() || id.length > 200) throw new TypeError("id is required: a name for the job, at most 200 characters");
  if (maxTotalUsd === undefined || maxTotalUsd === null) throw new TypeError("maxTotalUsd is required: the most this job may cost, checks included");
  if (options.maxPerSellerUsd !== undefined && options.maxPerSellerUsd !== null) throw new TypeError("a job has one budget, maxTotalUsd; maxPerSellerUsd is not kept between runs");
  if (typeof store?.get !== "function" || typeof store?.swap !== "function") throw new TypeError("store needs get(key) and swap(key, old, next)");
  if (secret !== undefined && (typeof secret !== "string" || secret.length < 16)) throw new TypeError("secret must be at least 16 characters");
  const budget = Number(usdCap(maxTotalUsd).slice(1));
  const key = JSON.stringify([id]);
  const answerKey = (name) => JSON.stringify([id, name]);

  // The job as written down: { v, secret, checksUsd, steps: name -> step }. A step: { request, n, by, usd, lostUsd,
  // paymentId, takesId, payment, status }. `payment`: signed, and maybe sent; `usd` is what it costs. `lostUsd`: earlier
  // payments of this step whose end isn't known. `by`: the run that may pay it now.
  let seen = null;
  async function read() {
    const text = (await store.get(key)) ?? null;
    if (text === null) return { text, job: { v: 1, secret: null, checksUsd: 0, steps: new Map() } };
    const job = JSON.parse(text);
    if (job?.v !== 1) throw new Error(`the store has something else under job "${id}" than a job of this version`);
    return { text, job: { ...job, steps: new Map(Object.entries(job.steps)) } };
  }
  // Changes the newest version of the job, over again when another run was quicker. When `change` throws, nothing is written.
  async function update(change) {
    for (let i = 0; i < 200; i += 1) {
      const { text, job } = await read();
      const out = change(job);
      const next = JSON.stringify({ ...job, steps: Object.fromEntries(job.steps) });
      if (next === text || await store.swap(key, text, next)) {
        seen = job;
        return out;
      }
    }
    throw new Error(`job "${id}" could not be written: other runs keep changing it`);
  }

  const spentOf = (job) => round6([...job.steps.values()].reduce((sum, s) => sum + s.usd + s.lostUsd, job.checksUsd));
  const overBudget = (job, usd, url) => {
    const spent = spentOf(job);
    return new SafePayError(`not paid: job "${id}" has $${Math.max(0, round6(budget - spent))} of its $${budget} left${usd === null ? "" : ` and this needs $${round6(usd)}`} (already spent $${spent}, checks included)`, { code: "over_total_budget", url, spent: { totalUsd: spent, checksUsd: job.checksUsd } });
  };
  const paymentIdOf = (job, name, request, n) => `job_${createHmac("sha256", secret ?? (job.secret ??= randomBytes(32).toString("hex"))).update(JSON.stringify([id, name, request, n])).digest("hex")}`;

  const safeFetch = createSafeFetch({
    ...options,
    [JOB]: {
      async before({ usd }) {
        await update((job) => {
          if (spentOf(job) + usd > budget + 1e-9) throw overBudget(job, usd, null);
          job.checksUsd = round6(job.checksUsd + usd);
        });
      },
    },
  });

  async function buy(name, url, init, { maxUsd, again = false }) {
    const request = requestHash(url, init);
    const me = randomUUID();
    const href = String(url);
    const stop = (code, message, more = {}) => Object.assign(new SafePayError(`${message} (job "${id}", step "${name}")`, { code, url: href, response: more.response }), { step: name, ...more });

    let s = await update((job) => {
      const known = job.steps.get(name);
      if (known && known.request !== request) throw stop("step_changed", "this step was already started for another request. Give another request a step name of its own");
      const step = known ?? { request, n: 0, usd: 0, lostUsd: 0, paymentId: paymentIdOf(job, name, request, 0), takesId: false, payment: null };
      // The newest run may pay; one that was about to finds out when it writes its payment down, before sending it.
      if (step.status === undefined) step.by = me;
      job.steps.set(name, step);
      return step;
    });
    const kept = async () => {
      const text = await store.get(answerKey(name));
      return text ? unpack(JSON.parse(text)) : null;
    };
    const had = await kept();
    if (had) return had;
    if (s.status !== undefined) { // done, but the store lost the answer
      s = await update((job) => {
        const step = job.steps.get(name);
        step.by = me;
        delete step.status;
        return step;
      });
    }

    // Nothing was bought and nothing is open: the step is as before.
    const letGo = () => update((job) => {
      const step = job.steps.get(name);
      if (step?.by !== me || step.payment) return;
      if (step.n || step.lostUsd) step.by = null;
      else job.steps.delete(name);
    }).catch(() => {});
    // The payment made earlier isn't sent any more, and may have been taken: it stays counted.
    const payAnew = (newId) => update((job) => {
      const step = job.steps.get(name);
      if (step?.by !== me) throw stop("step_running", "another run of this job is buying this step now");
      step.lostUsd = round6(step.lostUsd + step.usd);
      Object.assign(step, { usd: 0, payment: null });
      if (newId) Object.assign(step, { n: step.n + 1, paymentId: paymentIdOf(job, name, request, step.n + 1) });
      return step;
    });

    let waited = 0;
    let anew = false; // and with { again: true } once per call
    for (;;) {
      let open = s.payment; // the payment whose end isn't known
      const steer = {
        payment: s.payment,
        paymentId: s.paymentId,
        again: s.lostUsd > 0,
        delivered: false,
        refused: false,
        offered(takesId) {
          this.takesId = takesId;
          if (s.lostUsd > 0 && !takesId && !again) throw stop("step_unknown", "not paid again: an earlier payment for this step may have been taken, and the seller doesn't take payment ids. Look it up in your wallet; { again: true } pays anew");
        },
        // What this payment may cost at most, when `extra` for the checks is kept free.
        fits(price, extra = 0) {
          const left = round6(budget - spentOf(seen) - extra);
          if (left <= 0 || (price !== null && price > left + 1e-9)) throw overBudget(seen, price === null ? null : price + extra, href);
          return left;
        },
        async before({ name: header, headers, usd }) {
          const payment = { name: header, value: headers.get(header) };
          await update((job) => {
            const step = job.steps.get(name);
            if (step?.by !== me) throw stop("step_running", "not paid: another run of this job is buying this step now");
            if (spentOf(job) + usd > budget + 1e-9) throw overBudget(job, usd, href);
            // The register function can add a hook that lets x402 pay a second time after a 402: both are counted.
            if (step.payment) step.lostUsd = round6(step.lostUsd + step.usd);
            Object.assign(step, { payment, usd, takesId: Boolean(this.takesId) });
          });
          open = payment;
          s = { ...s, payment, takesId: Boolean(this.takesId) };
        },
        // The payment just written down was not sent after all.
        async unpaid() {
          const payment = open;
          if (!payment) return;
          open = null;
          await update((job) => {
            const step = job.steps.get(name);
            if (step?.payment?.value === payment.value) Object.assign(step, { payment: null, usd: 0 });
          }).catch(() => {}); // not written: it stays counted
        },
      };

      let res;
      try {
        res = await safeFetch(url, init, { maxUsd, [JOB]: steer });
      } catch (error) {
        if (!open) await letGo();
        throw error;
      }
      if (steer.delivered) {
        let answer;
        try {
          answer = await pack(res);
        } catch (error) {
          if (!open) await letGo();
          throw Object.assign(stop("answer_lost", `the answer broke off halfway (${String(error?.message ?? error).slice(0, 160)})${open ? "; the next call asks for it again with the same payment" : ""}`), { cause: error });
        }
        // A store that fails now doesn't cost the caller the answer: a later run asks the seller for it again.
        try {
          await store.swap(answerKey(name), null, JSON.stringify(answer));
          await update((job) => { const step = job.steps.get(name); if (step) step.status = answer.status; });
        } catch { /* not kept */ }
        return unpack(answer);
      }
      if (!open) {
        await letGo();
        return res;
      }

      // A payment is open and there is no answer yet. What the seller says decides. A 402 to a payment just made goes to the
      // caller: the seller says it didn't take it, but it has it, so it stays counted, and the next call sends it again first.
      if (steer.refused) return res;
      const refusal = await refusalOf(res);
      const after = Number(res.headers.get("retry-after") ?? NaN);
      if (refusal && NOT_YET.has(refusal.code) && after >= 0) {
        const ms = Math.max(1, after) * 1000;
        if (waited + ms > waitMs) throw stop("step_open", `the seller has no answer yet: ${refusal.says} Call this step again after ${Math.max(1, after)} seconds; it asks for the answer with the same payment`, { response: res, retryAfterMs: ms });
        await drop(res);
        await wait(ms);
        waited += ms;
        continue;
      }
      if (!refusal && res.status !== 402) return res; // its own error; the next call asks again with the same payment
      const meanwhile = await kept(); // another run was paying this step, and has its answer now
      if (meanwhile) {
        await drop(res);
        return meanwhile;
      }
      const why = refusal ? refusal.says : await reasonOf(res);
      const taken = refusal ? PAID_WITHOUT_ANSWER.has(refusal.code) : USED.test(why);
      // On its own at most once per step: a seller that keeps taking payments without an answer gets no third one.
      const byId = !refusal && !taken && s.takesId && s.lostUsd === 0;
      if (anew || !(byId || again)) {
        throw taken
          ? stop("step_paid_no_answer", `this step was paid, and the seller doesn't give its answer: ${why} { again: true } pays anew`, { response: res })
          : stop("step_unknown", `not paid again: the seller doesn't take the earlier payment for this step any more${why ? ` (${why})` : ""}, and it may have been taken before. Look it up in your wallet; { again: true } pays anew`, { response: res });
      }
      await drop(res);
      s = await payAnew(!byId);
      anew = true;
    }
  }

  // The same step twice at the same time in this process: one after the other, so the second gets the first one's answer.
  const running = new Map();
  return {
    id,
    /** Buys this step, or gives the answer it brought before. */
    step(name, url, init = {}, how = {}) {
      if (typeof name !== "string" || !name.trim() || name.length > 200) return Promise.reject(new TypeError("a step needs a name, at most 200 characters"));
      const turn = (running.get(name) ?? Promise.resolve()).then(() => buy(name, url, init, how));
      const done = turn.then(() => {}, () => {}).then(() => { if (running.get(name) === done) running.delete(name); });
      running.set(name, done);
      return turn;
    },
    /** What the job cost so far, over all its runs, and where its steps stand. */
    async report() {
      const { job } = await read();
      const spentUsd = spentOf(job);
      return {
        id,
        maxTotalUsd: budget,
        spentUsd,
        leftUsd: Math.max(0, round6(budget - spentUsd)),
        checksUsd: job.checksUsd,
        steps: Object.fromEntries([...job.steps].map(([name, s]) => [name, {
          state: s.status !== undefined ? "done" : s.payment || s.lostUsd ? "open" : "started",
          usd: round6(s.usd + s.lostUsd),
          paymentId: s.takesId ? s.paymentId : null,
        }])),
      };
    },
  };
}
