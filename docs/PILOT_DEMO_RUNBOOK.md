# RelicPay Agents devnet pilot

**Scope:** standalone, unaudited Agents prototype; Solana devnet, mock USDC, dedicated test wallets only. No deployment, upgrade, mainnet, or real funds. Do not start a live rehearsal without the operator's go-ahead.

## Operator script

1. From the repo root on Node 22.12+, run `npm ci`, then `./demo.sh --preflight`. Public devnet RPC is the default; for a private endpoint inject `SOLANA_DEVNET_RPC_URL` in the shell without echoing it (`RPC_URL`, if set, takes precedence). Preflight verifies the devnet genesis, executable program, initialized pool and mock mint; it does not load keys or send transactions. Stop and use the replay if anything fails.
2. For an approved live rehearsal, use a standalone fee-payer keypair funded with at least **0.101 devnet SOL**. Do not use an upgrade-authority, personal wallet, or the standard Solana key directory. Run:

   ```sh
   DEMO_PAYER_KEYPAIR=/absolute/path/to/dedicated-devnet-keypair.json ./demo.sh
   ```

   Use the default scripted requests: no Claude API key or external quotes needed. The payer sends 0.05 devnet SOL each to a fresh owner and agent. No deployment or pool initialization is attempted.
3. Narrate: **125 mock USDC collateral → 100 mock USDC prototype line**. The owner sets a **60** budget, **40** per purchase, **IBG Shop only**, expiring in **24 hours**. The separate agent key buys a 40 mock USDC print; the pool pays the merchant up front and the owner now owes 40. Show `OverPurchaseCap` (50), `MerchantNotAllowed` (unknown wallet), then owner revoke and `MandateRevoked` (retry). Finally the owner repays 40: zero debt, one full repayment. Revoke blocks new draws; it does not unwind a settled purchase.
4. Success means exit 0 and the exact finalized merchant payout, refusal codes, revoked mandate and zero debt checks all passed. Only then does the runner replace `app/src/lib/demo-run.json`. Keep experimental refreshes out of Git unless reviewed. If a run fails, stop, note the last successful signature (earlier transactions may already be finalized), and switch to the replay. Do not present a partial run as evidence.
5. **Wallet-free fallback:** `npm --prefix app ci && npm --prefix app run dev`; open [localhost:3100/story](http://localhost:3100/story), then click **Play**. This is a verified historical devnet replay, not a live purchase. Run it locally; do not publish this app until the dependency audit gate is cleared.

The runner requires the devnet genesis before accessing a payer, checks program/pool ownership and mint configuration, omits private RPC URLs from console output and uses standard devnet Explorer links. Use only mock USDC and devnet SOL.

## Verified devnet evidence

Read-only account check at finalized slot `539606469`. Devnet genesis: `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`.

| Evidence | Verified result |
|---|---|
| [Agents program](https://explorer.solana.com/address/HwMQv76mcuPCMmoW3APdn3ceqikHWoWRq1YVy5n3PurH?cluster=devnet) | Executable prototype |
| [Pool](https://explorer.solana.com/address/GDrEsGycJnNS91sRjmwQYVRLBXEGJpbBVAzmm9BRSQ3M?cluster=devnet) | Initialized; 999,988.672 mock USDC liquidity at the check, not a live balance |
| [Mock USDC mint](https://explorer.solana.com/address/GHAkZMHAWJ4fL3Le6EtWa7LYiL7hNGATXEzmBBTv7Brb?cluster=devnet) | Prototype SPL mint, 6 decimals; not real USDC |
| [Collateral deposit](https://explorer.solana.com/tx/65MTY78NTFagzwqjhciNe84XksnoUaSdPEPC8kkKstEQx62RR6y1j2NTENfwKNEkXW7duNQVz2nrg7wmg4j3MURB?cluster=devnet) | Finalized |
| [Mandate](https://explorer.solana.com/tx/EhyT8JgLuYSkJwEHZNHibyH5DNDEznbR1RFJeMH7aGnqJ4i6rdpE58pVpFgPkSYTcqg5Lj9uAM5hPDkk1gdR6Vb?cluster=devnet) | Finalized |
| [Purchase](https://explorer.solana.com/tx/qAL8YryWyYgZZyjjKGk6muSC6kWuDSFhE3wmDEtUMSRsJWppow5wvqZhu9oHV4UUBg8pw9rMqj5nvqLCCdPzYxt?cluster=devnet) | Finalized; merchant balance 200 → 240 mock USDC |
| [Revoke](https://explorer.solana.com/tx/2qHmoF4HSLuSDfghW5TQh7Mt26YkmMX2ZyXnWkpgSQW6mWHNu2eqAE6jD1ZdCkzVM2jyG1aqduHRNeMUcEPgstK7?cluster=devnet) | Finalized; mandate revoked |
| [Repay](https://explorer.solana.com/tx/4Uan1Z9Kq1M5vBaFoMTgnuAhtB7mgw3HiKWE3u98RV5T8Xo2nHrUUU4eZvTjGorJrGwYkewoFrGRFDZTnYpQgicm?cluster=devnet) | Finalized; zero outstanding owner debt, one full repayment |
| Test and build verification | Baseline: Agents prototype Anchor suite 35 passing (18 on-chain cases + 17 fixtures), v2-localnet backend suite 24 passing; both repos' Next.js production builds passed. The refusal verdicts are captured preflight errors and local test cases, not finalized transaction links. |

## What to pitch, and what still blocks a pilot

- **Claim:** on devnet, an owner-scoped agent can draw mock credit, pay a test merchant up front, and be stopped by on-chain mandate checks. The owner can revoke new draws and repay existing debt. The credit ratio is a prototype constant, not a product term; a repayment counter does not prove underwriting or better terms.
- **Do not claim:** a live merchant integration, actual delivery, live x402 settlement, audited security, mainnet, or real USDC. `relicpay-v2` is not deployed to devnet; its credit integration is localnet-only and its wallet-free dashboard is simulated.
- **Before going wider:** get an operator-approved rehearsal with throwaway assets; resolve or triage the critical `next` production dependency audit finding before public hosting. Independent security audit and operational controls are required before mainnet; live x402 and merchant integration remain separate work.
