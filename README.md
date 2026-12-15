# RelicPay Agents

**The first protocol where AI agents can buy now, pay later on your behalf, safely.**

Give your agent a company card with a written job description. The rules live on-chain, so even a hacked or confused agent cannot overspend.

> **Devnet only. Mock USDC. Not audited.** This is a hackathon build. Do not use real funds.

## The problem

AI agents are becoming buyers. They pay in stablecoins over rails like x402. But today an agent either holds a wallet full of money (one prompt injection and it is gone) or it cannot pay at all. And almost nobody offers agents **credit**.

## How it works

```
   OWNER (keeps their keys)                         AGENT (its own scoped key)
        │                                                   │
        │ 1. deposit 125 USDC collateral                    │
        ▼                                                   │
  ┌──────────────┐   credit line = 80% LTV = 100 USDC        │
  │ CreditVault  │                                           │
  └──────────────┘                                           │
        │ 2. write the job description                       │
        ▼                                                    │
  ┌──────────────┐  budget 60 · 40 per purchase              │
  │   Mandate    │  IBG Shop only · expires in 24h  ◄────────┤ 3. agent_purchase(40, "IBG print")
  └──────────────┘  revocable in one tap                     │    signed ONLY by the agent key
        │                                                    │
        │  program checks EVERY rule before any USDC moves:  │
        │  revoked? expired? merchant approved? under cap?   │
        │  under budget? debt stays within 80% LTV?          │
        ▼                                                    │
  ┌──────────────┐  pays the merchant up front               │
  │     Pool     │ ──────────────────────────────► IBG Shop  │
  └──────────────┘                                           │
        ▲                                                    │
        │ 4. owner repays; trust record goes up              │
  ┌──────────────┐                                           │
  │  Agreement   │  amount owed · repaid · status · reason   │
  └──────────────┘                                           │
```

**What the agent key cannot do,** enforced by the program (and proven in tests):

| The agent tries to... | Result |
|---|---|
| Spend over the per-purchase cap | `OverPurchaseCap` |
| Spend past its total budget | `OverBudget` |
| Pay a wallet the owner never approved (prompt injection) | `MerchantNotAllowed` |
| Push the owner past the 80% credit line | `ExceedsCreditLine` |
| Keep spending after the owner revokes | `MandateRevoked` |
| Spend after the mandate expires | `MandateExpired` |
| Raise its own limits | `NotMandateOwner` |
| Revoke or un-revoke anything | `NotMandateOwner` |
| Touch the owner's collateral | rejected (account constraint) |

Every error has a plain-English message that the agent reads back to the owner.

## Why Solana

- **Sub-second settlement:** the merchant is paid while the agent is still in checkout.
- **Fractions of a cent per transaction:** micro-purchases by agents make economic sense.
- **On-chain rules agents cannot bypass:** the mandate is enforced by the program, not by a prompt or an API key the agent could leak.

## Program

