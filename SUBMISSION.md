# MLH Solana Hackathon submission

**Status (2026-11-09):** not submitted. The MLH Solana Hackathon closed submissions at 1:00 PM ET on 2026-11-08; the attempt at 1:12 PM ET was refused. The project exists on Walter's MLH profile as "RelicPay Agents" (unattached to any event) and can be reused for a later event or a late-submission request. This text doubles as the base for grant and hackathon applications.

**Project name:** RelicPay Agents

**Tagline:** AI agents that buy now, pay later on your behalf, inside on-chain rules they cannot bypass.

**Tracks:** AI Track, DeFi Track

**Repo:** https://github.com/walthova/relicpay-agents

**Program (live on devnet):** `HwMQv76mcuPCMmoW3APdn3ceqikHWoWRq1YVy5n3PurH` (https://explorer.solana.com/address/HwMQv76mcuPCMmoW3APdn3ceqikHWoWRq1YVy5n3PurH?cluster=devnet)

## What it does

Give your AI agent a company card with a written job description. The owner deposits mock USDC collateral, and the prototype sets a credit line from an LTV constant in code. They write a mandate for their agent on-chain: a total budget, a per-purchase cap, up to five approved merchants, and an expiry. The agent signs purchases with its own scoped key. The program checks every rule, a liquidity pool pays the merchant up front, and the owner repays over time. Every full repayment raises the owner's on-chain trust record. The owner can revoke; new draws are refused. A purchase that already succeeded stays settled, and the owner's debt remains until repaid.

## The problem

AI agents are becoming buyers, paying in stablecoins over rails like x402. Today an agent either holds a wallet full of money, where one prompt injection empties it, or it cannot pay at all. Almost nobody offers agents credit.

## How we built it

- Anchor 0.32.1 program on Solana devnet: CreditVault, Pool, Mandate, and Agreement PDAs. Checked math, `has_one` and signer constraints, PDA seed validation, and plain-English custom errors.
- 18 Anchor tests: the happy path plus NotUpgradeAuthority, InvalidMandate, OverPurchaseCap, MerchantNotAllowed, OverBudget, NotMandateAgent, NotMandateOwner (the agent trying to raise its own limits or revoke its own mandate), ConstraintSeeds, ExceedsCreditLine, MandateRevoked, MandateExpired, OverRepay, and AlreadyRepaid.
- A TypeScript agent that holds only its own key. Claude parses a plain-English request into `{merchant, amount, reason}`, the agent previews the spend, sends it, and explains any on-chain rejection in plain English.
- A Next.js dashboard with Solana wallet adapter: deposit collateral, write a mandate, watch a live feed of agent purchases, revoke the agent, and repay.

## Demo highlights

The agent buys a 40 mock USDC print and the merchant is paid in the same transaction. The agent then tries a 50 mock USDC item and is blocked (over the cap). It falls for a prompt injection and tries to pay an unknown wallet, and is blocked (merchant not approved). The owner revokes it, and its next purchase is blocked. The owner repays, and the trust record goes up.

**The model can be fooled. The mandate cannot.**

## Why Solana

Sub-second settlement, fractions of a cent per transaction, and rules enforced by a program the agent cannot bypass.

## Challenges

Designing the agent's authority so it can spend but never move collateral, change its own limits, or undo a revoke, and proving each of those in tests.

## What's next

x402 integration, agent identity (KYA or ERC-8004), repayment schedules and interest, liquidation, and an independent audit before mainnet.

## Built during the hackathon

Everything in this repo was built during the hackathon. It builds on our earlier RelicPay v2 protocol (https://github.com/walthova/relicpay-v2) as prior context.

Devnet only, mock USDC, not audited.
