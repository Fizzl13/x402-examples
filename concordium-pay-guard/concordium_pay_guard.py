#!/usr/bin/env python3
"""Concordium pay guard: a Claude Code hook that enforces the owner's spending rules, as pinned on Concordium, in the
agent's tool path. The rules are not in the prompt, where the model has to remember them, and not in a local file,
where anyone can change them: they are read from the agent's own Agent Card, and only when that card is the one whose
SHA-256 the owner's account pinned in Concordium's Agent Registry (CIS-8004).

Before a paying tool runs (PreToolUse, default: any MCP tool named pay_x402):
  1. it reads the agent's entry in Concordium's own Agent Registry service (status, card URL, the card hash on chain)
     and the card itself, and takes the extension https://fizzl.eu/a2a/spending-rules/v1 from it;
  2. it runs Concordium's five checks on the card: the badge is a token of the official registry, the agent is
     Active, the card is the one at the URL on chain, it hashes to the value on chain (rules changed but not pinned,
     or a card swapped, stop the payment), and the owner it names is the owner on chain;
  3. it asks the seller what the call costs (its 402, nothing is paid), checks a Concordium payee against the seller's
     own badge with x402 Doctor, and holds each amount against the pinned limits (per payment, per window, other
     tokens, the mandate). A seller whose badge doesn't hold is refused; above a limit the owner is asked, as the
     pinned rules say ("the owner approves or denies; no answer means not paid");
After the payment (PostToolUse on payment_status):
  4. it reads the Concordium transaction from the chain (Concordium's wallet proxy) and holds it against what it let
     through: paid to a payee it checked, no more than it checked, with a provable receipt in the memo (x402r:). The
     payment then counts toward the day limit.
With Concordium's own ccd-agent-kit (an agent that builds, signs and submits its own transactions):
  5. before ccd-signer's sign_transaction (role sender), and before ccd-chain-client's complete_transaction with
     submit, it decodes the transaction itself (CCD transfers, transfers with memo, protocol-level token transfers such
     as USDR, lock fund and lock send) and holds every amount and payee to the same pinned rules. An unlocked signer
     then still can't sign a payment above the owner's limits: the owner is asked for that one payment. A transaction
     it can't read, or one that moves value in a way it doesn't know (a contract call with CCD, a mint), asks too.

Settings (environment, or a JSON file at $CONCORDIUM_PAY_GUARD_CONFIG, default .claude/concordium-pay-guard.json):
  badge     (required) the agent's own Verified by Concordium badge: its CIS-2 token address
  network   mainnet (default) or testnet
  doctor    x402 Doctor's origin (default https://x402-doctor.fizzl.eu)
  ledger    where the payments it let through are kept (default ~/.concordium-pay-guard/ledger.json)
  pay_tools / status_tools   regular expressions for the tool names (default: MCP pay_x402 / payment_status)
  sign_tools / submit_tools  the same for ccd-agent-kit (default: sign_transaction / complete_transaction of an MCP
                             server whose name contains "ccd")
Nothing here signs, pays or holds a key. Python 3.9+, standard library only.
"""
import base64
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from decimal import Decimal, InvalidOperation

