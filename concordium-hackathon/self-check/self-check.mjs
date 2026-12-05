#!/usr/bin/env node
// Check the claims of Fizzl's Concordium submission yourself, against a Concordium node, with nothing from Fizzl.
//
//   npm install && node self-check.mjs                     # Concordium's public gRPC nodes, mainnet and testnet
//   node self-check.mjs --net mainnet                      # one network
//   node self-check.mjs --mainnet-node localhost:20000 --insecure   # your own node (no TLS)
//   node self-check.mjs --only mandate,refund --json       # some claims, machine-readable
//
// For every transaction on fizzl.eu/concordium/proof/ it asks the node (GetBlockItemStatus, GetBlockInfo): finalized
// and succeeded, its type, sender, sponsor, receiver, amount, memo, contract and entrypoint, then checks across each
// claim (order on chain, the agent paying from its own account, amounts within the mandate, a refund matching its
// payment by the memo). The claims are in claims.mjs, copied from the proof page. Exit code 0 when every claim holds.
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { TransactionHash } from '@concordium/web-sdk';
import { flatten, runChecks, report } from './check.mjs';

const NODES = { mainnet: 'grpc.mainnet.concordium.software:20000', testnet: 'grpc.testnet.concordium.com:20000' };

function args(argv) {
  const o = { nets: ['mainnet', 'testnet'], only: null, json: false, insecure: false, nodes: { ...NODES }, timeout: 15000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    if (a === '--net') o.nets = v().split(',');
    else if (a === '--only') o.only = v().split(',');
    else if (a === '--json') o.json = true;
    else if (a === '--insecure') o.insecure = true;
    else if (a === '--mainnet-node') o.nodes.mainnet = v();
    else if (a === '--testnet-node') o.nodes.testnet = v();
    else if (a === '--timeout') o.timeout = Number(v());
    else if (a === '-h' || a === '--help') { o.help = true; }
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

function client(hostPort, insecure, timeout) {
  const [host, port] = hostPort.split(':');
  return new ConcordiumGRPCNodeClient(host, Number(port || 20000), insecure ? credentials.createInsecure() : credentials.createSsl(), { timeout });
}

async function main() {
  const o = args(process.argv.slice(2));
  if (o.help) {
    console.log('node self-check.mjs [--net mainnet,testnet] [--only id,id] [--json] [--mainnet-node host:port] [--testnet-node host:port] [--insecure]');
    return 0;
  }
  const clients = Object.fromEntries(o.nets.map((n) => [n, client(o.nodes[n], o.insecure, o.timeout)]));
  const blocks = new Map();
  const readTx = async (net, h) => {
    const c = clients[net];
    const status = await c.getBlockItemStatus(TransactionHash.fromHexString(h));
    if (!status?.outcome) return null;
    const bh = status.outcome.blockHash;
    const key = `${net}:${bh}`;
    if (!blocks.has(key)) blocks.set(key, c.getBlockInfo(bh));
    return flatten(status, await blocks.get(key));
  };
  const results = await runChecks({ readTx, nets: o.nets, only: o.only });
  const read = results.flatMap((c) => c.rows).filter((x) => x.t).length;
  if (!read) {
    const why = results.flatMap((c) => c.rows).map((x) => x.error).find(Boolean) || 'no answer';
    throw new Error(`no transaction could be read; is the node reachable? (${why.split('\n')[0]})`);
  }
  const r = report(results, { color: !o.json && process.stdout.isTTY });
  if (o.json) {
    console.log(JSON.stringify({ nodes: Object.fromEntries(o.nets.map((n) => [n, o.nodes[n]])), claims: results.map((c) => ({ id: c.id, net: c.net, title: c.title, pass: c.pass, failed: [...c.rows.flatMap((x) => [...(x.error ? [`${x.h}: ${x.error}`] : []), ...x.checks.filter(([, ok]) => !ok).map(([, , t]) => `${x.h}: ${t}`)]), ...c.cross.filter(([ok]) => !ok).map(([, t]) => t)] })), ok: r.ok, of: r.claims, checks: r.checks, failedChecks: r.failed, transactions: r.txs }, null, 2));
  } else {
    console.log(`Concordium nodes: ${o.nets.map((n) => `${n} ${o.nodes[n]}`).join(', ')}`);
    console.log(r.text);
  }
  return r.failed === 0 && r.ok === r.claims ? 0 : 1;
}

main().then((code) => process.exit(code), (err) => { console.error(`self-check: ${err.message}`); process.exit(2); });
