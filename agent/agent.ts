// The AI agent. Holds ONLY its own scoped keypair, never the owner's key.
//
//   npm run agent -- "buy the $40 print from IBG Shop"
//
// With ANTHROPIC_API_KEY set, Claude turns the request into
// { merchant, amount, reason }. Without it, a simple local parser is used, so
// the demo never depends on an API key. Either way the program on-chain has
// the final say: the agent can only ask, the mandate decides.

import Anthropic from "@anthropic-ai/sdk";
import BN from "bn.js";
import fs from "fs";
import path from "path";
import { randomBytes } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  MERCHANTS,
  MINT,
  POOL,
  LIQUIDITY,
  USDC,
  agreementOf,
  ata,
  explainError,
  explorerTx,
  fmt,
  loadKeypair,
  mandateOf,
  merchantName,
  programFor,
  requireDevnet,
  status,
  vaultOf,
} from "../client/relic";
import { CreditState, drawCredit, explainV2Error, readCreditState, V2ClientOptions } from "../client/v2";
import config from "./config.json";
import { priceAttribution, priceGuard } from "./priceGuard";

export type Intent = {
  merchant: string;
  amount: number;
  reason: string;
  quoteToken?: string;
  quoteAmount?: number;
};

const INTENT_TOOL = {
  name: "record_purchase_intent",
  description:
    "Record the single purchase the user is asking for. merchant is the shop name exactly as listed, " +
    "or a raw Solana address if the request names one.",
  input_schema: {
    type: "object" as const,
    properties: {
      merchant: { type: "string", description: `One of: ${Object.keys(MERCHANTS).join(", ")}, or a Solana address` },
      amount: { type: "number", description: "Price in USDC" },
      reason: { type: "string", description: "What is being bought, under 60 characters" },
    },
    required: ["merchant", "amount", "reason"],
  },
};

/** Claude parses the request; falls back to a local parser without a key. */
export async function parseIntent(request: string): Promise<Intent> {
  if (!process.env.ANTHROPIC_API_KEY) return localParse(request);
  const client = new Anthropic();
  const msg = await client.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 1024,
    system:
      "You turn a shopping request into one purchase intent for a payments agent. " +
      "Extract what the text says; do not invent a merchant or amount.",
    tools: [INTENT_TOOL],
    tool_choice: { type: "tool", name: INTENT_TOOL.name },
    messages: [{ role: "user", content: request }],
  });
  const block = msg.content.find((b) => b.type === "tool_use");
  if (!block || block.type !== "tool_use") throw new Error("Claude did not return a purchase intent");
  const input = block.input as Intent;
  return { merchant: String(input.merchant), amount: Number(input.amount), reason: String(input.reason).slice(0, 60) };
}

function localParse(request: string): Intent {
  const amount = Number(request.match(/\$?\s*(\d+(?:\.\d+)?)/)?.[1] ?? NaN);
  const address = request.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/)?.[0];
  const named = Object.keys(MERCHANTS).find((n) => request.toLowerCase().includes(n.toLowerCase()));
  const merchant = address ?? named;
  if (!merchant || !Number.isFinite(amount)) throw new Error(`Could not understand: "${request}"`);
  return { merchant, amount, reason: request.replace(/\s+/g, " ").slice(0, 60) };
}

function resolveMerchant(m: string): PublicKey {
  const named = Object.entries(MERCHANTS).find(([n]) => n.toLowerCase() === m.toLowerCase());
  return named ? named[1] : new PublicKey(m);
}

export type ActResult = { ok: boolean; sig?: string; code?: string; message?: string };
export type Backend = "prototype" | "v2-localnet";
export type ActOptions = { backend?: Backend; v2?: V2ClientOptions };