RULES_EXT = "https://fizzl.eu/a2a/spending-rules/v1"
BADGE_EXT = "/a2a-extensions/concordium-badge/v1"
# Concordium's official Agent Registry (CIS-8004) contracts: <index,0> per network.
REGISTRIES = {"mainnet": 10082, "testnet": 12802}
DEFAULTS = {
    "network": "mainnet",
    "doctor": "https://x402-doctor.fizzl.eu",
    "registry": "https://agent-registry-mcp.concordium.com/mcp",
    "wallet_proxy_mainnet": "https://wallet-proxy.mainnet.concordium.software",
    "wallet_proxy_testnet": "https://wallet-proxy.testnet.concordium.com",
    "ledger": os.path.join(os.path.expanduser("~"), ".concordium-pay-guard", "ledger.json"),
    "pay_tools": r"^mcp__.+__pay_x402$",
    "status_tools": r"^mcp__.+__payment_status$",
    "sign_tools": r"^mcp__.*ccd.*__sign_transaction$",
    "submit_tools": r"^mcp__.*ccd.*__complete_transaction$",
}
TIMEOUT = 8
MAX_BODY = 256 * 1024
UA = "concordium-pay-guard/1 (Fizzl13/x402-examples)"
# USDC as the Agent Wallet's limits name it, by network and contract/mint.
USDC = {
    ("eip155:8453", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"),
    ("eip155:84532", "0x036cbd53842c5426634e7929541ec2318f3dcf7e"),
    ("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v"),
}
PAID = {"paid", "settled_no_answer"}
GONE = {"failed", "denied", "expired"}


def config():
    path = os.environ.get("CONCORDIUM_PAY_GUARD_CONFIG") or os.path.join(os.environ.get("CLAUDE_PROJECT_DIR", "."), ".claude", "concordium-pay-guard.json")
    cfg = dict(DEFAULTS)
    try:
        with open(path, encoding="utf-8") as f:
            cfg.update({k: v for k, v in json.load(f).items() if isinstance(v, str)})
    except (OSError, ValueError):
        pass
    for key in list(DEFAULTS) + ["badge"]:
        env = os.environ.get(f"CONCORDIUM_PAY_GUARD_{key.upper()}")
        if env:
            cfg[key] = env
    return cfg


# ---------------------------------------------------------------- HTTP

def http(url, method="GET", body=None, headers=None):
    """(status, headers, text); raises OSError when the host can't be reached."""
    data = body.encode("utf-8") if isinstance(body, str) else body
    req = urllib.request.Request(url, data=data, method=method, headers={"user-agent": UA, **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as res:
            return res.status, {k.lower(): v for k, v in res.headers.items()}, res.read(MAX_BODY).decode("utf-8", "replace")
    except urllib.error.HTTPError as err:
        return err.code, {k.lower(): v for k, v in (err.headers or {}).items()}, err.read(MAX_BODY).decode("utf-8", "replace")


def post_json(url, payload, accept="application/json"):
    status, _, text = http(url, "POST", json.dumps(payload), {"content-type": "application/json", "accept": accept})
    return status, text


# ---------------------------------------------------------------- 1 + 2: the owner's rules, from the chain

def registry_agent(cfg):
    """The agent behind the badge, from Concordium's own Agent Registry service (an MCP tool call)."""
    rpc = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "agent_by_token_address", "arguments": {"token_address": cfg["badge"], "network": cfg["network"]}}}
    status, text = post_json(cfg["registry"], rpc, "application/json, text/event-stream")
    if status != 200:
        raise OSError(f"Concordium's Agent Registry answered {status}")
    if re.match(r"^\s*(event|data):", text):
        text = "".join(line[5:] for line in text.split("\n") if line.startswith("data:"))
    body = json.loads(text)
    if body.get("error") or (body.get("result") or {}).get("isError"):
        raise OSError("Concordium's Agent Registry returned an error")
    out = "".join(c.get("text", "") for c in (body.get("result") or {}).get("content", []))
    return json.loads(out) if out and out != "null" else None


def badge_registry(token_address):
    """The contract index a CIS-2 token address points to (Base58Check, version 2, LEB128 index), or None."""
    short = str(token_address or "").split("/cis-2:")[-1]
    n = 0
    for ch in short:
        i = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".find(ch)
        if i < 0:
            return None
        n = n * 58 + i
    raw = n.to_bytes((n.bit_length() + 7) // 8, "big")
    raw = b"\0" * (len(short) - len(short.lstrip("1"))) + raw
    if len(raw) < 7 or raw[0] != 2 or hashlib.sha256(hashlib.sha256(raw[:-4]).digest()).digest()[:4] != raw[-4:]:
        return None
    index, shift = 0, 0
    for b in raw[1:-4][:9]:
        index |= (b & 0x7F) << shift
        shift += 7
        if not b & 0x80:
            return index
    return None


def card_badge(card):
    """The concordium-badge extension's (token address, owner account) from a card, or None."""
    ext = next((e for e in ((card.get("capabilities") or {}).get("extensions") or [])
                if isinstance(e, dict) and BADGE_EXT in str(e.get("uri", ""))), None)
    p = ext.get("params") if ext else None
    if not isinstance(p, dict):
        return None
    token = str(p.get("tokenAddress") or "").split("/cis-2:")[-1]
    owner = p.get("owner")
    owner = str(owner.get("account") if isinstance(owner, dict) else owner or "").split(":")[-1]
    return token, owner


def pinned_rules(cfg):
    """('ok', rules, agent) or (decision, reason, None)."""
    try:
        agent = registry_agent(cfg)
    except (OSError, ValueError) as err:
        return "ask", f"the owner's spending rules could not be read from Concordium ({err}); the owner decides", None
    if not agent:
        return "ask", f"the badge {cfg['badge']} is not an agent in Concordium's Agent Registry ({cfg['network']}); the owner decides", None
    # Concordium's five checks (workshop 6): trusted registry, Active, same URL, same bytes, same owner.
    if badge_registry(cfg["badge"]) != REGISTRIES.get(cfg["network"]):
        return "deny", f"the badge {cfg['badge']} is not a token of Concordium's official Agent Registry on {cfg['network']}", None
    if agent.get("status") != "Active":
        return "deny", f"the agent's badge is {agent.get('status') or 'not active'} in Concordium's Agent Registry: it may not pay", None
    want = str(agent.get("metadata_hash_hex") or "").lower()
    uri = agent.get("agent_uri")
    if not re.fullmatch(r"[0-9a-f]{64}", want) or not isinstance(uri, str):
        return "ask", "the owner pinned no Agent Card hash on Concordium, so there are no spending rules to hold this payment to; the owner decides", None
    try:
        status, _, card_text = http(uri, headers={"accept": "application/json"})
    except OSError as err:
        return "ask", f"the agent's card could not be read ({err}); the owner decides", None
    if status != 200:
        return "ask", f"the agent's card answered {status}; the owner decides", None
    if hashlib.sha256(card_text.encode("utf-8")).hexdigest() != want:
        return "deny", ("the agent's card does not hash to the value its owner pinned on Concordium: its spending rules were changed "
                        "without being pinned (or the card was swapped), so they are not the owner's. Pin the card again from the wallet, then retry"), None
    try:
        card = json.loads(card_text)
    except ValueError:
        return "ask", "the pinned card is not JSON; the owner decides", None
    badge = card_badge(card)
    if not badge or badge[0] != cfg["badge"].split("/cis-2:")[-1]:
        return "deny", "the pinned card does not carry this agent's Concordium badge", None
    if badge[1] != str(agent.get("owner_account") or ""):
        return "deny", "the owner named in the pinned card is not the agent's owner on chain", None
    ext = next((e for e in ((card.get("capabilities") or {}).get("extensions") or []) if isinstance(e, dict) and e.get("uri") == RULES_EXT), None)
    rules = ext.get("params") if ext else None
    if not isinstance(rules, dict) or not isinstance(rules.get("limits"), dict):
        return "ask", "the card the owner pinned on Concordium carries no spending rules; the owner decides", None
    return "ok", rules, agent


# ---------------------------------------------------------------- 3: what the call costs, held against the rules

def num(d):
    """A Decimal as people write it: 20, not 2E+1."""
    return format(d.normalize(), "f")


def dec(value):
    try:
        d = Decimal(str(value))
        return d if d.is_finite() and d >= 0 else None
    except (InvalidOperation, ValueError):
        return None


def request_of(inp):
    """The unpaid request pay_x402 would make: (url, method, body, headers)."""
    url, method = str(inp.get("url", "")), str(inp.get("method") or "GET").upper()
    body, headers = inp.get("body"), {str(k): str(v) for k, v in (inp.get("headers") or {}).items() if str(k).lower() not in ("authorization", "cookie")}
    if isinstance(body, dict):
        if method == "GET":
            sep = "&" if "?" in url else "?"
            url, body = url + sep + urllib.parse.urlencode({k: v if isinstance(v, str) else json.dumps(v) for k, v in body.items()}), None
        else:
            body, headers = json.dumps(body), {"content-type": "application/json", **headers}
    return url, method, body if isinstance(body, str) else None, headers


def offers(status, headers, text):
    """The payment options of a 402 (x402 v2 header, or v1/v2 body)."""
    if status != 402:
        return None
    doc = None
    raw = headers.get("payment-required")
    if raw:
        try:
            doc = json.loads(base64.b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            doc = None
    if doc is None:
        try:
            doc = json.loads(text)
        except ValueError:
            doc = {}
    out = []
    for a in (doc.get("accepts") or []) if isinstance(doc, dict) else []:
        if not isinstance(a, dict) or not isinstance(a.get("network"), str):
            continue
        atomic = dec(a.get("amount", a.get("maxAmountRequired")))
        decimals = (a.get("extra") or {}).get("decimals", 6) if isinstance(a.get("extra"), dict) else 6
        if atomic is None or not isinstance(decimals, int) or not 0 <= decimals <= 18:
            continue
        net, asset = a["network"], str(a.get("asset") or "")
        token = asset.upper() if net.startswith("ccd:") else "USDC" if (net, asset.lower()) in USDC else "RLUSD" if net.startswith("xrpl:") else asset
        out.append({"network": net, "asset": asset, "token": token, "payTo": str(a.get("payTo") or ""), "atomic": str(int(atomic)), "amount": atomic / (Decimal(10) ** decimals)})
    return out


def window_seconds(text):
    m = re.fullmatch(r"(\d+)\s*([hd])", str(text or "24h").strip().lower())
    return int(m.group(1)) * (3600 if m.group(2) == "h" else 86400) if m else 86400


def seller_badge(cfg, url, options):
    """x402 Doctor: does each Concordium payee belong to the seller's own badge? (decision, reason) or None."""
    ccd = [{"network": o["network"], "payTo": o["payTo"], "asset": o["asset"]} for o in options if o["network"].startswith("ccd:")][:10]
    if not ccd:
        return None
    try:
        status, text = post_json(cfg["doctor"].rstrip("/") + "/api/v1/concordium/seller", {"url": url, "accepts": ccd, "networks": ["ccd"]})
        j = json.loads(text) if status == 200 else None
    except (OSError, ValueError):
        j = None
    badge = (j or {}).get("badge")
    if j is None or not badge:
        return None  # no badge, or the check could not be made: the limits still hold
    if badge.get("verdict") == "problem":
        return "deny", f"the seller's Concordium badge does not hold for the address this payment goes to ({badge.get('summary') or 'x402 Doctor: problem'})"
    return None


def ledger_load(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) and isinstance(data.get("entries"), list) else {"entries": []}
    except (OSError, ValueError):
        return {"entries": []}


def ledger_save(path, data):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    now = time.time()
    data["entries"] = [e for e in data["entries"] if now - e.get("at", 0) < 31 * 86400][-500:]
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=1)
    os.replace(tmp, path)


def spent(data, token, since, nonce=None):
    """What counts toward a limit: paid payments, and approved ones still waiting for the owner (for at most an hour)."""
    now, total = time.time(), Decimal(0)
    for e in data["entries"]:
        if e.get("at", 0) < since or e.get("token") != token or (nonce and e.get("mandate") != nonce):
            continue
        if e.get("state") == "paid" or (e.get("state") == "pending" and now - e.get("at", 0) < 3600):
            total += dec(e.get("amount")) or Decimal(0)
    return total


def hold(rules, options, data, now=None):
    """The worst outcome over the options the wallet may pay: (decision, reason) or None."""
    now = now or time.time()
    limits, mandate = rules.get("limits") or {}, rules.get("mandate")
    tokens, since = limits.get("tokens") or {}, now - window_seconds(limits.get("window"))
    asks, denies = [], []
    for o in options:
        tok, amt = o["token"], o["amount"]
        lim = tokens.get(tok)
        if not isinstance(lim, dict):
            other = str(limits.get("otherTokens") or "ask")
            if other == "deny":
                denies.append(f"{tok} is a token the owner's rules don't allow")
            elif other != "allow":
                asks.append(f"{num(amt)} {tok}: a token the owner set no limit for")
            continue
        per_tx, per_day = dec(lim.get("perTx")), dec(lim.get("perDay"))
        if per_tx is not None and amt > per_tx:
            asks.append(f"{num(amt)} {tok} is above the {num(per_tx)} {tok} per payment the owner pinned")
        already = spent(data, tok, since)
        if per_day is not None and already + amt > per_day:
            asks.append(f"{num(amt)} {tok} on top of {num(already)} already paid is above the {num(per_day)} {tok} per {limits.get('window') or '24h'}")
    if isinstance(mandate, dict) and str(mandate.get("asset", "")).startswith("USDC"):
        usdc = [o for o in options if o["token"] == "USDC"]
        until = str(mandate.get("notAfter") or "")
        if usdc and until and until < time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)):
            asks.append(f"the agent's mandate ran out on {until[:10]}")
        per_pay, cap = dec(mandate.get("perPayment")), dec(mandate.get("cap"))
        for o in usdc:
            if per_pay is not None and o["amount"] > per_pay:
                asks.append(f"{num(o['amount'])} USDC is above the mandate's {num(per_pay)} per payment")
            used = spent(data, "USDC", 0, mandate.get("nonce"))
            if cap is not None and used + o["amount"] > cap:
                asks.append(f"{num(o['amount'])} USDC would take the mandate past its budget of {num(cap)} ({num(used)} used)")
    if denies:
        return "deny", "; ".join(denies)
    if asks:
        return "ask", "; ".join(asks) + ". The owner's pinned rules say: above the limits the owner approves or denies"
    return None


