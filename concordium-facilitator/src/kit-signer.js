// The procurement agent's wallet as Concordium's own ccd-agent-kit (3 Dec 2026, Frits: "Dagelijkse inkoper via kit"):
// instead of holding its key in this process, the agent hands each transaction to the kit's MCP servers
// (@ccd-agent-kit/ccd-signer signs, @ccd-agent-kit/ccd-chain-client submits), with Fizzl's pay guard
// (concordium-pay-guard/concordium_pay_guard.py) asked first, exactly as a Claude Code PreToolUse hook would be.
//
//   kitHexOf(transactionJson)  -> { transactionHex, sponsorSignatures, requirements }
//     The facilitator's /prepare answer (Transaction.toJSON of a version-1 transaction the sponsor already signed) as
//     the kit takes it: the unsigned block item (both signature maps empty) and the sponsor's signatures beside it.
//   createKitSender({ network, sender, signer, chain, guard, waitFinal }) -> { send(transactionJson) -> hash }
//     signer, chain  MCP clients ({ call(name, args) }) of ccd-signer-mcp and ccd-chain-client-mcp
//     waitFinal      (hash) -> { success }: the kit's complete_transaction only broadcasts, so the agent waits for
//                    finalization itself (the facilitator reads the payment from the chain)
//     guard          (hookInput) -> { decision, reason } | null: the pay guard as a hook (createGuard below)
//   createKitSender(...).signOnly(transactionJson) -> transactionJson with the sender's signature
//     The x402 exact scheme on Concordium (@x402/concordium): the buyer signs first, the seller's facilitator adds its
//     sponsor signature and submits. The guard is asked the same way; nothing is submitted here.
// A guard decision other than allow ("deny" or "ask": there is no person in a scheduled run) refuses the payment:
// send throws a GuardRefusal and nothing is signed.
import { spawn } from 'node:child_process';
import { Transaction } from '@concordium/web-sdk';

export class GuardRefusal extends Error {
  constructor(decision, reason) { super(reason); this.name = 'GuardRefusal'; this.decision = decision; }
}

// Walk past one account-transaction signature map (credentials -> keys -> length-prefixed signatures).
function skipSignatureMap(buf, at) {
  const creds = buf[at++];
  for (let i = 0; i < creds; i++) {
    at++;
    const keys = buf[at++];
    for (let j = 0; j < keys; j++) { at++; at += 2 + buf.readUInt16BE(at); }
  }
  return at;
}

export function kitHexOf(json) {
  const signable = Transaction.signableFromJSON(json);
  if (signable.version !== 1 || !signable.header.sponsor) throw new Error('not a sponsored (version 1) transaction');
  const sponsorSignatures = signable.signatures?.sponsor ?? {};
  // The SDK serializes only finalized block items: finalize with a placeholder sender signature, then empty both
  // signature maps. The header (energy for the declared signature counts) and the payload stay byte for byte.
  // (Not yet sponsor-signed, as in the x402 exact scheme where the seller's facilitator co-signs last: a placeholder
  // sponsor signature too, stripped the same way.)
  const fill = { 0: { 0: '00'.repeat(64) } };
  const placeholder = { ...signable, signatures: { sender: fill, sponsor: Object.keys(sponsorSignatures).length ? sponsorSignatures : fill } };
  const full = Buffer.from(Transaction.serializeBlockItem(Transaction.finalize(placeholder)));
  if (full[0] !== 3) throw new Error('not a version 1 block item');
  const rest = skipSignatureMap(full, skipSignatureMap(full, 1));
  const transactionHex = Buffer.concat([Buffer.from([3, 0, 0]), full.subarray(rest)]).toString('hex');
  const requirements = {
    senderNumSignatures: String(Number(signable.header.numSignatures ?? 1)),
    sponsorNumSignatures: String(Number(signable.header.sponsor.numSignatures ?? 1)),
  };
  const asStrings = Object.fromEntries(Object.entries(sponsorSignatures).map(([c, ks]) => [String(c), Object.fromEntries(Object.entries(ks).map(([k, s]) => [String(k), String(s)]))]));
  return { transactionHex, sponsorSignatures: asStrings, requirements };
}

