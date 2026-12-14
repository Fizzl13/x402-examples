// A fake Solana RPC and a fake x402 seller, so the whole payment runs offline.
import { generateKeyPairSigner, getBase64Encoder, getTransactionDecoder, getBase58Encoder } from '@solana/kit';
import * as pay from '../index.js';

export const FEE_PAYER = 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9';
export const USDC = pay.USDC[pay.SOLANA_MAINNET];
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

export function mintData(decimals = 6) { const d = new Uint8Array(82); d[44] = decimals; d[45] = 1; return d; }
export function tokenData(amount) { const d = new Uint8Array(165); new DataView(d.buffer).setBigUint64(64, BigInt(amount), true); return d; }

export async function setup({ balance = 1_000_000n, mintProgram = pay.TOKEN, decimals = 6, sellerAccount = true, price = '10000', feePayer = FEE_PAYER, x402Version = 2 } = {}) {
  const signer = await generateKeyPairSigner();
  const asset = (await generateKeyPairSigner()).address;
  const payTo = (await generateKeyPairSigner()).address;
  const wallet = await pay.agentWallet(asset);
  const option = x402Version === 1
    ? { scheme: 'exact', network: 'solana', asset: USDC, maxAmountRequired: price, payTo, resource: 'https://seller.example/data', extra: { feePayer } }
    : { scheme: 'exact', network: pay.SOLANA_MAINNET, asset: USDC, amount: price, payTo, maxTimeoutSeconds: 60, extra: { feePayer } };
  const required = { x402Version, error: 'payment required', resource: { url: 'https://seller.example/data' }, accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: '0xusdc', amount: '1', payTo: '0xabc' }, option] };
  const calls = { rpc: [], seller: [], paid: [] };
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    if (url.startsWith('https://api.')) {
      const body = JSON.parse(init.body); calls.rpc.push(body.method);
      if (body.method === 'getLatestBlockhash') return Response.json({ result: { value: { blockhash: 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N', lastValidBlockHeight: 1000 } } });
      if (body.method === 'getMultipleAccounts') {
        const [m, s, d] = body.params[0];
        const acc = (data, owner) => (data ? { data: [b64(data), 'base64'], owner, lamports: 1, executable: false } : null);
        const map = { [USDC]: acc(mintData(decimals), mintProgram), [await pay.tokenAccount(wallet, USDC)]: balance == null ? null : acc(tokenData(balance), pay.TOKEN), [await pay.tokenAccount(payTo, USDC)]: sellerAccount ? acc(tokenData(0), pay.TOKEN) : null, [wallet]: null };
        return Response.json({ result: { value: [map[m] ?? null, map[s] ?? null, map[d] ?? null] } });
      }
      return Response.json({ error: { message: 'unknown method' } });
    }
    calls.seller.push(url);
    const headers = new Headers(init.headers);
    const sent = headers.get('payment-signature') ?? headers.get('x-payment');
    if (!sent) return x402Version === 1 ? Response.json(required, { status: 402 }) : new Response('{}', { status: 402, headers: { 'payment-required': pay.encodeHeader(required) } });
    const payload = pay.decodeHeader(sent);
    calls.paid.push(payload);
    return new Response(JSON.stringify({ data: 'the answer' }), { status: 200, headers: { 'content-type': 'application/json', 'payment-response': pay.encodeHeader({ success: true, transaction: '5sig', network: option.network, payer: wallet }) } });
  };
  return { signer, asset, payTo, wallet, option, required, calls, fetchImpl };
}

export async function verifyPayment(payload, signer, feePayer = FEE_PAYER) {
  const tx = getTransactionDecoder().decode(new Uint8Array(getBase64Encoder().encode(payload.payload.transaction)));
  const sig = tx.signatures[signer.address];
  const ok = sig && await crypto.subtle.verify('Ed25519', signer.keyPair.publicKey, sig, tx.messageBytes);
  return { tx, ok: Boolean(ok), feePayerFirst: Object.keys(tx.signatures)[0] === feePayer, feePayerEmpty: tx.signatures[feePayer] == null, signers: Object.keys(tx.signatures) };
}
export { getBase58Encoder };