def request_key(inp):
    url, method, body, _ = request_of(inp)
    return hashlib.sha256(f"{method} {url}\n{body or ''}".encode("utf-8")).hexdigest()[:32]


def pre_pay(cfg, inp):
    if not cfg.get("badge"):
        return "ask", "Concordium pay guard: no badge is set (CONCORDIUM_PAY_GUARD_BADGE), so the owner's rules can't be read; the owner decides"
    got, rules, agent = pinned_rules(cfg)
    if got != "ok":
        return got, f"Concordium pay guard: {rules}."
    url, method, body, headers = request_of(inp)
    if not re.match(r"^https?://", url):
        return None
    try:
        status, res_headers, text = http(url, method, body, headers)
    except OSError as err:
        return "ask", f"Concordium pay guard: the seller could not be asked for its price ({err}); the owner decides."
    options = offers(status, res_headers, text)
    if options is None:
        return None  # no payment asked: nothing to hold
    if not options:
        return "ask", "Concordium pay guard: the seller's 402 names no payment option this guard can read; the owner decides."
    cap = dec(inp.get("max_price_usd"))
    if cap is not None:
        options = [o for o in options if o["token"] not in ("USDC", "USDR", "RLUSD") or o["amount"] <= cap] or options
    owner = str(agent.get("owner_account") or "")
    pinned = f"pinned by {owner[:4]}…{owner[-4:]} on Concordium" if owner else "pinned on Concordium"
    data = ledger_load(cfg["ledger"])
    verdict = seller_badge(cfg, url, options) or hold(rules, options, data)
    worst = max(options, key=lambda o: o["amount"])
    data["entries"].append({"at": time.time(), "state": "checked", "key": request_key(inp), "token": worst["token"], "amount": str(worst["amount"]),
                            "payTos": sorted({o["payTo"] for o in options}), "atomic": {o["payTo"]: o["atomic"] for o in options},
                            "mandate": (rules.get("mandate") or {}).get("nonce") if worst["token"] == "USDC" else None})
    if not verdict or verdict[0] != "deny":
        ledger_save(cfg["ledger"], data)
    if verdict:
        return verdict[0], f"Concordium pay guard (owner's rules {pinned}): {verdict[1]}."
    return None