// A minimal MCP stdio client (newline-delimited JSON-RPC): initialize, then tools/call.
export function startMcp(command, args = [], { env = process.env, timeoutMs = 120_000 } = {}) {
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  let id = 0;
  const waiting = new Map();
  child.stdout.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && waiting.has(msg.id)) {
        const { resolve, reject } = waiting.get(msg.id);
        waiting.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`)); else resolve(msg.result);
      }
    }
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const n = ++id;
    waiting.set(n, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
    setTimeout(() => { if (waiting.has(n)) { waiting.delete(n); reject(new Error(`${method} timed out`)); } }, timeoutMs);
  });
  let ready;
  const init = () => (ready ??= request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fizzl-procure-kit', version: '1' } })
    .then((r) => { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n'); return r; }));
  return {
    async call(name, args) {
      await init();
      const r = await request('tools/call', { name, arguments: args });
      const text = (r.content || []).map((c) => c.text || '').join('\n');
      if (r.isError) throw new Error(`${name}: ${text.slice(0, 500)}`);
      return r.structuredContent ?? (() => { try { return JSON.parse(text); } catch { return { text }; } })();
    },
    close: () => child.kill(),
  };
}

// The pay guard, run as Claude Code runs a hook: the hook's JSON on stdin, its decision (if any) on stdout.
export function createGuard({ command = 'python3', script, env = process.env, cwd = process.cwd() }) {
  const run = (input) => new Promise((resolve, reject) => {
    const child = spawn(command, ['-I', script], { env, cwd, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => {
      const line = out.trim().split('\n').filter(Boolean).pop();
      if (!line) return resolve(null);
      try { const h = JSON.parse(line).hookSpecificOutput; resolve(h?.permissionDecision ? { decision: h.permissionDecision, reason: h.permissionDecisionReason || '' } : null); } catch { resolve({ decision: 'ask', reason: `the guard answered something unreadable: ${line.slice(0, 200)}` }); }
    });
    child.stdin.end(JSON.stringify(input));
  });
  return run;
}

const SIGN_TOOL = 'mcp__ccd-signer__sign_transaction';
const SUBMIT_TOOL = 'mcp__ccd-chain-client__complete_transaction';

// The kit's signer starts locked; whoever runs it unlocks it (a person, or the workflow's unlock loop) shortly after.
// Signing waits for that: ENCRYPTED_STORAGE_LOCKED is retried, nothing else is.
const LOCKED = /ENCRYPTED_STORAGE_LOCKED/;

export function createKitSender({ network, sender, signer, chain, guard, waitFinal, unlockWaitMs = 90_000, pauseMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  let synced = false;
  async function ask(tool, input) {
    const v = await guard({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
    if (v && v.decision !== 'allow') throw new GuardRefusal(v.decision, v.reason);
  }
  const after = (tool, input, response) => guard({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input, tool_response: { structuredContent: response } }).catch(() => null);
  // The guard, then the kit's signature as the sender (waiting while the signer is still locked).
  async function signAsSender(json) {
    if (!synced) { await chain.call('sync_account_credentials', { address: sender, network }); synced = true; }
    const { transactionHex, sponsorSignatures, requirements } = kitHexOf(json);
    const signIn = { transactionHex, role: 'sender', network, ...(Object.keys(sponsorSignatures).length ? { signatures: { sponsor: sponsorSignatures } } : {}), signatureRequirements: requirements };
    await ask(SIGN_TOOL, signIn);
    let signed;
    for (const started = Date.now(); ;) {
      try { signed = await signer.call('sign_transaction', signIn); break; } catch (err) {
        if (!LOCKED.test(String(err?.message)) || Date.now() - started > unlockWaitMs) throw err;
        await sleep(pauseMs);
      }
    }
    await after(SIGN_TOOL, signIn, signed);
    return signed;
  }
  return {
    async signOnly(json) {
      const signed = await signAsSender(json);
      const sig = signed.newSignature ?? signed.signatures?.sender;
      if (!sig || !Object.keys(sig).length) throw new Error(`the kit returned no sender signature: ${JSON.stringify(signed).slice(0, 300)}`);
      return { ...json, signatures: { ...(json.signatures || {}), sender: sig } };
    },
    async send(json) {
      const signed = await signAsSender(json);
      if (!signed.blockItemHex) throw new Error(`the kit did not finalize the transaction: ${JSON.stringify(signed).slice(0, 300)}`);
      const submitIn = { transactionHex: signed.blockItemHex, submit: true, finalize: true, network };
      await ask(SUBMIT_TOOL, submitIn);
      const done = await chain.call('complete_transaction', submitIn);
      await after(SUBMIT_TOOL, submitIn, done);
      const hash = done.transactionHash;
      if (done.submitted !== true || !hash) throw new Error(`the kit did not submit the transaction: ${JSON.stringify(done).slice(0, 300)}`);
      const fin = await waitFinal(hash);
      if (!fin?.success) throw new Error(`the transaction ${hash} failed on chain: ${JSON.stringify(fin).slice(0, 200)}`);
      return hash;
    },
  };
}