export async function act(
  agent: Keypair, owner: PublicKey, intent: Intent, log = console.log, options: ActOptions = {},
): Promise<ActResult> {
  const backend = options.backend ?? process.env.RELICPAY_BACKEND ?? config.backend;
  if (backend !== "prototype" && backend !== "v2-localnet") {
    const message = "Choose the prototype or v2-localnet backend.";
    log(`  REFUSED: ${message} No purchase transaction sent.`);
    return { ok: false, code: "InvalidBackend", message };
  }
  const usdcQuote = (intent.quoteToken === undefined && intent.quoteAmount === undefined) ||
    (backend === "prototype" && intent.quoteToken === MINT.toBase58());
  const policy = config.pricePolicy;
  const usdcAmount = Math.round(intent.amount * 1_000_000) / 1_000_000;
  const check = usdcQuote ? null : await priceGuard({
    quoteToken: intent.quoteToken,
    quoteAmount: intent.quoteAmount,
    usdcAmount,
    policy,
  });
  const logDir = path.join(__dirname, "..", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const fd = fs.openSync(path.join(logDir, "price-guard.jsonl"), "a", 0o600);
  let result: ActResult;

  try {
    if (backend === "v2-localnet") log("Backend: v2-localnet");
    if (!check) {
      log("USDC quote, no price check");
    } else {
      log(priceAttribution(check.endpoint));
      log(`  CoinGecko price: ${check.rawPriceUsd ?? "unavailable"} USD | fair USDC: ${check.fairUsdc?.toFixed(6) ?? "unavailable"} | deviation: ${check.deviationBps?.toFixed(2) ?? "unavailable"} bps`);
      log(`  Endpoint: ${check.endpoint ?? "none"} | market timestamp: ${check.priceUpdatedAt ?? "unavailable"}`);
      if (check.timestampEndpoint) log(`  Timestamp source: ${check.timestampEndpoint}`);
      if (check.primarySkippedReason)
        log(`  Primary skipped: ${check.primaryEndpoint} — ${check.primarySkippedReason}`);
      if (!check.allow) {
        log(`  REFUSED by agent-side price policy: ${check.reason}. No purchase transaction sent.`);
        result = { ok: false, code: "PriceGuardRefused", message: check.reason };
        return result;
      }
      if (backend === "prototype") await requireDevnet();
      log("  ALLOWED by agent-side price policy; on-chain mandate checks still apply.");
    }
    result = await submitPurchase(backend, agent, owner, intent, log, options.v2);
    return result;
  } finally {
    try {
      fs.appendFileSync(fd, JSON.stringify({
        recordedAt: new Date().toISOString(),
        inputs: {
          owner: owner.toBase58(), agent: agent.publicKey.toBase58(), merchant: intent.merchant,
          quoteMint: intent.quoteToken ?? (backend === "prototype" && usdcQuote ? MINT.toBase58() : null), quoteAmount: intent.quoteAmount ?? null,
          usdcAmount, policy,
        },
        ...(check ?? { endpoint: null, rawPriceUsd: null, fetchedAt: null, priceUpdatedAt: null }),
        attribution: check ? priceAttribution(check.endpoint) : null,
        decision: check ? (check.allow ? "allow" : "refuse") : "skip",
        txSignature: result?.sig ?? null,
      }) + "\n");
    } catch (err) {
      if (!result?.sig) throw err;
      console.warn(`Warning: could not append the price guard decision for confirmed purchase ${result.sig}.`);
    } finally {
      try {
        fs.closeSync(fd);
      } catch (err) {
        if (!result?.sig) throw err;
        console.warn(`Warning: could not close the price guard decision log for confirmed purchase ${result.sig}.`);
      }
    }
  }
}

async function submitPurchase(
  backend: Backend, agent: Keypair, owner: PublicKey, intent: Intent, log: typeof console.log, v2?: V2ClientOptions,
): Promise<ActResult> {
  if (backend === "v2-localnet") return submitV2Purchase(agent, owner, intent, log, v2);

  const merchant = resolveMerchant(intent.merchant);
  const { mandate, line, debt } = await status(owner, agent.publicKey);
  if (!mandate) {
    log("  No mandate exists for this agent. The owner has not given it permission to spend.");
    return { ok: false, code: "NoMandate" };
  }
  const amount = USDC(intent.amount);
  const remainingAfter = Number(mandate.budget.sub(mandate.spent).sub(amount).toString());
  const usedAfter = line > 0 ? Math.round(((debt + Number(amount.toString())) / line) * 100) : 0;
  const previewReason = stripVTControlCharacters(intent.reason).replace(/[\p{Cc}\p{Cf}]/gu, "");
  log(
    `  Preview: agent will spend ${intent.amount} USDC at ${merchantName(merchant)} for "${previewReason}".\n` +
      `           Mandate remaining after: ${fmt(Math.max(remainingAfter, 0))} USDC. ` +
      `Credit line used after: ${usedAfter}%.`
  );

  try {
    const sig = await programFor(agent)
      .methods.agentPurchase(amount, intent.reason)
      .accountsPartial({
        agent: agent.publicKey,
        mandate: mandateOf(owner, agent.publicKey),
        vault: vaultOf(owner),
        pool: POOL,
        mint: MINT,
        liquidity: LIQUIDITY,
        merchant,
        merchantUsdc: ata(merchant),
        agreement: agreementOf(mandateOf(owner, agent.publicKey), mandate.purchases),
      })
      .rpc({ preflightCommitment: "confirmed" });
    log(`  APPROVED on-chain. ${merchantName(merchant)} paid ${intent.amount} USDC up front by the pool.`);
    log(`  ${explorerTx(sig)}`);
    return { ok: true, sig };
  } catch (err) {
    const { code, message } = explainError(err);
    log(`  BLOCKED on-chain (${code}): ${message}`);
    return { ok: false, code, message };
  }
}

const V2_INSTALLMENT_COUNT = 3;
const V2_INTERVAL_DAYS = 30;

function formatV2Usdc(amount: BN): string {
  const digits = amount.toString().padStart(7, "0");
  const fraction = digits.slice(-6).replace(/0+$/, "");
  return fraction ? `${digits.slice(0, -6)}.${fraction}` : digits.slice(0, -6);
}

async function submitV2Purchase(
  agent: Keypair, owner: PublicKey, intent: Intent, log: typeof console.log, options?: V2ClientOptions,
): Promise<ActResult> {
  const refuse = (code: string, message: string): ActResult => {
    log(`  REFUSED before v2 draw (${code}): ${message} No purchase transaction sent.`);
    return { ok: false, code, message };
  };
  const baseUnits = Math.round(intent.amount * 1_000_000);
  if (!Number.isSafeInteger(baseUnits) || baseUnits <= 0) {
    return refuse("InvalidAmount", "The purchase amount must round to positive USDC base units within the supported range.");
  }
  let merchant: PublicKey;
  try {
    merchant = resolveMerchant(intent.merchant);
  } catch {
    return refuse("InvalidMerchant", "Use a known merchant name or a valid Solana address.");
  }
  const principal = new BN(baseUnits);
  let state: CreditState;
  try {
    state = await readCreditState(owner, options);
  } catch (err) {
    const { code, message } = explainV2Error(err);
    return refuse(code, `Could not read v2 credit state. ${message}`);
  }
  log(`  Credit pre-flight: collateral ${formatV2Usdc(state.collateral)} USDC | limit ${formatV2Usdc(state.creditLimit)} USDC | ` +
    `outstanding debt ${formatV2Usdc(state.outstandingDebt)} USDC | available ${formatV2Usdc(state.availableCredit)} USDC | ` +
    `paused: ${state.paused ? "yes" : "no"} | frozen: ${state.frozen ? "yes" : "no"}`);
  if (state.paused) return refuse("CreditPaused", "New credit draws are paused.");
  if (state.frozen) return refuse("CreditLineFrozen", "This credit line is frozen.");
  if (principal.gt(state.availableCredit)) return refuse("ExceedsCreditLimit", "The purchase exceeds available credit.");

  const productId = randomBytes(16).toString("hex");
  const usdc = formatV2Usdc(principal);
  log(`  Preview: draw ${usdc} USDC for ${merchantName(merchant)}, payable in ${V2_INSTALLMENT_COUNT} installments every ${V2_INTERVAL_DAYS} days.`);
  log(`  Credit draw product ID: ${productId}`);
  let sig: string;
  try {
    sig = await drawCredit(agent, owner, merchant, principal, V2_INSTALLMENT_COUNT, new BN(V2_INTERVAL_DAYS * 86_400), productId, options);
  } catch (err) {
    const { code, message } = explainV2Error(err);
    log(`  BLOCKED v2 draw (${code}): ${message}`);
    return { ok: false, code, message };
  }
  log(`  APPROVED on-chain. ${merchantName(merchant)} paid ${usdc} USDC up front by the v2 lending vault.`);
  log(`  Localnet transaction signature: ${sig}`);
  return { ok: true, sig };
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const request = args.join(" ");
    if (!request) throw new Error('Usage: npm run agent -- "buy the $40 print from IBG Shop"');
    // The agent never loads the owner's secret key: only the owner's public
    // address, from OWNER or from the last demo run.
    const last = process.env.AGENT_KEY && process.env.OWNER ? null :
      JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".keys", "last-demo.json"), "utf8"));
    const agent = loadKeypair(process.env.AGENT_KEY ?? last.agentKeyFile);
    const owner = new PublicKey(process.env.OWNER ?? last.owner);
    console.log(`Agent ${agent.publicKey.toBase58()} acting for owner ${owner.toBase58()}`);
    let intent: Intent;
    if (args[0] === "--quote-file") {
      if (args.length !== 2) throw new Error("Usage: npm run agent -- --quote-file <merchant-quote.json>");
      intent = JSON.parse(fs.readFileSync(args[1], "utf8"));
      if (typeof intent?.merchant !== "string" || typeof intent?.reason !== "string" ||
          typeof intent?.quoteToken !== "string" || typeof intent?.quoteAmount !== "number" ||
          !Number.isFinite(intent.amount) || intent.amount <= 0)
        throw new Error("Expected a merchant quote with merchant, reason, quoteToken, quoteAmount and amount");
    } else {
      console.log(`Request: "${request}"`);
      intent = await parseIntent(request);
      console.log(`  Understood (${process.env.ANTHROPIC_API_KEY ? "Claude" : "local parser"}):`, intent);
    }
    const result = await act(agent, owner, intent);
    if (!result.ok) process.exitCode = 1;
  })().catch((e) => {
    console.error(e.message ?? e);
    process.exit(1);
  });
}