# ---------------------------------------------------------------- 4: the payment, read back from the chain

def structured(resp):
    if isinstance(resp, str):
        try:
            resp = json.loads(resp)
        except ValueError:
            return {}
    if isinstance(resp, dict) and isinstance(resp.get("structuredContent"), dict):
        return resp["structuredContent"]
    items = resp.get("content") if isinstance(resp, dict) and isinstance(resp.get("content"), list) else resp if isinstance(resp, list) else None
    if items is not None:
        for c in items:
            if isinstance(c, dict) and c.get("type") == "text":
                try:
                    j = json.loads(c.get("text", ""))
                    if isinstance(j, dict):
                        return j
                except ValueError:
                    continue
        return {}
    return resp if isinstance(resp, dict) else {}


def memo_text(memo):
    """A CBOR text-string memo (as the wallet proxy returns it, hex) as text, or None."""
    try:
        b = bytes.fromhex(str(memo or ""))
    except ValueError:
        return None
    if not b or b[0] >> 5 != 3:
        return None
    n, at = b[0] & 31, 1
    if n == 24:
        n, at = b[1], 2
    elif n == 25:
        n, at = int.from_bytes(b[1:3], "big"), 3
    return b[at:at + n].decode("utf-8", "replace") if len(b) == at + n else None


