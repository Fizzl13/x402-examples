// An agent's side of a Fizzl exam credential (src/exam-credential.js), from the command line. Nothing here needs a
// key with funds: the agent's Web3 ID key is an ed25519 key it keeps itself, and the exam's operator signs the request
// with the wallet it sat the exam with.
//
//   node scripts/exam-credential.mjs key > agent-key.json            a new Web3 ID key for the agent (keep it secret)
//   node scripts/exam-credential.mjs message --exam <id> --key agent-key.json
//        the text the exam's operator signs (personal_sign with the EVM wallet, or signMessage in a Concordium wallet)
//   node scripts/exam-credential.mjs request --exam <id> --key agent-key.json --signature <0x… or JSON>
//        asks Fizzl for the credential: prints { request, pickup } (keep the pickup token)
//   node scripts/exam-credential.mjs pickup --request <id> --token <pickup> > credential.json   once Fizzl issued it
//   node scripts/exam-credential.mjs present --credential credential.json --key agent-key.json --ref <seller's ref> [--min 90]
//        a presentation for one seller: proves the exam id and a score of at least --min, nothing else
//
// --net testnet (default) or mainnet; --url the facilitator (default https://ccd-facilitator.fizzl.eu).
import { readFileSync } from 'node:fs';
import { initSync, newKey } from '../mandate/mandate_issuer.js';
import { presentExamCredential } from '../src/exam-credential.js';

const [cmd, ...rest] = process.argv.slice(2);
const opt = {};
for (let i = 0; i < rest.length; i += 2) opt[String(rest[i]).replace(/^--/, '')] = rest[i + 1];
const base = String(opt.url || process.env.FACILITATOR_URL || 'https://ccd-facilitator.fizzl.eu').replace(/\/+$/, '');
const net = opt.net === 'mainnet' ? 'mainnet' : 'testnet';
const need = (k) => { if (!opt[k]) { console.error(`--${k} is needed`); process.exit(2); } return opt[k]; };
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const api = async (path, body) => {
  const r = await fetch(`${base}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error(`${r.status}: ${j.message ?? JSON.stringify(j)}`); process.exit(1); }
  return j;
};
const out = (v) => process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}\n`);

if (cmd === 'key') {
  initSync({ module: readFileSync(new URL('../mandate/mandate_issuer_bg.wasm', import.meta.url)) });
  out(JSON.parse(newKey()));
} else if (cmd === 'message') {
  const key = json(need('key'));
  out((await api(`/exam-credential/message?net=${net}&exam=${need('exam')}&holderId=${key.public}`)).message);
} else if (cmd === 'request') {
  const key = json(need('key'));
  const sig = need('signature');
  out(await api('/exam-credential/request', { net, exam: need('exam'), holderId: key.public, signature: sig.trim().startsWith('{') ? JSON.parse(sig) : sig }));
} else if (cmd === 'pickup') {
  const r = await api(`/exam-credential/pickup/${need('request')}?token=${encodeURIComponent(need('token'))}`);
  if (r.status !== 'issued') { console.error(`not issued yet: ${r.status}`); process.exit(3); }
  out(r.credential);
} else if (cmd === 'present') {
  const credential = json(need('credential'));
  const key = json(need('key'));
  if (key.public !== credential.holderId) { console.error('this key is not the one the credential is for'); process.exit(2); }
  const n = credential.network.endsWith('0c0b3fd0f27') ? 'testnet' : 'mainnet';
  const { global } = await api(`/mandate/info?net=${n}`);
  out(await presentExamCredential({ credential, holderSecret: key.secret, ref: need('ref'), minScore: Number(opt.min ?? 0), global }));
} else {
  console.error('commands: key, message, request, pickup, present (see the top of this file)');
  process.exit(2);
}
