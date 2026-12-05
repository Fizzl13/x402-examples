#!/usr/bin/env python3
"""Tests for concordium_pay_guard.py against a local registry, card, sellers, Doctor and wallet proxy.
Run: python3 -I concordium-pay-guard/test_concordium_pay_guard.py"""
import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.dont_write_bytecode = True  # no __pycache__ next to the hook
HOOK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "concordium_pay_guard.py")
OWNER = "45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J"
PAY_TO = "4qqrSeLLerAccount000000000000000000000000000000000"
CCD = "ccd:9dd9ca4d19e9393877d2c44b70f89acb"
BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
TX = "ab" * 32
EXT = "https://fizzl.eu/a2a/spending-rules/v1"
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "ccd_agent_kit_vectors.json"), encoding="utf-8") as _f:
    VEC = json.load(_f)


def card_with(rules, owner=None):
    owner = owner or OWNER
    card = {"name": "Demo agent", "capabilities": {"extensions": [{"uri": "https://docs.concordium.com/a2a-extensions/concordium-badge/v1", "params": {
        "tokenAddress": "ccd:9dd9ca4d19e9393877d2c44b70f89acb/cis-2:Mf22oVsbu3vf4Jb1cga49", "owner": {"account": f"ccd:9dd9ca4d19e9393877d2c44b70f89acb:{owner}"}}}]}}
    if rules is not None:
        card["capabilities"]["extensions"].append({"uri": EXT, "required": False, "params": rules})
    return json.dumps(card, indent=2)


RULES = {"v": "1", "issuer": "k" * 43, "limits": {"tokens": {"USDC": {"perTx": "2", "perDay": "10"}, "USDR": {"perTx": "1", "perDay": "1.5"}, "CCD": {"perTx": "50", "perDay": "100"}},
                                                  "window": "24h", "otherTokens": "ask", "sellers": "any"},
         "mandate": {"v": "x402-mandate/1", "cap": "3", "perPayment": "1.5", "asset": "USDC on Base", "sellers": "any", "notAfter": "2099-01-01T00:00:00Z", "purpose": "data", "nonce": "n1"}}


class World:
    def __init__(self):
        self.card = card_with(RULES)
        self.pinned = hashlib.sha256(self.card.encode()).hexdigest()
        self.status = "Active"
        self.registry_up = True
        self.seller_verdict = "verified"
        self.tx = {"status": "finalized", "outcome": "success", "to": PAY_TO, "amount": "20000000", "memo": (bytes([0x78, 70]) + b"x402r:" + b"a" * 64).hex()}
        self.prices = {
            "/usdr": [{"scheme": "exact", "network": CCD, "asset": "USDR", "amount": "500000", "payTo": PAY_TO, "extra": {"decimals": 6}}],
            "/usdr-big": [{"scheme": "exact", "network": CCD, "asset": "USDR", "amount": "1200000", "payTo": PAY_TO}],
            "/ccd": [{"scheme": "exact", "network": CCD, "asset": "CCD", "amount": "20000000", "payTo": PAY_TO}],
            "/base": [{"scheme": "exact", "network": "eip155:8453", "asset": BASE_USDC, "amount": "50000", "payTo": "0xabc"}],
            "/base-1.6": [{"scheme": "exact", "network": "eip155:8453", "asset": BASE_USDC, "amount": "1600000", "payTo": "0xabc"}],
            "/odd-token": [{"scheme": "exact", "network": "eip155:8453", "asset": "0xdeadbeef00000000000000000000000000000000", "amount": "1", "payTo": "0xabc"}],
        }