def read_back(cfg, entry, settlement):
    """Hold the Concordium transaction against what the guard let through: a list of problems, and a note."""
    net = str(settlement.get("network") or "")
    tx = str(settlement.get("transaction") or "").lower()
    if not net.startswith("ccd:") or not re.fullmatch(r"[0-9a-f]{64}", tx):
        return [], None
    proxy = cfg["wallet_proxy_testnet"] if net == "ccd:4221332d34e1694168c2a0c0b3fd0f27" else cfg["wallet_proxy_mainnet"]
    try:
        status, _, text = http(f"{proxy.rstrip('/')}/v0/submissionStatus/{tx}", headers={"accept": "application/json"})
        j = json.loads(text) if status == 200 else None
    except (OSError, ValueError):
        j = None
    if not isinstance(j, dict):
        return [], f"the Concordium transaction {tx[:12]}… could not be read back yet"
    if j.get("status") != "finalized" or j.get("outcome") != "success":
        return [f"the Concordium transaction {tx[:12]}… is {j.get('status')} / {j.get('outcome')}, not a finalized success"], None
    if not isinstance(j.get("to"), str):
        return [], f"token payment {tx[:12]}… finalized on Concordium; its receipt is in the wallet's Purchases"
    problems = []
    if j["to"] not in (entry or {}).get("payTos", []):
        problems.append(f"the payment went to {j['to'][:6]}…, not to a payee the guard checked")
    allowed = (entry or {}).get("atomic", {}).get(j["to"])
    if allowed is not None and int(str(j.get("amount") or 0)) > int(allowed):
        problems.append(f"it paid {j.get('amount')} microCCD, more than the {allowed} the guard checked")
    memo = memo_text(j.get("memo"))
    # The fingerprint alone (before 5 Dec 2026) or inside the facilitator's readable line ("Fizzl Pay · … · receipt x402r:…").
    note = "with a provable receipt in its memo" if memo and re.search(r"x402r:[0-9a-f]{64}", memo) else "without a provable receipt in its memo"
    return problems, f"Concordium payment {tx[:12]}… read back from the chain: to a checked payee, {note}"


