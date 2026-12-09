# Per registry owner account: what it did on chain in the last 30 days (wallet proxy, read-only).
import json, time, urllib.request, collections, sys
A = json.load(open('agents.json'))
owners = collections.Counter(a['owner_account'] for a in A)
WP = "https://wallet-proxy.mainnet.concordium.software/v0/accTransactions/"
since = time.time() - 30 * 86400
res = {}
for o in owners:
    seen = collections.Counter(); frm = None
    for page in range(5):
        q = f"?limit=100&order=descending" + (f"&from={frm}" if frm else "")
        try: d = json.load(urllib.request.urlopen(WP + o + q, timeout=30))
        except Exception as e: seen['error'] += 1; break
        L = d.get('transactions', [])
        for t in L:
            if t['blockTime'] < since: break
            ty = (t.get('details') or {}).get('type', '?'); desc = (t.get('details') or {}).get('description', '')
            ev = " ".join((t.get('details') or {}).get('events', []))
            out = (t.get('origin') or {}).get('type') == 'self'
            if ty in ('transfer', 'transferWithMemo', 'encryptedAmountTransfer') or 'Transferred' in desc:
                seen['transfer_out' if out else 'transfer_in'] += 1
            elif ty == 'tokenUpdate' or 'token' in desc.lower():
                seen['plt'] += 1
            elif 'CIS-8004' in ev or 'CIS-8' in ev: seen['registry'] += 1
            elif ty == 'update': seen['contract'] += 1
            else: seen[ty] += 1
            if t.get('sponsor'): seen['sponsored'] += 1
        if not L or L[-1]['blockTime'] < since or len(L) < 100: break
        frm = L[-1]['id']; time.sleep(0.15)
    res[o] = {'agents': owners[o], **seen}
json.dump(res, open('activity.json', 'w'), indent=1)
act = {o: r for o, r in res.items() if r.get('transfer_out', 0) + r.get('transfer_in', 0) + r.get('plt', 0) > 0}
print('owners', len(res), 'with a transfer or PLT tx in 30 d', len(act), 'agents behind them', sum(r['agents'] for r in act.values()))
print('errors', sum(1 for r in res.values() if r.get('error')))
for o, r in sorted(act.items(), key=lambda kv: -kv[1]['agents'])[:15]: print(o[:8], r)
