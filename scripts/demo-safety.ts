import { BorshAccountsCoder, Idl } from "@coral-xyz/anchor";
import { TOKEN_PROGRAM_ID, unpackMint } from "@solana/spl-token";
import { Connection, PublicKey } from "@solana/web3.js";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import idl from "../idl/relicpay_agents.json";

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const DEMO_PROGRAM = new PublicKey("HwMQv76mcuPCMmoW3APdn3ceqikHWoWRq1YVy5n3PurH");
export const DEMO_POOL = new PublicKey("GDrEsGycJnNS91sRjmwQYVRLBXEGJpbBVAzmm9BRSQ3M");
export const DEMO_MINT = new PublicKey("GHAkZMHAWJ4fL3Le6EtWa7LYiL7hNGATXEzmBBTv7Brb");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const coder = new BorshAccountsCoder(idl as Idl);

export class DemoSafetyError extends Error {}

export async function verifyDevnet(rpc: Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfo">) {
  if (await rpc.getGenesisHash() !== DEVNET_GENESIS)
    throw new DemoSafetyError("RPC genesis is not Solana devnet.");

  const [program, pool, mint] = await rpc.getMultipleAccountsInfo([DEMO_PROGRAM, DEMO_POOL, DEMO_MINT], "finalized");
  if (!program?.executable || !program.owner.equals(LOADER))
    throw new DemoSafetyError("The deployed Agents program is missing or invalid.");
  if (!pool || !pool.owner.equals(DEMO_PROGRAM))
    throw new DemoSafetyError("The deployed Agents pool is missing or invalid.");
  try {
    if (!coder.decode("Pool", pool.data).mint.equals(DEMO_MINT))
      throw new Error("Unexpected mint");
  } catch {
    throw new DemoSafetyError("The Agents pool does not use the expected mock mint.");
  }
  try {
    const mock = unpackMint(DEMO_MINT, mint, TOKEN_PROGRAM_ID);
    if (!mock.isInitialized || mock.decimals !== 6 || !mock.mintAuthority?.equals(DEMO_POOL))
      throw new Error("Unexpected mint configuration");
  } catch {
    throw new DemoSafetyError("The Agents mock USDC mint is missing or invalid.");
  }
}

export function assertDedicatedPayerPath(file: string): void {
  const defaultDirectory = resolve(homedir(), ".config", "solana");
  const path = resolve(file);
  if (path === defaultDirectory || path.startsWith(defaultDirectory + sep))
    throw new DemoSafetyError("Use a dedicated demo payer outside the standard Solana key directory.");
}

export function assertPurchaseResult(result: { ok: boolean; sig?: string; code?: string }, expectedRefusal?: string): void {
  if (expectedRefusal ? result.ok || result.sig || result.code !== expectedRefusal : !result.ok || !result.sig)
    throw new DemoSafetyError(expectedRefusal ? `Expected refusal: ${expectedRefusal}.` : "Expected a confirmed purchase.");
}

export function assertMerchantPayout(
  transaction: Awaited<ReturnType<Connection["getTransaction"]>>,
  merchantAta: PublicKey,
  amount: bigint,
): void {
  const index = transaction?.transaction.message.staticAccountKeys.findIndex(key => key.equals(merchantAta)) ?? -1;
  const matches = (balance: { accountIndex: number; mint: string }) =>
    balance.accountIndex === index && balance.mint === DEMO_MINT.toBase58();
  const before = transaction?.meta?.preTokenBalances?.find(matches);
  const after = transaction?.meta?.postTokenBalances?.find(matches);
  if (index < 0 || !transaction?.meta || transaction.meta.err || !transaction.meta.preTokenBalances || !after ||
      BigInt(after.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? "0") !== amount)
    throw new DemoSafetyError("Finalized purchase did not pay the merchant the exact expected mock USDC amount.");
}