W = World()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, status, body, headers=None):
        raw = body.encode() if isinstance(body, str) else json.dumps(body).encode()
        self.send_response(status)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/card.json":
            return self.send(200, W.card)
        if path.startswith("/v0/submissionStatus/"):
            return self.send(200, W.tx)
        if path == "/free":
            return self.send(200, {"ok": True})
        if path in W.prices:
            req = {"x402Version": 2, "accepts": W.prices[path]}
            return self.send(402, {}, {"PAYMENT-REQUIRED": base64.b64encode(json.dumps(req).encode()).decode()})
        return self.send(404, {"error": "not found"})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        if self.path == "/mcp":
            if not W.registry_up:
                return self.send(503, {"error": "down"})
            agent = {"token_id": "77", "status": W.status, "agent_uri": f"{BASE}/card.json", "metadata_hash_hex": W.pinned, "owner_account": OWNER}
            result = {"content": [{"type": "text", "text": json.dumps(agent)}]}
            return self.send(200, f"event: message\ndata: {json.dumps({'jsonrpc': '2.0', 'id': 1, 'result': result})}\n\n", {"content-type": "text/event-stream"})
        if self.path == "/api/v1/concordium/seller":
            assert body["networks"] == ["ccd"] and all(a["network"].startswith("ccd:") for a in body["accepts"])
            verdict = {"verdict": W.seller_verdict, "summary": "payTo is not the agent's" if W.seller_verdict == "problem" else "every payTo is the agent's"}
            return self.send(200, {"url": body["url"], "badge": verdict, "proof": None})
        return self.send(404, {"error": "not found"})


SERVER = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
BASE = f"http://127.0.0.1:{SERVER.server_address[1]}"
threading.Thread(target=SERVER.serve_forever, daemon=True).start()


