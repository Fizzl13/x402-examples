// The chain reads and writes the facilitator needs (src/scheme.js), over a Concordium node's gRPC API.
import { AccountAddress, CredentialRegistrationId, TransactionHash, TransactionKindString } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { Cbor, CborAccountAddress, Token, TokenAmount, TokenId } from '@concordium/web-sdk/plt';
import { memoText } from './sponsor-first.js';

// A node (or the proxy in front of it) that is briefly unavailable answers gRPC UNAVAILABLE, e.g. "Received HTTP
// status code 502" (the daily testnet check failed that way on 9 Nov 2026). Reads and the wait for finalization are
// asked once more after a short pause; sending a transaction never is, so nothing is submitted twice.
// The SDK's errors carry the gRPC status by name ('UNAVAILABLE'), older ones by number (14).
export function isTransient(err) {
  const text = String(err?.message ?? err ?? '');
  return err?.code === 14 || err?.code === 'UNAVAILABLE' || /UNAVAILABLE|No connection established|Received HTTP status code 50[234]|ECONNRESET|socket hang up/i.test(text);
}
// The node's answer for an account (or block) it doesn't know.
export function isNotFound(err) { return err?.code === 'NOT_FOUND' || err?.code === 5; }
// The node gave no answer: briefly unavailable, or not in time. That says nothing about what was asked.
export function notAnswered(err) {
  return err?.unavailable === true || isTransient(err) || err?.code === 4 || err?.code === 'DEADLINE_EXCEEDED' || /deadline exceeded|timed? ?out|ETIMEDOUT/i.test(String(err?.message ?? err ?? ''));
}
export async function retryTransient(fn, { pauseMs = 1500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  try {
    return await fn();
  } catch (err) {
    if (!isTransient(err)) throw err;
    await sleep(pauseMs);
    return fn();
  }
}

// A channel that keeps failing after the retry (it stays broken until the process restarts, as mainnet's did on
// 29 Nov 2026) is replaced by a new one, at most once a minute: the next call connects afresh.
export function createNode({ host = 'grpc.testnet.concordium.com', port = 20000, timeoutMs = 15_000, finalizeMs = 60_000, connect = null, now = () => Date.now() } = {}) {
  const open = connect ?? (() => new ConcordiumGRPCNodeClient(host, Number(port), credentials.createSsl(), { timeout: timeoutMs }));
  let grpc = open();
  let renewedAt = 0;
  function renew() {
    if (now() - renewedAt < 60_000) return;
    renewedAt = now();
    const old = grpc;
    grpc = open();
    tokens.clear(); // a Token keeps the client it was read with
    // Closed later, not now: a payment still waiting for finalization on the old channel finishes first.
    setTimeout(() => { try { old?.client?._transport?.close?.(); } catch { /* dropped either way */ } }, 120_000).unref?.();
    console.warn('[node] the gRPC channel kept failing; opened a new one');
  }
  const again = async (fn) => {
    try { return await retryTransient(fn); } catch (err) { if (isTransient(err)) renew(); throw err; }
  };
  // A read whose caller must know "the node could not be asked" from a real answer: it throws with err.unavailable.
  const asked = async (fn) => {
    try { return await again(fn); } catch (err) {
      if (!notAnswered(err)) throw err;
      throw Object.assign(new Error(`the Concordium node could not be asked: ${err?.message ?? err}`), { unavailable: true });
    }
  };
  const addr = (a) => AccountAddress.fromBase58(a);
  const tokens = new Map(); // id -> Token (its module state is refreshed by validateTransfer)
  async function tokenOf(id) {
    if (!tokens.has(id)) tokens.set(id, await asked(() => Token.fromId(grpc, TokenId.fromString(id))));
    return tokens.get(id);
  }
  return {
    get grpc() { return grpc; },
    identityProviders() { return grpc.getIdentityProviders(); },
    // The account's info, null (the node doesn't know the account, or it is no address), or a throw: the node could not
    // be asked (err.unavailable).
    async accountInfo(a) {
      let account;
      try { account = addr(a); } catch { return null; }
      try { return await again(() => grpc.getAccountInfo(account)); } catch (err) {
        if (isNotFound(err)) return null;
        throw Object.assign(new Error(`the Concordium node could not be asked: ${err?.message ?? err}`), { unavailable: true });
      }
    },
    // The same question as true or false.
    async accountExists(a) { return Boolean(await this.accountInfo(a)); },
    // The account a credential belongs to (its base58 address), or null: a credential registration id is also an
    // account identifier on the node.
    async accountOfCredential(credId) {
      try { return AccountAddress.toBase58((await again(() => grpc.getAccountInfo(CredentialRegistrationId.fromHexString(String(credId))))).accountAddress); } catch { return null; }
    },
    async nextNonce(a) { return (await asked(() => grpc.getNextAccountNonce(addr(a)))).nonce.value; },
    async balance(a, asset) {
      const info = await asked(() => grpc.getAccountInfo(addr(a)));
      if (asset === 'CCD') return BigInt(info.accountAvailableBalance.microCcdAmount);
      const t = info.accountTokens.find((x) => x.id.value === asset);
      return t ? BigInt(t.state.balance.value) : 0n;
    },
    // A token's decimals and whether it is paused, null (no such token), or a throw (err.unavailable).
    async token(id) {
      try {
        const t = await tokenOf(id);
        return { decimals: t.info.state.decimals, paused: Boolean(t.moduleState?.paused) };
      } catch (err) { if (notAnswered(err)) throw err; return null; }
    },
    async checkTransfer(id, from, to, amount, decimals) {
      try {
        const t = await tokenOf(id);
        await Token.validateTransfer(t, addr(from), [{ amount: TokenAmount.create(BigInt(amount), decimals), recipient: CborAccountAddress.fromAccountAddress(addr(to)) }]);
        return null;
      } catch (err) {
        if (notAnswered(err)) throw Object.assign(new Error(`the Concordium node could not be asked: ${err?.message ?? err}`), { unavailable: true });
        return err?.message || 'refused';
      }
    },
    // For GET /payto (src/payto.js): the tokens on this network, each one's list settings, and an account's place on them.
    async tokenList() {
      const ids = [];
      for await (const id of grpc.getTokenList()) ids.push(id.value ?? String(id));
      return ids;
    },
    async tokenRules(id) {
      const t = await Token.fromId(grpc, TokenId.fromString(id)); // fresh: the settings can change
      return { allowList: Boolean(t.moduleState?.allowList), denyList: Boolean(t.moduleState?.denyList), paused: Boolean(t.moduleState?.paused) };
    },
    async listMembership(a) {
      let info;
      try { info = await grpc.getAccountInfo(addr(a)); } catch { return null; }
      const out = {};
      for (const t of info.accountTokens ?? []) {
        let m = {};
        try { m = t.state?.moduleState === undefined ? {} : Cbor.decode(t.state.moduleState, 'TokenModuleAccountState'); } catch { m = {}; }
        out[t.id.value ?? String(t.id)] = { allowList: Boolean(m.allowList), denyList: Boolean(m.denyList) };
      }
      return out;
    },
    // A transaction by hash as src/sponsor-first.js reads it (outcomeOf), waiting up to waitMs for finalization.
    async outcome(hash, { waitMs = 30_000 } = {}) {
      const h = TransactionHash.fromHexString(hash);
      let status;
      try { status = await grpc.getBlockItemStatus(h); } catch (err) { if (/not ?found/i.test(String(err?.message ?? err))) return null; throw err; }
      if (status.status !== 'finalized') {
        try { await grpc.waitForTransactionFinalization(h, waitMs); } catch { return { finalized: false }; }
        status = await grpc.getBlockItemStatus(h);
        if (status.status !== 'finalized') return { finalized: false };
      }
      const info = await grpc.getBlockInfo(status.outcome.blockHash);
      return outcomeOf(status.outcome.summary, info.blockSlotTime);
    },
    async send(finalized) { return TransactionHash.toHexString(await grpc.sendTransaction(finalized)); },
    async waitFinal(hash) {
      const r = await again(() => grpc.waitForTransactionFinalization(TransactionHash.fromHexString(hash), finalizeMs));
      const s = r.summary;
      if (s?.type !== 'accountTransaction') return { success: false, reason: 'not an account transaction' };
      if (s.transactionType === TransactionKindString.Failed) return { success: false, reason: s.rejectReason?.tag ?? 'rejected' };
      return { success: true, block: r.blockHash ? String(r.blockHash) : null };
    },
  };
}

// A finalized transaction's summary, as src/sponsor-first.js checks it: who sent it, who sponsored it, when, and its
// transfers (CCD or PLT) with their memo text.
export function outcomeOf(summary, blockTime) {
  const b58 = (a) => { try { return AccountAddress.toBase58(a); } catch { return null; } };
  if (!summary || summary.type !== 'accountTransaction') return { finalized: true, success: false };
  const base = { finalized: true, sender: b58(summary.sender), sponsor: summary.sponsor ? b58(summary.sponsor.sponsor) : null, time: blockTime instanceof Date ? blockTime.getTime() : Number(blockTime) };
  if (summary.transactionType === TransactionKindString.Failed) return { ...base, success: false };
  let transfers = null;
  if (summary.transactionType === TransactionKindString.Transfer || summary.transactionType === TransactionKindString.TransferWithMemo) {
    transfers = [{ asset: 'CCD', to: b58(summary.transfer.to), amount: BigInt(summary.transfer.amount.microCcdAmount), decimals: 6, memo: summary.memo ? memoText(summary.memo.memo) : null }];
  } else if (summary.transactionType === TransactionKindString.TokenUpdate) {
    transfers = (summary.events ?? []).filter((e) => e?.tag === 'TokenTransfer').map((e) => ({
      asset: e.tokenId?.value ?? String(e.tokenId), to: e.to ? b58(e.to.address) : null, amount: BigInt(e.amount.value), decimals: Number(e.amount.decimals), memo: e.memo ? memoText(e.memo) : null,
    }));
    if (transfers.length !== (summary.events ?? []).length) transfers = null; // anything besides transfers: not a plain payment
  }
  return { ...base, success: true, transfers: transfers ?? [] };
}