def post(cfg, tool, inp, resp):
    out = structured(resp)
    data = ledger_load(cfg["ledger"])
    if re.search(cfg["pay_tools"], tool):
        pid, key = out.get("payment_id"), request_key(inp)
        entry = next((e for e in reversed(data["entries"]) if e.get("state") == "checked" and e.get("key") == key and time.time() - e.get("at", 0) < 600), None)
        if entry and isinstance(pid, str):
            entry.update(state="pending", payment_id=pid, at=time.time())
            ledger_save(cfg["ledger"], data)
        return None
    pid, status = inp.get("payment_id"), out.get("status")
    entry = next((e for e in reversed(data["entries"]) if e.get("payment_id") == pid), None)
    if not entry or entry.get("state") != "pending":
        return None
    if status in GONE:
        entry["state"] = "dropped"
        ledger_save(cfg["ledger"], data)
        return None
    if status not in PAID:
        return None
    entry["state"] = "paid"
    problems, note = read_back(cfg, entry, ((out.get("result") or {}).get("settlement") or {}))
    entry["read_back"] = {"problems": problems, "note": note}
    ledger_save(cfg["ledger"], data)
    if problems:
        return {"systemMessage": "Concordium pay guard: " + "; ".join(problems),
                "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "Concordium pay guard: this payment does not match what was checked: " + "; ".join(problems) + ". Tell your user before paying again."}}
    if note:
        return {"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": f"Concordium pay guard: {note}."}}
    return None

# ---------------------------------------------------------------- 5: ccd-agent-kit's own signer

B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
TX_TRANSFER, TX_UPDATE_CONTRACT, TX_TRANSFER_MEMO, TX_TOKEN_UPDATE = 3, 2, 22, 27
# Payload types that move no value out of the account (fees aside).
NO_VALUE = {
    0: "deploy_module", 1: "init_contract", 4: "add_baker", 5: "remove_baker", 6: "update_baker_stake",
    7: "update_baker_restake", 8: "update_baker_keys", 13: "update_credential_keys", 18: "update_credentials",
    21: "register_data", 25: "configure_baker", 26: "configure_delegation",
}


def b58check(payload):
    """Concordium's base58check (version byte 1 for accounts)."""
    data = bytes([1]) + payload
    data += hashlib.sha256(hashlib.sha256(data).digest()).digest()[:4]
    n, out = int.from_bytes(data, "big"), ""
    while n:
        n, r = divmod(n, 58)
        out = B58[r] + out
    return "1" * (len(data) - len(data.lstrip(b"\0"))) + out


class Reader:
    def __init__(self, b):
        self.b, self.at = b, 0

    def take(self, n):
        if n < 0 or self.at + n > len(self.b):
            raise ValueError("the transaction ends too early")
        out = self.b[self.at:self.at + n]
        self.at += n
        return out

    def u(self, n):
        return int.from_bytes(self.take(n), "big")


class Tag:
    def __init__(self, tag, value):
        self.tag, self.value = tag, value


def cbor(r, depth=0):
    """A small CBOR decoder for token operations: ints, bytes, text, arrays, maps, tags, simple values."""
    if depth > 16:
        raise ValueError("CBOR nests too deep")
    head = r.u(1)
    major, info = head >> 5, head & 31
    if info < 24:
        n = info
    elif info in (24, 25, 26, 27):
        n = r.u(1 << (info - 24))
    elif major == 7 and info in (20, 21, 22):
        return {20: False, 21: True, 22: None}[info]
    else:
        raise ValueError("CBOR item this guard does not read")
    if major == 0:
        return n
    if major == 1:
        return -1 - n
    if major == 2:
        return r.take(n)
    if major == 3:
        return r.take(n).decode("utf-8")
    if major == 4:
        return [cbor(r, depth + 1) for _ in range(n)]
    if major == 5:
        out = {}
        for _ in range(n):
            k = cbor(r, depth + 1)
            out[k if isinstance(k, (int, str)) else repr(k)] = cbor(r, depth + 1)
        return out
    if major == 6:
        return Tag(n, cbor(r, depth + 1))
    raise ValueError("CBOR item this guard does not read")


def token_amount(v):
    """A token amount: CBOR tag 4, a decimal fraction [exponent, mantissa]."""
    if isinstance(v, Tag) and v.tag == 4 and isinstance(v.value, list) and len(v.value) == 2:
        exp, mant = v.value
        if isinstance(exp, int) and isinstance(mant, int) and -255 <= exp <= 0 and mant >= 0:
            return Decimal(mant).scaleb(exp)
    raise ValueError("a token amount this guard can't read")


def token_holder(v):
    """A token holder: CBOR tag 40307 with the 32-byte account address under key 3."""
    if isinstance(v, Tag) and v.tag == 40307 and isinstance(v.value, dict) and isinstance(v.value.get(3), bytes) and len(v.value[3]) == 32:
        return b58check(v.value[3])
    raise ValueError("a token holder this guard can't read")