- Program ID (devnet): `HwMQv76mcuPCMmoW3APdn3ceqikHWoWRq1YVy5n3PurH`
- Explorer: https://explorer.solana.com/address/HwMQv76mcuPCMmoW3APdn3ceqikHWoWRq1YVy5n3PurH?cluster=devnet
- **Live on devnet** (deployed 2026-11-08). A real run of `./demo.sh`:
  - [Agent buys a 40 USDC print, merchant paid up front](https://explorer.solana.com/tx/41crLpKZLrcwe2Rp3YWYB8kZ7AiJv449pxa7YAovLc8fEAiGiotcThJJyknQ7b3X6EvcbxJKsViyf4MR9229MsC6?cluster=devnet)
  - [Owner writes the mandate](https://explorer.solana.com/tx/2JRX7r4JguokfkrZeuA2WxaS4JX2wpFmP5AWntJ361dLgtvzzhq4mSZzpNrAnNc22bQFp7vWE44ZZVrH7XjbFpFw?cluster=devnet)
  - [Owner revokes the agent in one transaction](https://explorer.solana.com/tx/45QDuFsKiNd7ph8WAgJ7E74rSZVQw2cpf8zhd2idzFZwhZozawVo12dpg7vZN497Bv3TCSAKs7HLgBK88HRqFWAy?cluster=devnet)
  - [Owner repays; trust record goes up](https://explorer.solana.com/tx/29M9cj5x2tJWdTySxq9mEF2RYoz4aiREYeXCUrMGWcdXjwnrcodS7mDRc4Qt9Lhs8MwQGnZ4d8SUtNWZ1wGBJEvH?cluster=devnet)
  - The over-cap, prompt-injection and post-revoke attempts were all rejected by the program before any USDC moved, so they leave no successful transaction.
- Anchor 0.32.1. Checked math everywhere, `has_one` and signer constraints on every owner action, PDA seed validation on every account, pool initialization gated on the program's upgrade authority.

| Instruction | Signer | What it does |
|---|---|---|
| `init_pool` | deployer only | Creates the pool, the mock USDC mint, and seeds liquidity |
| `faucet` | anyone | Up to 1,000 mock USDC per call (devnet demo only) |
| `deposit_collateral` / `withdraw_collateral` | owner | Collateral in; out only while debt stays within 80% LTV |
| `create_mandate` / `update_mandate` | owner | The agent's job description |
| `revoke_mandate` | owner | The big red button |
| `agent_purchase` | **agent only** | Checks every rule, pool pays merchant, records the debt |
| `repay` | owner | Repays the pool; full repayment raises the trust record |

## Run it

Requirements: Rust, Solana CLI, Anchor 0.32.1, Node 22.12+.

```bash
npm install
anchor build && anchor test          # 18 tests: happy path plus NotUpgradeAuthority, InvalidMandate, OverPurchaseCap, MerchantNotAllowed, OverBudget, NotMandateAgent, NotMandateOwner, ConstraintSeeds, ExceedsCreditLine, MandateRevoked, MandateExpired, OverRepay, AlreadyRepaid

# Demo on devnet (needs a funded .keys/deployer.json; keys are gitignored)
./demo.sh                            # hardcoded requests, no API key needed
ANTHROPIC_API_KEY=... ./demo.sh --claude   # Claude parses each request

# Talk to the agent directly after a demo run
npm run agent -- "buy the \$40 print from IBG Shop"

# Dashboard
cd app && npm install && npm run dev  # http://localhost:3100
```

Run everything locally instead of devnet: start `solana-test-validator` with the program loaded, then prefix commands with `RPC_URL=http://127.0.0.1:8899` (dashboard: `NEXT_PUBLIC_RPC_URL`).

## The agent

`agent/agent.ts` holds **only its own keypair**. It never loads the owner's key.

1. Takes a plain-English request: "buy the $40 print from IBG Shop".
2. Claude (`claude-opus-5-5`, key from `ANTHROPIC_API_KEY` only) turns it into `{ merchant, amount, reason }`. Without a key, a local parser does the same for the demo.
3. Prints a preview: "Agent will spend 40 USDC at IBG Shop. Mandate remaining after: 20 USDC. Credit line used: 40%."
4. Sends `agent_purchase`. If the chain says no, it explains why in plain English.

The model can be fooled. The mandate cannot.

## Long Tail entry: CoinGecko price guard (built from Dec 1, 2026)

This is a separate addition for the CoinGecko × Superteam Long Tail hackathon, AI Agents track. The new work is the agent-side quote check, owner policy, decision log, fixture tests and devnet demo. The original RelicPay Agents prototype and its deployed program are prior work. See the [original entry commits](https://github.com/walthova/relicpay-agents/compare/eed2e80...devin/1797042975-coingecko-price-guard) and the [keyless GeckoTerminal follow-up](https://github.com/walthova/relicpay-agents/compare/75fec17...devin/1797296123-geckoterminal-keyless).

### How CoinGecko API is used

- Without a key, the guard first calls [GeckoTerminal](https://www.geckoterminal.com/), CoinGecko's public on-chain API, at `https://api.geckoterminal.com/api/v2/simple/networks/solana/token_price/{mint}` and reads `data.attributes.token_prices[mint]`. When the response has no source timestamp, the guard checks trades in the top three pools by 24-hour USD volume (`h24_volume_usd_desc`) and the top three by volume and liquidity (`h24_volume_usd_liquidity_desc`), querying shared pools once. It uses the newest `block_timestamp` from a non-anomalous trade matching the mint and exact USD price.
- If GeckoTerminal is unavailable, stale, or cannot verify the price, the guard can fall back to CoinGecko [Simple Price](https://docs.coingecko.com/reference/simple-price) for allowlisted mints (wrapped SOL → `solana`, JUP → `jupiter-exchange-solana`). It requests `vs_currencies=usd&include_last_updated_at=true` and checks the ID's own `last_updated_at` against the same freshness policy. Neither non-allowlisted mints nor quotes outside the deviation limit get this fallback.
- With a key, the guard instead calls [Onchain Simple Token Price](https://docs.coingecko.com/reference/onchain-simple-price), `/api/v3/onchain/simple/networks/solana/token_price/{mint}`. It reads `data.attributes.token_prices[mint]` (USD) and `data.attributes.last_trade_timestamp[mint]` (Unix seconds). Demo keys use `x-cg-demo-api-key` on `api.coingecko.com`; Pro keys use `x-cg-pro-api-key` on `pro-api.coingecko.com`. The keyed path remains fixture-tested only and does not fall back on errors.
- No local price cache: every check requests a new observation. CoinGecko can return cached market data, so the guard rejects missing, invalid, future-dated or stale source timestamps; receipt time alone never establishes freshness. The owner sets `maxPriceAgeSec` and `maxDeviationBps` in [`agent/config.json`](agent/config.json).
- All payment amounts are mock USDC on devnet. Fair value is token quantity × token USD price, treating mock USDC as USD-denominated. The deviation check is two-sided: it refuses quotes that look too cheap as well as too expensive whenever the gap exceeds the owner's limit in basis points. Missing data and request errors also stop the purchase before a transaction is built. USDC quotes log `USDC quote, no price check`. Price data by [CoinGecko](https://www.coingecko.com/) and [GeckoTerminal](https://www.geckoterminal.com/), a CoinGecko product.
- One JSON object per agent decision goes to `logs/price-guard.jsonl`: quote/payment inputs and policy, endpoint actually used, timestamp source if separate, raw price, market and receipt timestamps, why the primary was skipped if fallback was used, outcome and signature if the purchase succeeded. The [sample log](logs/price-guard.sample.jsonl) is from the live run below and contains no keys.

### How Solana is used

The demo reuses the deployed program [`HwMQv76mcuPCMmoW3APdn3ceqikHWoWRq1YVy5n3PurH`](https://explorer.solana.com/address/HwMQv76mcuPCMmoW3APdn3ceqikHWoWRq1YVy5n3PurH?cluster=devnet); no program changes or redeploy. The owner creates a mandate PDA derived from `["mandate", owner, agent]`. Only the agent's own scoped keypair signs the purchase; it never receives the owner's signing key. The price guard is an **off-chain, agent-side policy check**, not on-chain enforcement. The mandate still enforces the spending caps, approved merchants, expiry and revocation.

In the Dec 15 keyless demo, GeckoTerminal returned HTTP 429 for both SOL checks. [CoinGecko Simple Price](https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd&include_last_updated_at=true) priced both decisions using its own observation at `2026-12-15T01:01:18Z`. Case (a) paid 5.576 mock USDC and was confirmed on devnet: [`25hJTeoA92chL6uKA4tTaZFcLb4N8ZX61outLij6xDxm1Swf44UAZbmBRRqmLVCHM1ALwzLNhZukyv33ugbDrUHo`](https://explorer.solana.com/tx/25hJTeoA92chL6uKA4tTaZFcLb4N8ZX61outLij6xDxm1Swf44UAZbmBRRqmLVCHM1ALwzLNhZukyv33ugbDrUHo?cluster=devnet). Case (b) refused 11.152 mock USDC (10,000 bps above fair value); case (c) refused a simulated bad mint before requesting market data. Neither case sent a purchase transaction. The screenshots and sample log come from this run. Price data by [CoinGecko](https://www.coingecko.com/).

### Run the Long Tail demo

Use Node 22.12+ and run from the repository root:

```bash
npm ci
npm test -- price-guard.ts agent.ts

# Optional: set a key to use CoinGecko's authenticated onchain endpoint instead of GeckoTerminal.
cp .env.example .env
# Edit .env locally, then load it into your shell:
set -a; . ./.env; set +a

# (b) inflated and (c) missing data: no wallet or fees needed.
npm run longtail-demo -- --refusals-only

# All three cases: supply a fee-payer keypair funded with at least 0.021 devnet SOL.
# The path may point outside the repo; never commit a keypair.
LONGTAIL_FUNDER=/path/to/devnet-keypair.json npm run longtail-demo
```

The script runs (b) and (c) before (a) so the refusal cases can run without a funded wallet. It derives the fair and inflated USDC requests from live market data, then checks each quoted payment independently. Case (c) simulates unavailable market data by supplying a malformed Solana mint, which the guard refuses before calling any provider. Case (a) uses fresh, separate owner and agent wallets and obtains collateral from the mock USDC faucet. The script requires devnet even if `RPC_URL` is overridden.

For an existing mandate, pass the merchant's structured token quote directly to `npm run agent -- --quote-file /path/to/quote.json` with `OWNER` and `AGENT_KEY` set. The JSON fields are `merchant`, `reason`, `quoteToken` (Solana mint), `quoteAmount` (token units), and `amount` (requested USDC). The original natural-language mode is for USDC-denominated requests, not a market data source.

#### Captured devnet output from the Dec 15 live run

![Fair quote accepted and purchase confirmed on devnet; price data by CoinGecko](docs/longtail-fair.png)

![Inflated quote refused before transaction construction; price data by CoinGecko](docs/longtail-inflated.png)

![Simulated bad-mint quote refused before any price request or purchase](docs/longtail-missing-data.png)

[RelicPay](https://relicpay.app) · [RelicPay v2 (prior work)](https://github.com/walthova/relicpay-v2)

## Tracks

MLH Solana Hackathon: **AI Track**, **DeFi Track**, Top 3 Overall.

## Built during the hackathon

This repo, the `relicpay_agents` program, agent, dashboard, and demo were built during the hackathon. It builds on ideas from [RelicPay v2](https://github.com/walthova/relicpay-v2), our earlier self-custody credit wallet and decentralized BNPL protocol on Solana (prior work, separate repo).

## Status and limits

Devnet only, mock USDC, not audited. Not built yet: interest and repayment schedules, liquidation, agent identity (KYA / ERC-8004), x402 integration. An independent audit comes before any mainnet use.
