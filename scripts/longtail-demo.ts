import BN from "bn.js";
import {
  Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction,
} from "@solana/web3.js";
import { act, Intent } from "../agent/agent";
import config from "../agent/config.json";
import { priceAttribution, priceGuard, SOL_MINT } from "../agent/priceGuard";
import {
  COLLATERAL, MERCHANTS, MINT, POOL, PROGRAM_ID, USDC, ata, connection, loadKeypair,
  mandateOf, programFor, requireDevnet, vaultOf,
} from "../client/relic";

const merchant = "IBG Shop";
const quote = { quoteToken: SOL_MINT, quoteAmount: 0.1 };
const rpcOptions = { commitment: "confirmed", preflightCommitment: "confirmed" } as const;
const printGuard: typeof console.log = (line) => {
  if (!line.startsWith("  Preview:") && !line.startsWith("  APPROVED on-chain.") &&
      !line.startsWith("  https://explorer.solana.com/")) console.log(line);
};

async function liveReference() {
  const reference = await priceGuard({ ...quote, usdcAmount: 1, policy: config.pricePolicy });
  if (!reference.allow && reference.reason !== "CoinGecko price gap exceeds owner policy")
    throw new Error(`Cannot prepare live quote: ${reference.reason} (endpoint: ${reference.endpoint ?? "none"})`);
  return reference;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--refusals-only"))
    throw new Error("Usage: npm run longtail-demo -- [--refusals-only]");
  await requireDevnet();
  console.log("RelicPay Agents prototype | Solana devnet | mock USDC");

  const owner = Keypair.generate();
  const agent = Keypair.generate();
  const run = (intent: Intent) => act(agent, owner.publicKey, intent, printGuard);
  const reference = await liveReference();
  const inflated = Math.round(reference.fairUsdc * 2 * 1_000_000) / 1_000_000;
  console.log("\n(b) Inflated token quote");
  console.log(`  Requested USDC: ${inflated} (twice the live reference; ${priceAttribution(reference.endpoint)})`);
  const b = await run({ ...quote, merchant, amount: inflated, reason: "Inflated SOL quote" });
  if (b.code !== "PriceGuardRefused" || b.message !== "CoinGecko price gap exceeds owner policy" || b.sig)
    throw new Error("(b) did not refuse for the expected price gap");

  console.log("\n(c) Missing data: use the devnet program address as an unpriced mint");
  const c = await run({
    ...quote, quoteToken: PROGRAM_ID.toBase58(), merchant, amount: inflated, reason: "Unpriced token quote",
  });
  if (c.code !== "PriceGuardRefused" || !c.message?.startsWith("Missing") || c.sig)
    throw new Error("(c) did not refuse for missing price data");

  if (args.includes("--refusals-only")) return;

  console.log("\n(a) Fair token quote");
  if (!(await connection.getAccountInfo(POOL))) throw new Error("The deployed devnet pool was not found");
  const funder = loadKeypair(process.env.LONGTAIL_FUNDER ?? "deployer.json");
  const lamports = Math.round(0.01 * LAMPORTS_PER_SOL);
  if (await connection.getBalance(funder.publicKey) < 2 * lamports + 5_000)
    throw new Error(`Fund devnet fee payer ${funder.publicKey.toBase58()} with at least 0.021 devnet SOL`);
  await sendAndConfirmTransaction(connection, new Transaction().add(
    SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: owner.publicKey, lamports }),
    SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: agent.publicKey, lamports }),
  ), [funder], rpcOptions);

  const ownerProgram = programFor(owner);
  const ownerUsdc = ata(owner.publicKey);
  const mandate = mandateOf(owner.publicKey, agent.publicKey);
  await ownerProgram.methods.faucet(USDC(125)).accountsPartial({
    user: owner.publicKey, pool: POOL, mint: MINT, userUsdc: ownerUsdc,
  }).rpc(rpcOptions);
  await ownerProgram.methods.depositCollateral(USDC(125)).accountsPartial({
    owner: owner.publicKey, vault: vaultOf(owner.publicKey), pool: POOL, ownerUsdc, collateral: COLLATERAL,
  }).rpc(rpcOptions);
  await ownerProgram.methods.createMandate({
    budget: USDC(60),
    perPurchaseCap: USDC(40),
    expiresAt: new BN(Math.floor(Date.now() / 1000) + 3600),
    allowedMerchants: [MERCHANTS[merchant]],
  }).accountsPartial({ owner: owner.publicKey, vault: vaultOf(owner.publicKey), agent: agent.publicKey, mandate })
    .rpc(rpcOptions);
  console.log(`  Mandate PDA: ${mandate.toBase58()} | scoped agent: ${agent.publicKey.toBase58()}`);
  const freshReference = await liveReference();
  const fair = Math.round(freshReference.fairUsdc * 1_000_000) / 1_000_000;
  console.log(`  Requested USDC: ${fair} (live reference; ${priceAttribution(freshReference.endpoint)})`);
  const a = await run({ ...quote, merchant, amount: fair, reason: "Fair SOL quote" });
  if (!a.ok || !a.sig) throw new Error(`(a) did not purchase: ${a.message ?? a.code}`);
  console.log(`  Devnet transaction signature: ${a.sig}`);
  console.log(`  https://explorer.solana.com/tx/${a.sig}?cluster=devnet`);
}

main().catch((err) => {
  console.error(`Long Tail demo failed: ${err.message}`);
  process.exitCode = 1;
});