def token_ops(raw, token_id):
    """(spends, unknown) from the CBOR operations of a token update."""
    ops = cbor(Reader(raw))
    if not isinstance(ops, list):
        raise ValueError("token operations are not a list")
    spends, unknown = [], []
    for op in ops:
        if not isinstance(op, dict) or len(op) != 1:
            raise ValueError("a token operation this guard can't read")
        kind, body = next(iter(op.items()))
        body = body if isinstance(body, dict) else {}
        token = str(body.get("token") or token_id or "")
        if kind in ("tokenTransfer", "transfer", "lockSend"):
            spends.append({"token": token.upper(), "amount": token_amount(body.get("amount")), "to": token_holder(body.get("recipient"))})
        elif kind == "lockFund":
            lock = body.get("lock")
            spends.append({"token": token.upper(), "amount": token_amount(body.get("amount")), "to": "lock " + (lock.value.hex() if isinstance(lock, Tag) and isinstance(lock.value, bytes) else str(getattr(lock, "value", lock)))})
        else:
            unknown.append(str(kind))
    return spends, unknown


def skip_signatures(r):
    """An account-transaction signature map: credentials -> keys -> length-prefixed signatures."""
    for _ in range(r.u(1)):
        r.u(1)
        for _ in range(r.u(1)):
            r.u(1)
            r.take(r.u(2))


def decode_tx(hex_text):
    """What a ccd-agent-kit transaction (unsigned, or a finalized block item) does with value.
    {version, sender, sponsor, kind, spends: [{token, amount, to}], unknown: [...], key}"""
    raw = bytes.fromhex(re.sub(r"^0x", "", str(hex_text or "").strip(), flags=re.I))
    r = Reader(raw)
    kind = r.u(1)
    if kind not in (0, 3):
        raise ValueError("not an account transaction")
    skip_signatures(r)
    if kind == 3:
        skip_signatures(r)
        bitmap = r.u(2)
        if bitmap & ~1:
            raise ValueError("a transaction header this guard can't read")
    start = r.at
    sender = b58check(r.take(32))
    r.take(8 + 8)
    size = r.u(4)
    r.take(8)
    sponsor = b58check(r.take(32)) if kind == 3 and bitmap & 1 else None
    header_end = r.at
    payload = Reader(r.take(size))
    if r.at != len(raw):
        raise ValueError("bytes after the payload")
    ptype = payload.u(1)
    spends, unknown = [], []
    if ptype == TX_TRANSFER:
        to = b58check(payload.take(32))
        spends.append({"token": "CCD", "amount": Decimal(payload.u(8)).scaleb(-6), "to": to})
    elif ptype == TX_TRANSFER_MEMO:
        to = b58check(payload.take(32))
        payload.take(payload.u(2))
        spends.append({"token": "CCD", "amount": Decimal(payload.u(8)).scaleb(-6), "to": to})
    elif ptype == TX_TOKEN_UPDATE:
        token_id = payload.take(payload.u(1)).decode("utf-8")
        spends, unknown = token_ops(payload.take(payload.u(4)), token_id)
    elif ptype == TX_UPDATE_CONTRACT:
        amount = payload.u(8)
        if amount:
            unknown.append(f"a contract call that sends {num(Decimal(amount).scaleb(-6))} CCD")
        else:
            unknown.append("a contract call (it may move tokens, such as a CIS-2 transfer)")
        payload.at = len(payload.b)
    elif ptype in NO_VALUE:
        payload.at = len(payload.b)
    else:
        unknown.append(f"transaction type {ptype}")
        payload.at = len(payload.b)
    if payload.at != len(payload.b):
        raise ValueError("bytes after the payload's fields")
    key = hashlib.sha256(raw[start:header_end] + payload.b).hexdigest()[:32]
    return {"version": 0 if kind == 0 else 1, "sender": sender, "sponsor": sponsor, "type": ptype, "spends": spends, "unknown": unknown, "key": key}


def payee_check(rules, spends):
    """The pinned payee list, when the owner set one: payees outside it ask."""
    payees = rules.get("payees")
    if not isinstance(payees, list) or not payees:
        return None
    allowed = {str(p) for p in payees}
    outside = sorted({s["to"] for s in spends if s["to"] not in allowed})
    if outside:
        return "ask", "pays " + ", ".join(f"{a[:6]}…{a[-4:]}" for a in outside) + ", not a payee the owner pinned"
    return None


