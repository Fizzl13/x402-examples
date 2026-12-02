**The problem:** an AI agent that can pay needs a wallet, but a plain key lets it spend everything, sign whatever a drainer puts in front of it, and pay twice for a call that failed.

The Fizzl Agent Wallet is an MCP server for Claude Desktop, Claude Code, Cursor and other MCP clients that fixes that:

- **Your limits.** A cap per payment and per day; above them you approve or deny on Telegram or the dashboard.
- **Every signature checked first** by [presign-guard](https://presign-guard.fizzl.eu): drainers, sanctioned addresses, look-alike tokens, and whether a payment matches what the seller asked.
- **Pays x402 and MPP APIs** in USDC on Base, Solana and Algorand, and RLUSD on the XRP Ledger.
- **Finds paid APIs** for the agent, with sellers that keep delivering first.
- **Paid answers checked** for prompt injection before the agent reads them.
- **No paying twice:** after a failed paid call, a second payment waits until the first is settled or expired.

**Install in Claude Desktop:** download `fizzl-wallet.mcpb` below and open it. Then ask Claude "what is my wallet status?" and enter the code it gives you at wallet.fizzl.eu. No keys to copy.

Claude Code, Cursor and other clients: `npx -y presign-guard-wallet-mcp@{V}` · Docs: https://github.com/Fizzl13/x402-examples/tree/main/wallet-mcp