class Guard(unittest.TestCase):
    def setUp(self):
        global W
        W.__init__()
        self.dir = tempfile.mkdtemp()
        self.ledger = os.path.join(self.dir, "ledger.json")

    def hook(self, event, tool, inp, resp=None, badge="Mf22oVsbu3vf4Jb1cga49"):
        env = {k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy")}
        env.update({"CONCORDIUM_PAY_GUARD_BADGE": badge, "CONCORDIUM_PAY_GUARD_REGISTRY": f"{BASE}/mcp", "CONCORDIUM_PAY_GUARD_DOCTOR": BASE,
                    "CONCORDIUM_PAY_GUARD_WALLET_PROXY_MAINNET": BASE, "CONCORDIUM_PAY_GUARD_LEDGER": self.ledger,
                    "CONCORDIUM_PAY_GUARD_CONFIG": os.path.join(self.dir, "none.json"), "NO_PROXY": "*"})
        payload = {"hook_event_name": event, "tool_name": tool, "tool_input": inp, **({"tool_response": resp} if resp is not None else {})}
        out = subprocess.run([sys.executable, "-I", HOOK], input=json.dumps(payload), capture_output=True, text=True, env=env, timeout=60, check=True).stdout.strip()
        return json.loads(out) if out else None

    def pre(self, path, **extra):
        out = self.hook("PreToolUse", "mcp__fizzl-wallet__pay_x402", {"url": f"{BASE}{path}", **extra})
        return (out["hookSpecificOutput"]["permissionDecision"], out["hookSpecificOutput"]["permissionDecisionReason"]) if out else (None, "")

    def pay(self, path, payment_id="pay_0123456789abcdefghij"):
        """PreToolUse, then PostToolUse of pay_x402: the payment waits for the owner."""
        decision = self.pre(path)
        self.hook("PostToolUse", "mcp__fizzl-wallet__pay_x402", {"url": f"{BASE}{path}"}, {"structuredContent": {"payment_id": payment_id, "approve_url": "https://wallet.example/approve"}})
        return decision

    def status(self, status, settlement=None, payment_id="pay_0123456789abcdefghij"):
        resp = [{"type": "text", "text": json.dumps({"status": status, "result": {"httpStatus": 200, "settlement": settlement}})}]
        return self.hook("PostToolUse", "mcp__fizzl-wallet__payment_status", {"payment_id": payment_id}, resp)

    # 1 + 2: the rules come from the pinned card only
    def test_within_the_pinned_limits_goes_on(self):
        self.assertEqual(self.pre("/usdr")[0], None)
        self.assertEqual(self.pre("/base")[0], None)

    def test_a_card_changed_after_pinning_stops_the_payment(self):
        loose = dict(RULES, limits=dict(RULES["limits"], tokens={"USDR": {"perTx": "1000", "perDay": "1000"}}))
        W.card = card_with(loose)  # the served card now allows more, but the hash on chain is the old one
        d, why = self.pre("/usdr-big")
        self.assertEqual(d, "deny")
        self.assertIn("does not hash to the value its owner pinned", why)

    def test_a_revoked_agent_may_not_pay(self):
        W.status = "Revoked"
        self.assertEqual(self.pre("/usdr")[0], "deny")

    def test_no_rules_on_chain_asks_the_owner(self):
        W.card = card_with(None)
        W.pinned = hashlib.sha256(W.card.encode()).hexdigest()
        d, why = self.pre("/usdr")
        self.assertEqual(d, "ask")
        self.assertIn("carries no spending rules", why)

    def test_registry_unreachable_asks_never_lets_through(self):
        W.registry_up = False
        self.assertEqual(self.pre("/usdr")[0], "ask")

    def test_no_badge_configured_asks(self):
        out = self.hook("PreToolUse", "mcp__fizzl-wallet__pay_x402", {"url": f"{BASE}/usdr"}, badge="")
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask")

    # 3: the seller's badge and the amounts
    def test_above_the_per_payment_limit_asks(self):
        d, why = self.pre("/usdr-big")
        self.assertEqual(d, "ask")
        self.assertIn("1.2 USDR is above the 1 USDR per payment", why)
        self.assertIn("pinned by 45R4…FP7J on Concordium", why)

    def test_a_seller_whose_badge_does_not_hold_is_refused(self):
        W.seller_verdict = "problem"
        d, why = self.pre("/usdr")
        self.assertEqual(d, "deny")
        self.assertIn("badge does not hold", why)

    def test_a_token_without_a_limit_asks(self):
        self.assertEqual(self.pre("/odd-token")[0], "ask")

    def test_the_mandate_per_payment_and_expiry(self):
        self.assertIn("mandate's 1.5 per payment", self.pre("/base-1.6")[1])
        W.card = card_with(dict(RULES, mandate=dict(RULES["mandate"], notAfter="2020-01-01T00:00:00Z")))
        W.pinned = hashlib.sha256(W.card.encode()).hexdigest()
        self.assertIn("mandate ran out on 2020-01-01", self.pre("/base")[1])

    def test_no_402_means_nothing_to_hold(self):
        self.assertEqual(self.pre("/free")[0], None)

    def test_other_tools_are_left_alone(self):
        self.assertIsNone(self.hook("PreToolUse", "mcp__fizzl-wallet__find_services", {"query": "weather"}))
        self.assertIsNone(self.hook("PreToolUse", "Bash", {"command": "ls"}))

    # The day limit counts what was let through and paid
    def test_the_window_limit_counts_pending_and_paid_payments(self):
        self.assertEqual(self.pay("/usdr", "pay_aaaaaaaaaaaaaaaaaaaaaaaa")[0], None)  # 0.5 pending
        self.assertEqual(self.pay("/usdr", "pay_bbbbbbbbbbbbbbbbbbbbbbbb")[0], None)  # 1.0
        self.assertEqual(self.pay("/usdr", "pay_cccccccccccccccccccccccc")[0], None)  # 1.5: exactly the day limit
        d, why = self.pre("/usdr")
        self.assertEqual(d, "ask")
        self.assertIn("on top of 1.5 already paid is above the 1.5 USDR per 24h", why)

    def test_a_denied_payment_no_longer_counts(self):
        for pid in ("pay_aaaaaaaaaaaaaaaaaaaaaaaa", "pay_bbbbbbbbbbbbbbbbbbbbbbbb", "pay_cccccccccccccccccccccccc"):
            self.pay("/usdr", pid)
        self.status("denied", payment_id="pay_cccccccccccccccccccccccc")
        self.assertEqual(self.pre("/usdr")[0], None)

    # 4: the payment read back from the chain
    def test_a_paid_ccd_payment_is_read_back_from_the_chain(self):
        self.pay("/ccd")
        out = self.status("paid", {"transaction": TX, "network": CCD})
        self.assertIn("read back from the chain: to a checked payee, with a provable receipt in its memo", out["hookSpecificOutput"]["additionalContext"])
        with open(self.ledger, encoding="utf-8") as f:
            ledger = json.load(f)
        self.assertEqual([e["state"] for e in ledger["entries"]], ["paid"])

    def test_the_facilitators_readable_memo_line_carries_the_receipt(self):
        # Since 5 Dec 2026 the facilitator writes one readable line with the fingerprint in it.
        line = ("Fizzl Pay \u00b7 x402 payment \u00b7 fee paid by Fizzl \u00b7 receipt x402r:" + "b" * 64).encode()
        self.pay("/ccd")
        W.tx = dict(W.tx, memo=(bytes([0x78, len(line)]) + line).hex())
        out = self.status("paid", {"transaction": TX, "network": CCD})
        self.assertIn("with a provable receipt in its memo", out["hookSpecificOutput"]["additionalContext"])
        W.__init__()
        self.pay("/ccd", "pay_eeeeeeeeeeeeeeeeeeeeeeee")
        W.tx = dict(W.tx, memo=(bytes([0x6b]) + b"hello there").hex())
        out = self.status("paid", {"transaction": TX, "network": CCD}, payment_id="pay_eeeeeeeeeeeeeeeeeeeeeeee")
        self.assertIn("without a provable receipt in its memo", out["hookSpecificOutput"]["additionalContext"])

    def test_a_payment_to_another_address_or_for_more_is_flagged(self):
        self.pay("/ccd")
        W.tx = dict(W.tx, to="3zzzOtherAccount", amount="90000000")
        out = self.status("paid", {"transaction": TX, "network": CCD})
        self.assertIn("not to a payee the guard checked", out["systemMessage"])
        W.__init__()
        self.pay("/ccd", "pay_dddddddddddddddddddddddd")
        W.tx = dict(W.tx, amount="90000000")
        out = self.status("paid", {"transaction": TX, "network": CCD}, payment_id="pay_dddddddddddddddddddddddd")
        self.assertIn("more than the 20000000 the guard checked", out["systemMessage"])

    def test_a_token_payment_is_noted_without_a_transfer_read(self):
        self.pay("/usdr")
        W.tx = {"status": "finalized", "outcome": "success"}
        out = self.status("paid", {"transaction": TX, "network": CCD})
        self.assertIn("token payment", out["hookSpecificOutput"]["additionalContext"])

    def test_a_cbor_memo_is_read(self):
        sys.path.insert(0, os.path.dirname(HOOK))
        from concordium_pay_guard import memo_text
        text = "x402r:" + "f" * 64
        self.assertEqual(memo_text((bytes([0x78, len(text)]) + text.encode()).hex()), text)
        self.assertIsNone(memo_text("00"))

    # ------------------------------------------------ ccd-agent-kit: ccd-signer sign_transaction, complete_transaction

    def sign(self, name, tool="mcp__ccd-signer__sign_transaction", **extra):
        return self.hook("PreToolUse", tool, {"transactionHex": VEC[name]["hex"], "role": "sender", **extra})

    def test_kit_vectors_decode_like_the_sdk(self):
        sys.path.insert(0, os.path.dirname(HOOK))
        from concordium_pay_guard import decode_tx
        for name, vec in VEC.items():
            if name.startswith("_"):
                continue
            tx, want = decode_tx(vec["hex"]), vec["expect"]
            self.assertEqual(tx["sender"], want["sender"], name)
            self.assertEqual(tx["sponsor"], want.get("sponsor"), name)
            if "spends" in want:
                got = [{"token": s["token"], "amount": format(s["amount"].normalize(), "f"), "to": s["to"]} for s in tx["spends"]]
                self.assertEqual(got, want["spends"], name)
            self.assertEqual(bool(tx["unknown"]), bool(want.get("unknown")), name)
        self.assertEqual(decode_tx(VEC["transfer"]["hex"])["key"], decode_tx(VEC["transfer_signed"]["hex"])["key"])
        live = bytes.fromhex(VEC["workshop_transfer_signed"]["hex"])  # a real kit transaction: its hash is the one on chain
        self.assertEqual(hashlib.sha256(live).hexdigest(), "a7c3cb33096b836e034b50a1564c718b02042d3191c4bad87a9bfaea4772cb91")
        self.assertEqual(decode_tx(VEC["workshop_transfer"]["hex"])["key"], decode_tx(VEC["workshop_transfer_signed"]["hex"])["key"])

    def test_kit_sign_within_the_limits_goes_on_and_counts(self):
        self.assertIsNone(self.sign("transfer_memo"))  # 16 CCD, limit 50 per payment
        self.hook("PostToolUse", "mcp__ccd-signer__sign_transaction", {"transactionHex": VEC["transfer_memo"]["hex"], "role": "sender"},
                  {"structuredContent": {"roleSigned": "sender", "isFullySigned": True}})
        submit = {"transactionHex": VEC["transfer_memo"]["hex"], "submit": True}
        self.assertIsNone(self.hook("PreToolUse", "mcp__ccd-chain-client__complete_transaction", submit))
        self.hook("PostToolUse", "mcp__ccd-chain-client__complete_transaction", submit, {"structuredContent": {"submitted": True, "transactionHash": TX}})
        with open(self.ledger, encoding="utf-8") as f:
            entries = json.load(f)["entries"]
        self.assertEqual([(e["token"], e["amount"], e["state"], e.get("transaction")) for e in entries], [("CCD", "16.000000", "paid", TX)])

    def test_kit_an_unlocked_signer_still_cannot_sign_above_the_limit(self):
        out = self.sign("plt_transfer")  # 1.5 + 0.25 USDR in one transaction, limit 1 per payment
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask")
        reason = out["hookSpecificOutput"]["permissionDecisionReason"]
        self.assertIn("1.75 USDR", reason)
        self.assertIn("above the 1 USDR per payment", reason)
        self.assertIn("45R4…xnFP7J"[:4], reason)

    def test_kit_the_window_counts_what_was_signed(self):
        W.card = card_with({**RULES, "limits": {**RULES["limits"], "tokens": {"CCD": {"perTx": "50", "perDay": "18"}}}})
        W.pinned = hashlib.sha256(W.card.encode()).hexdigest()
        self.assertIsNone(self.sign("transfer_memo"))  # 16 CCD
        self.hook("PostToolUse", "mcp__ccd-signer__sign_transaction", {"transactionHex": VEC["transfer_memo"]["hex"], "role": "sender"},
                  {"structuredContent": {"roleSigned": "sender", "isFullySigned": True}})
        self.assertIsNone(self.sign("transfer_memo"))  # the same transaction signed again is not a second payment
        out = self.sign("transfer_sponsored")  # 2.5 CCD more: 18.5, above 18 per 24h
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask")
        self.assertIn("on top of 16 already paid", out["hookSpecificOutput"]["permissionDecisionReason"])
        self.assertIn("per 24h", out["hookSpecificOutput"]["permissionDecisionReason"])

    def test_kit_a_payee_outside_the_pinned_list_asks(self):
        W.card = card_with({**RULES, "payees": ["3mC9tNFNDhTLJNjHHEdrjkqvcCDLDbff1ceA1b9xah9cfxeCKA"]})
        W.pinned = hashlib.sha256(W.card.encode()).hexdigest()
        self.assertIsNone(self.sign("transfer"))
        out = self.sign("plt_lock_send")  # to the listed payee: fine
        self.assertIsNone(out)
        W.card = card_with({**RULES, "payees": ["4owvMHZSKsPW8QGYUEWSdgqxfoPBh3ZwPameBV46pSvmeHDkEe"]})
        W.pinned = hashlib.sha256(W.card.encode()).hexdigest()
        out = self.sign("transfer")
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask")
        self.assertIn("3mC9tN…eCKA, not a payee the owner pinned", out["hookSpecificOutput"]["permissionDecisionReason"])

    def test_kit_what_the_guard_cannot_hold_asks(self):
        for name, words in (("plt_mint", "tokenMint"), ("update_contract", "sends 3 CCD")):
            out = self.sign(name)
            self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask", name)
            self.assertIn(words, out["hookSpecificOutput"]["permissionDecisionReason"])
        out = self.hook("PreToolUse", "mcp__ccd-signer__sign_transaction", {"transactionHex": VEC["transfer"]["hex"][:-6], "role": "sender"})
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask")
        out = self.hook("PreToolUse", "mcp__ccd-chain-client__complete_transaction", {"signatures": {"sender": {}}, "submit": True})
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask")

    def test_kit_a_card_changed_after_pinning_stops_the_signature(self):
        W.card = card_with({**RULES, "limits": {**RULES["limits"], "tokens": {"USDR": {"perTx": "1000"}}}})
        out = self.sign("plt_transfer")
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")

    def test_kit_no_value_no_question(self):
        self.assertIsNone(self.sign("register_data"))
        self.assertIsNone(self.sign("plt_transfer", role="sponsor"))  # a sponsor pays the fee only
        self.assertIsNone(self.hook("PreToolUse", "mcp__ccd-chain-client__complete_transaction", {"transactionHex": VEC["plt_transfer"]["hex"]}))  # no submit
        self.assertIsNone(self.sign("plt_transfer", tool="mcp__evm-wallet__sign_transaction"))  # not a ccd server
        self.assertFalse(os.path.exists(self.ledger))

    def test_kit_a_submit_signed_elsewhere_is_held_too(self):
        out = self.hook("PreToolUse", "mcp__ccd-chain-client__complete_transaction", {"transactionHex": VEC["plt_transfer"]["hex"], "submit": True})
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask")
        self.assertIsNone(self.hook("PreToolUse", "mcp__ccd-chain-client__complete_transaction", {"transactionHex": VEC["transfer_signed"]["hex"], "submit": True}))

    def test_concordiums_five_checks_on_the_card(self):
        out = self.hook("PreToolUse", "mcp__fizzl-wallet__pay_x402", {"url": f"{BASE}/usdr"}, badge="JyP9VZpYhxMA69H4bUgLT")  # testnet badge, mainnet guard
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertIn("official Agent Registry", out["hookSpecificOutput"]["permissionDecisionReason"])
        W.card = card_with(RULES, owner="3am7E4uvZxmPpZT6EwdXwsGoU4piTJgoATeDLs3acbzAd3LiMf")  # pinned, but names another owner
        W.pinned = hashlib.sha256(W.card.encode()).hexdigest()
        decision, reason = self.pre("/usdr")
        self.assertEqual(decision, "deny")
        self.assertIn("not the agent's owner on chain", reason)
        sys.path.insert(0, os.path.dirname(HOOK))
        from concordium_pay_guard import badge_registry
        self.assertEqual(badge_registry("Mf22oVsbu3vf4Jb1cga49"), 10082)
        self.assertEqual(badge_registry("ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9VZpYhxMA69H4bUgLT"), 12802)
        self.assertIsNone(badge_registry("Mf22oVsbu3vf4Jb1cga4A"))  # checksum


if __name__ == "__main__":
    unittest.main(verbosity=1)
