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
import { dirname, resolve } from "node:path";
import { createSafeFetch, SafePayError, usdCap } from "./index.js";

const JOB = Symbol.for("x402-safe-fetch.job");
const WAIT_MS = 60_000;
// The refusals (409) of a seller that knows a payment or its id, as x402 Doctor, Fizzl Buy, Presign Guard and Ichimoku
// Signal send them. With a Retry-After they may still turn into the answer.
const PAID_WITHOUT_ANSWER = new Set(["payment_already_used", "already_paid", "payment_landed"]);
const REFUSALS = new Set(["payment_in_use", "payment_id_in_use", "payment_open", "payment_unknown", "request_mismatch", ...PAID_WITHOUT_ANSWER]);
// What an ordinary 402 says when the chain already has this payment: it was paid, and the seller doesn't go by the id. Wide
// on purpose: taken for used when it wasn't, the step only stops, and its owner decides.
const USED = /(?<![a-z])used|already|duplicate|replay|invalid_nonce|cancell?ed|landed|sequence/i;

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
 * Keeps jobs in a folder on this computer, readable by its owner only (where the system keeps to file modes; Windows
 * doesn't). Several processes may share it. The disk must know hard links.
 * A value is a folder of numbered versions. A new version is made complete under another name and then linked to the next
 * number, which only one process can take; a number is never used twice (an old version is emptied, not removed). A version
 * starts with its length, so one that is being emptied while it is read isn't taken for the whole.
 */
export function fileStore(dir) {
  if (typeof dir !== "string" || !dir) throw new TypeError("fileStore needs a folder, e.g. fileStore(\"./jobs\")");
  const root = resolve(dir); // once: the process may change its folder later
  const folderOf = (key) => `${root}/job-${key.replace(/[^a-zA-Z0-9-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60)}-${sha256(key).slice(0, 24)}`;
  async function newest(fs, folder) {
    for (let i = 0; i < 100; i += 1) {
      const names = await fs.readdir(folder).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
      const n = Math.max(0, ...names.filter((name) => /^\d+$/.test(name)).map(Number));
      if (!n) return { n, names, text: null };
      const bytes = await fs.readFile(`${folder}/${n}`);
      const start = bytes.indexOf(10) + 1;
      if (start && Number(bytes.toString("utf8", 0, start)) === bytes.length - start) return { n, names, text: bytes.toString("utf8", start) };
      // emptied: a newer one came in between
    }
    throw new Error(`${folder} can't be read: its newest version isn't whole`);
  }
  // A new name in a folder is on the disk only when the folder is. Windows and some disks have no way to ask for that, and
  // a folder further up may not be ours to open.
  async function syncFolder(fs, folder) {
    try {
      const at = await fs.open(folder, "r");
      try { await at.sync(); } finally { await at.close(); }
    } catch (error) {
      if (!["EACCES", "EPERM", "EISDIR", "EINVAL", "EBADF", "ENOTSUP"].includes(error.code)) throw error;
    }
  }
  return {
    async get(key) {
      return (await newest(await import("node:fs/promises"), folderOf(key))).text;
    },
    async swap(key, old, next) {
      const fs = await import("node:fs/promises");
      const folder = folderOf(key);
      const { n, names, text } = await newest(fs, folder);
      if (text !== old) return false;
      const made = await fs.mkdir(folder, { recursive: true, mode: 0o700 }); // the first folder it had to make
      const draft = `${folder}/${randomUUID()}.new`;
      try {
        const file = await fs.open(draft, "wx", 0o600);
        try {
          await file.writeFile(`${Buffer.byteLength(next)}\n${next}`);
          await file.sync();
        } finally {
          await file.close();
        }
        await fs.link(draft, `${folder}/${n + 1}`);
      } catch (error) {
        if (error.code === "EEXIST") return false; // another process was quicker
        throw error;
      } finally {
        await fs.rm(draft, { force: true }).catch(() => {});
      }
      // On the disk, name and all, before the payment it records is sent.
      await syncFolder(fs, folder);
      if (!n) for (let at = folder; at !== dirname(at) && at !== dirname(made ?? folder); at = dirname(at)) await syncFolder(fs, dirname(at));
      // What nobody needs any more: the version before, one more in case a process stopped right here, and the drafts of
      // processes that stopped halfway.
      for (const older of [n, n - 1]) if (older > 0) await fs.truncate(`${folder}/${older}`).catch(() => {});
      for (const name of names.filter((other) => other.endsWith(".new"))) {
        const { mtimeMs } = await fs.stat(`${folder}/${name}`).catch(() => ({ mtimeMs: Infinity }));
        if (Date.now() - mtimeMs > 3_600_000) await fs.rm(`${folder}/${name}`, { force: true }).catch(() => {});
      }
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
// How long the answer asks to wait: Retry-After in seconds or as a date; null when it doesn't say.
function retryAfterMs(res) {
  const said = (res.headers.get("retry-after") ?? "").trim();
  const ms = /^\d+$/.test(said) ? Number(said) * 1000 : Date.parse(said) - Date.now();
  return Number.isNaN(ms) ? null : Math.max(1000, ms);
}
// Why a 402 refused the payment that came with it, in its own words, and whether it was refused while settling it: then
// x402 puts the reason in PAYMENT-RESPONSE, and the payment may have reached the chain.
async function reasonOf(res) {
  const header = (name) => { try { return JSON.parse(Buffer.from(res.headers.get(name) ?? "", "base64").toString("utf8")) ?? {}; } catch { return {}; } };
  const settled = [header("payment-response"), header("x-payment-response")];
  const said = [header("payment-required").error, ...settled.flatMap((r) => [r.errorReason, r.errorMessage])];
  try { said.push((await res.clone().json()).error); } catch { /* none */ }
  return { why: said.filter((s) => typeof s === "string" && s).join(" ").slice(0, 300), settling: res.headers.has("payment-response") || res.headers.has("x-payment-response") };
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

  // The job as written down: { v, secret, checksUsd, steps: name -> step }. A step: { request, n, by, usd, lostUsd, checkUsd,
  // paymentId, takesId, payment, status }. `payment`: signed, and maybe sent; `usd` is what it costs. `lostUsd`: earlier
  // payments of this step whose end isn't known. `checkUsd`: kept free for the check of its answer. `by`: the run that may
  // pay it now. `status`: the step is done.
  let seen = null;
  async function read() {
    const text = (await store.get(key)) ?? null;
    if (text === null) return { text, job: { v: 1, secret: null, checksUsd: 0, steps: new Map() } };
    const job = JSON.parse(text);
    if (job?.v !== 1) throw new Error(`the store has something else under job "${id}" than a job of this version`);
    return { text, job: { ...job, steps: new Map(Object.entries(job.steps)) } };
  }
  // Changes the newest version of the job, over again when another run was quicker. When `change` throws, nothing is written.
  // The writes of this process wait for each other.
  let writing = Promise.resolve();
  function update(change) {
    const turn = writing.then(() => write(change));
    writing = turn.then(() => {}, () => {});
    return turn;
  }
  async function write(change) {
    for (let i = 0; i < 200; i += 1) {
      if (i > 5) await sleep(Math.random() * 20);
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

  const spentOf = (job) => round6([...job.steps.values()].reduce((sum, s) => sum + s.usd + s.lostUsd + s.checkUsd, job.checksUsd));
  const overBudget = (job, usd, url, what = "not paid") => {
    const spent = spentOf(job);
    return new SafePayError(`${what}: job "${id}" has $${Math.max(0, round6(budget - spent))} of its $${budget} left${usd === null ? "" : ` and this needs $${round6(usd)}`} (already spent $${spent}, checks included)`, { code: "over_total_budget", url, spent: { totalUsd: spent, checksUsd: job.checksUsd } });
  };
  const paymentIdOf = (job, name, request, n) => `job_${createHmac("sha256", secret ?? (job.secret ??= randomBytes(32).toString("hex"))).update(JSON.stringify([id, name, request, n])).digest("hex")}`;

  // The checks safeFetch buys for itself; it puts its answer check here (check), for the answers a job has bought.
  const checks = {
    async before({ usd }) {
      await update((job) => {
        if (spentOf(job) + usd > budget + 1e-9) throw overBudget(job, usd, null);
        job.checksUsd = round6(job.checksUsd + usd);
      });
    },
  };
  const safeFetch = createSafeFetch({ ...options, [JOB]: checks });

  async function buy(name, url, init, { maxUsd, again = false }) {
    const request = requestHash(url, init);
    const me = randomUUID();
    const href = String(url);
    const method = String(init?.method ?? "GET").toUpperCase();
    const stop = (code, message, more = {}) => Object.assign(new SafePayError(`${message} (job "${id}", step "${name}")`, { code, url: href, response: more.response }), more);
    const otherRequest = () => stop("step_changed", "this step was already started for another request. Give another request a step name of its own");
    const brokeOff = (error, more) => Object.assign(stop("answer_lost", `the answer broke off halfway (${String(error?.message ?? error).slice(0, 160)})${more ? "; the next call asks for it again with the same payment" : ""}`), { cause: error });
    const otherRun = () => stop("step_running", "not paid: another run of this job is buying this step now");
    const fresh = (job) => ({ request, n: 0, by: me, usd: 0, lostUsd: 0, checkUsd: 0, paymentId: paymentIdOf(job, name, request, 0), takesId: false, payment: null });

    let s = await update((job) => {
      let step = job.steps.get(name) ?? fresh(job);
      if (step.request !== request) {
        if (step.payment || step.status !== undefined) throw otherRequest();
        step = fresh(job); // a run that stopped before it paid anything
      }
      // The newest run may pay; one that was about to finds out when it writes its payment down, before sending it.
      if (step.status === undefined) step.by = me;
      job.steps.set(name, step);
      return step;
    });

    // The answer this step ended with, as it is kept: { text, answer }, or null.
    const stored = async () => {
      const text = await store.get(answerKey(name));
      if (!text) return null;
      const answer = JSON.parse(text);
      if (answer.request !== request) throw otherRequest();
      return { text, answer };
    };
    // The step is done: nothing is paid for it any more. Written down before its answer is, so that a run that is about to
    // pay this step finds it done. A store that fails now doesn't cost the caller the answer: a later run asks for it again.
    const finish = async (answer) => {
      const text = JSON.stringify(answer);
      try {
        await update((job) => {
          const step = job.steps.get(name) ?? fresh(job);
          step.status = answer.status;
          if (!answer.unread) step.checkUsd = 0;
          job.steps.set(name, step);
        });
        await store.swap(answerKey(name), null, text);
      } catch { /* not kept */ }
      return { text, answer };
    };
    // What the check of an answer costs: from what was kept free for it when the step was paid, or from what is left.
    const payCheck = (keptFree) => async ({ usd }) => {
      await update((job) => {
        const step = job.steps.get(name);
        const more = usd - (keptFree && step ? step.checkUsd : 0);
        if (spentOf(job) + more > budget + 1e-9) throw overBudget(job, more, href, "paid, but there is no money left to check the answer. Raise maxTotalUsd and call this step again");
        if (keptFree && step) step.checkUsd = 0;
        job.checksUsd = round6(job.checksUsd + usd);
      });
    };
    // Hands over the answer that is kept. One that checkAnswers held back stays held back; one that wasn't read yet is read
    // first, and as long as that can't be done it waits in the store.
    const give = async ({ text, answer }) => {
      if (answer.held) throw stop("answer_injection", answer.held.message, { check: answer.held.check, response: unpack(answer) });
      if (!answer.unread || !options.checkAnswers) return unpack(answer);
      let out;
      let held = null;
      try {
        out = await checks.check(href, method, unpack(answer), payCheck(true));
      } catch (error) {
        if (error?.code !== "answer_injection") throw Object.assign(error, { response: unpack(answer) });
        held = { message: error.message, check: error.check ?? null };
        out = error.response;
      }
      const read = { ...(await pack(out)), url: answer.url, redirected: answer.redirected, request, held };
      const last = { text: JSON.stringify(read), answer: read };
      try {
        await update((job) => { const step = job.steps.get(name); if (step) step.checkUsd = 0; });
        if (!(await store.swap(answerKey(name), text, last.text))) { // another run read it too: held back outweighs the rest
          const theirs = await stored();
          if (theirs && (theirs.answer.held || !held)) return give(theirs);
          await store.swap(answerKey(name), theirs?.text ?? null, last.text);
        }
      } catch (error) {
        if (error?.code === "answer_injection") throw error;
      }
      return give(last);
    };
    // Another run of this job was quicker: its answer, when it is there.
    const orTheirs = async (error) => {
      const theirs = error?.code === "step_running" ? await stored() : null;
      if (theirs) return give(theirs);
      throw error;
    };

    let there = await stored();
    if (!there && s.status !== undefined) { // done, and its answer is being written, or the store lost it
      await sleep(100);
      there = await stored();
    }
    if (there) {
      if (s.status === undefined) await update((job) => { const step = job.steps.get(name); if (step) step.status = there.answer.status; }).catch(() => {});
      return give(there);
    }
    if (s.status !== undefined) {
      s = await update((job) => {
        const step = job.steps.get(name) ?? fresh(job);
        step.by = me;
        delete step.status;
        job.steps.set(name, step);
        return step;
      });
    }

    // Nothing was bought and nothing is open: the step is as before.
    const letGo = () => update((job) => {
      const step = job.steps.get(name);
      if (step?.by !== me || step.payment || step.status !== undefined) return;
      job.steps.delete(name);
    }).catch(() => {});

    let waited = 0;
    let anew = false; // this call pays anew, or has paid: at most one new payment per call
    let turning = false; // it is about to pay anew, and hasn't yet
    let next = { n: s.n, paymentId: s.paymentId }; // what the next payment is made with
    for (;;) {
      let open = s.payment; // the payment whose end isn't known
      let last = null; // the one written down last, and the step before it
      const steer = {
        payment: turning ? null : s.payment,
        paymentId: next.paymentId,
        again: turning, // an earlier payment may have been taken
        delivered: false,
        refused: false,
        offered(takesId) {
          this.takesId = takesId;
          if (turning && !takesId && !again) throw stop("step_unknown", "not paid again: an earlier payment for this step may have been taken, and the seller doesn't take payment ids. Look it up in your wallet; { again: true } pays anew");
        },
        // What this payment may cost at most, when `extra` for the checks is kept free.
        fits(price, extra = 0) {
          const left = round6(budget - spentOf(seen) + (seen.steps.get(name)?.checkUsd ?? 0) - extra);
          if (left <= 0 || (price !== null && price > left + 1e-9)) throw overBudget(seen, price === null ? null : price + extra, href);
          return left;
        },
        // A payment was signed, and is about to be sent. One made before for this step isn't sent any more from here on, and
        // may have been taken: it stays counted. (The register function can add a hook that lets x402 pay twice in one go.)
        async before({ name: header, headers, usd, checkUsd }) {
          last = null;
          const payment = { name: header, value: headers.get(header) };
          let was;
          await update((job) => {
            const step = job.steps.get(name);
            if (step?.by !== me || step.status !== undefined) throw otherRun();
            const more = usd + checkUsd - step.checkUsd;
            if (spentOf(job) + more > budget + 1e-9) throw overBudget(job, more, href);
            was = { payment: step.payment, usd: step.usd, lostUsd: step.lostUsd, checkUsd: step.checkUsd, takesId: step.takesId, n: step.n, paymentId: step.paymentId };
            Object.assign(step, next, { payment, usd, lostUsd: round6(step.lostUsd + step.usd), checkUsd, takesId: Boolean(this.takesId) });
            s = step;
          });
          last = { payment, was };
          open = payment;
          anew = true;
          turning = false;
        },
        // The payment just written down was not sent after all: the step is as it was.
        async unpaid() {
          if (!last) return;
          const { payment, was } = last;
          last = null;
          open = was.payment;
          await update((job) => {
            const step = job.steps.get(name);
            if (step?.payment?.value === payment.value) Object.assign(step, was);
          }).catch(() => {}); // not written: it stays counted
        },
        payCheck: payCheck(true), // for an answer in the clear that should have been sealed
      };

      let res = null;
      let failed = null;
      try {
        res = await safeFetch(url, init, { maxUsd, [JOB]: steer });
      } catch (error) {
        if (error?.code === "answer_injection" && error.response) { // an answer in the clear that should have been sealed
          return give(await finish({ ...(await pack(error.response)), request, held: { message: error.message, check: error.check ?? null } })).catch((held) => { throw Object.assign(held, { cause: error.cause }); });
        }
        if (!open) {
          await letGo();
          return orTheirs(error);
        }
        // Sending the earlier payment again brought no answer, or one that doesn't open (sealed.js), or it is for an address
        // that isn't among the payees any more.
        if (anew || !again || !(["answer_lost", "other_payee"].includes(error?.code) || error?.paid === true)) return orTheirs(error);
        failed = error;
      }
      if (steer.delivered && res) {
        let answer = null;
        try {
          answer = await pack(res);
        } catch (error) {
          failed = brokeOff(error, open);
          res = null;
        }
        if (answer) return give(await finish({ ...answer, request, ...(open && { unread: true }) }));
        if (!open) await letGo();
        if (!open || anew || !again) throw failed;
      }
      if (!open) {
        await letGo();
        return res;
      }

      // A payment is open and there is no answer yet. What the seller says decides; first whether another run has the answer.
      const refusal = res && await refusalOf(res);
      if (!res || refusal || res.status === 402) {
        const theirs = await stored();
        if (theirs) {
          if (res) await drop(res);
          return give(theirs);
        }
      }
      // A 402 to a payment just made goes to the caller: the seller says it didn't take it, but it has it, so it stays
      // counted, and the next call sends it again first.
      if (steer.refused) return res;
      const mayAgain = again && !anew;
      const ms = refusal && refusal.code !== "request_mismatch" ? retryAfterMs(res) : null;
      if (ms !== null && waited + ms <= waitMs) {
        await drop(res);
        await wait(ms);
        waited += ms;
        continue;
      }
      if (ms !== null && !mayAgain) throw stop("step_open", `the seller has no answer yet: ${refusal.says} Call this step again after ${Math.ceil(ms / 1000)} seconds; it asks for the answer with the same payment`, { response: res, retryAfterMs: ms });
      if (res && !refusal && res.status !== 402 && !mayAgain) { // its own error, or a note; the next call asks again with the same payment
        if (!options.checkAnswers) return res;
        const note = await pack(res).catch((error) => { throw brokeOff(error, true); });
        try {
          return await checks.check(href, method, unpack(note), payCheck(false));
        } catch (error) {
          if (error?.code !== "answer_injection") throw error;
          return give(await finish({ ...(await pack(error.response)), request, held: { message: error.message, check: error.check ?? null } }));
        }
      }
      const { why, settling } = refusal ? { why: refusal.says } : res?.status === 402 ? await reasonOf(res) : { why: String(failed?.message ?? `HTTP ${res?.status}`) };
      const taken = refusal ? PAID_WITHOUT_ANSWER.has(refusal.code) : res?.status === 402 && USED.test(why);
      // With the same id at most once per step: a seller that keeps taking payments without an answer gets no third one.
      const byId = !refusal && !taken && s.takesId && s.lostUsd === 0;
      // On its own only when the seller didn't take the payment to the chain: one that failed there may still have landed.
      if (!mayAgain && !(byId && !settling && !anew)) {
        throw taken
          ? stop("step_paid_no_answer", `this step was paid, and the seller doesn't give its answer: ${why} { again: true } pays anew`, { response: res })
          : stop("step_unknown", `not paid again: the seller doesn't take the earlier payment for this step${why ? ` (${why})` : ""}, and it may have been taken before. Look it up in your wallet. The next call sends that payment once more; { again: true } pays anew`, { response: res });
      }
      // Paid anew. The earlier payment stays the step's own until a new one is written down (before): when this call stops
      // sooner, the next one sends it again.
      if (res) await drop(res);
      try {
        await update((job) => {
          const step = job.steps.get(name);
          if (step?.by !== me || step.status !== undefined) throw otherRun();
          const n = byId ? step.n : step.n + 1;
          next = { n, paymentId: paymentIdOf(job, name, request, n) };
        });
      } catch (error) {
        return orTheirs(error);
      }
      anew = true;
      turning = true;
    }
  }

  // The same step twice at the same time in this process: one after the other, so the second gets the first one's answer.
  const running = new Map();
  return {
    id,
    /** Buys this step, or gives the answer it brought before. */
    step(name, url, init = {}, how = {}) {
      if (typeof name !== "string" || !name.trim() || name.length > 200) return Promise.reject(new TypeError("a step needs a name, at most 200 characters"));
      const turn = (running.get(name) ?? Promise.resolve()).then(() => buy(name, url, init, how)).catch((error) => {
        if (error instanceof SafePayError) error.step = name;
        throw error;
      });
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
          state: s.status !== undefined ? "done" : s.payment ? "open" : "started",
          usd: round6(s.usd + s.lostUsd),
          paymentId: s.takesId ? s.paymentId : null,
        }])),
      };
    },
  };
}