def pre_sign(cfg, tool, inp):
    """ccd-signer sign_transaction, or complete_transaction that submits: (decision, reason) or None."""
    is_submit = bool(re.search(cfg["submit_tools"], tool))
    if is_submit and inp.get("submit") is not True:
        return None  # combining or checking signatures moves nothing
    if not is_submit and str(inp.get("role") or "sender") == "sponsor":
        return None  # a sponsor's signature pays the fee, not the transfer
    hex_text = inp.get("transactionHex")
    if not isinstance(hex_text, str) or not hex_text:
        return "ask", "Concordium pay guard: this submission carries no transaction to read, so its payee and amount can't be checked; the owner decides."
    try:
        tx = decode_tx(hex_text)
    except (ValueError, UnicodeDecodeError) as err:
        return "ask", f"Concordium pay guard: the transaction could not be read ({err}); the owner decides."
    data = ledger_load(cfg["ledger"])
    if is_submit and any(e.get("key") == tx["key"] and e.get("state") in ("checked", "pending") for e in data["entries"]):
        return None  # held to the rules when it was signed
    # The same transaction signed again (same sender and sequence number) is the same payment: count it once.
    same = [e for e in data["entries"] if e.get("key") == tx["key"] and e.get("state") in ("checked", "pending")]
    others = {"entries": [e for e in data["entries"] if e not in same]}
    if not tx["spends"] and not tx["unknown"]:
        return None
    if not cfg.get("badge"):
        return "ask", "Concordium pay guard: no badge is set (CONCORDIUM_PAY_GUARD_BADGE), so the owner's rules can't be read; the owner decides"
    got, rules, agent = pinned_rules(cfg)
    if got != "ok":
        return got, f"Concordium pay guard: {rules}."
    owner = str(agent.get("owner_account") or "")
    pinned = f"pinned by {owner[:4]}…{owner[-4:]} on Concordium" if owner else "pinned on Concordium"
    options = [{"network": "ccd", "asset": s["token"], "token": s["token"], "payTo": s["to"], "amount": s["amount"]} for s in tx["spends"]]
    # Several transfers in one transaction count together, per token.
    totals = {}
    for o in options:
        totals[o["token"]] = totals.get(o["token"], Decimal(0)) + o["amount"]
    summed = [{"network": "ccd", "asset": t, "token": t, "payTo": "", "amount": a} for t, a in totals.items()]
    verdict = hold(rules, summed, others) if summed else None
    reasons = []
    for v in (verdict, payee_check(rules, tx["spends"])):
        if v:
            reasons.append(v)
    if tx["unknown"]:
        reasons.append(("ask", "it also does something this guard can't hold to the rules: " + ", ".join(tx["unknown"])))
    for t, a in totals.items() if not same else ():
        data["entries"].append({"at": time.time(), "state": "checked", "key": tx["key"], "token": t, "amount": str(a),
                                "payTos": sorted({s["to"] for s in tx["spends"] if s["token"] == t}), "via": "ccd-agent-kit", "sender": tx["sender"]})
    worst = "deny" if any(v[0] == "deny" for v in reasons) else "ask" if reasons else None
    if worst != "deny" and totals:
        ledger_save(cfg["ledger"], data)
    if worst:
        what = "; ".join(f"{num(a)} {t}" for t, a in totals.items()) or "this transaction"
        return worst, f"Concordium pay guard (owner's rules {pinned}): {what} from {tx['sender'][:6]}…: " + "; ".join(v[1] for v in reasons) + "."
    return None


def post_sign(cfg, tool, inp, resp):
    out = structured(resp)
    try:
        tx = decode_tx(inp.get("transactionHex"))
    except (ValueError, UnicodeDecodeError, TypeError):
        return None
    data = ledger_load(cfg["ledger"])
    entries = [e for e in data["entries"] if e.get("key") == tx["key"] and e.get("state") in ("checked", "pending")]
    if not entries:
        return None
    if re.search(cfg["submit_tools"], tool):
        if out.get("submitted") is True:
            for e in entries:
                e.update(state="paid", transaction=out.get("transactionHash"), at=time.time())
            ledger_save(cfg["ledger"], data)
        return None
    if out.get("roleSigned") or out.get("signatures") or out.get("blockItemHex"):
        for e in entries:
            if e.get("state") == "checked":
                e.update(state="pending", at=time.time())
        ledger_save(cfg["ledger"], data)
    return None


def main():
    try:
        data = json.load(sys.stdin)
    except ValueError:
        return 0
    cfg = config()
    tool, inp = str(data.get("tool_name", "")), data.get("tool_input") or {}
    event = data.get("hook_event_name") or ("PostToolUse" if "tool_response" in data else "PreToolUse")
    try:
        signing = re.search(cfg["sign_tools"], tool) or re.search(cfg["submit_tools"], tool)
        if event == "PreToolUse" and (re.search(cfg["pay_tools"], tool) or signing):
            out = pre_pay(cfg, inp) if re.search(cfg["pay_tools"], tool) else pre_sign(cfg, tool, inp)
            if out:
                print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": out[0], "permissionDecisionReason": out[1]}}))
        elif event == "PostToolUse" and signing:
            post_sign(cfg, tool, inp, data.get("tool_response"))
        elif event == "PostToolUse" and (re.search(cfg["pay_tools"], tool) or re.search(cfg["status_tools"], tool)):
            out = post(cfg, tool, inp, data.get("tool_response"))
            if out:
                print(json.dumps(out))
    except Exception as err:  # a broken guard asks, it never lets a payment through silently
        if event == "PreToolUse":
            print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask", "permissionDecisionReason": f"Concordium pay guard failed ({type(err).__name__}); the owner decides."}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
