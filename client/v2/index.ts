import { AnchorProvider, BorshAccountsCoder, Idl, Program, Wallet } from "@coral-xyz/anchor";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { AccountInfo, Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import BN from "bn.js";
import idl from "./relicpay_v2.idl.json";

export const V2_PROGRAM_ID = new PublicKey(idl.address);
const localConnection = new Connection("http://127.0.0.1:8899", "confirmed");
const accountsCoder = new BorshAccountsCoder(idl as Idl);

export type V2ClientOptions = { connection?: Connection; programId?: PublicKey };
export type V2DrawOptions = V2ClientOptions & { merchantUsdc?: PublicKey };
export type CreditState = {
  collateral: BN;
  creditLimit: BN;
  outstandingDebt: BN;
  availableCredit: BN;
  paused: boolean;
  frozen: boolean;
};

type CreditConfig = { usdc_mint: PublicKey; ltv_bps: number; paused: boolean };
type CreditLine = { outstanding_debt: BN; frozen: boolean };
type UserStake = { staked_amount: BN };

class V2ClientError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function pda(programId: PublicKey, seed: string, ...parts: Buffer[]): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], programId)[0];
}

function creditStateAddresses(owner: PublicKey, programId: PublicKey) {
  return {
    creditConfig: pda(programId, "credit_config"),
    userStake: pda(programId, "user_stake", owner.toBuffer()),
    creditLine: pda(programId, "credit_line", owner.toBuffer()),
  };
}

/** Product IDs are at most 32 UTF-8 bytes and identify a draw per owner, not per agent. */
export function deriveV2Accounts(owner: PublicKey, agent: PublicKey, productId: string, programId = V2_PROGRAM_ID) {
  const productSeed = Buffer.from(productId, "utf8");
  if (productSeed.length > 32) throw new V2ClientError("InvalidProductId", "Product ID must be 32 UTF-8 bytes or fewer.");
  const lendingPool = pda(programId, "lending_pool");
  return {
    ...creditStateAddresses(owner, programId),
    mandate: pda(programId, "agent_mandate", owner.toBuffer(), agent.toBuffer()),
    stakePool: pda(programId, "stake_pool"),
    creditDraw: pda(programId, "credit_draw", owner.toBuffer(), productSeed),
    lendingPool,
    lendingVault: pda(programId, "lending_vault", lendingPool.toBuffer()),
  };
}

function localnetConnection(connection = localConnection): Connection {
  const host = new URL(connection.rpcEndpoint).hostname;
  if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) {
    throw new V2ClientError("V2LocalnetOnly", "The v2 credit backend requires a local validator.");
  }
  return connection;
}

function decode<T>(name: string, account: AccountInfo<Buffer>, programId: PublicKey): T {
  if (!account.owner.equals(programId)) {
    throw new V2ClientError("InvalidCreditAccount", `The ${name} account is not owned by the v2 program.`);
  }
  return accountsCoder.decode<T>(name, account.data);
}

function decodeCreditConfig(account: AccountInfo<Buffer> | null, programId: PublicKey): CreditConfig {
  if (!account) throw new V2ClientError("CreditConfigMissing", "The v2 credit program has not been configured on localnet.");
  return decode<CreditConfig>("CreditConfig", account, programId);
}

/** Returns exact token base units using the LTV in the on-chain credit config. */
export async function readCreditState(owner: PublicKey, options: V2ClientOptions = {}): Promise<CreditState> {
  const programId = options.programId ?? V2_PROGRAM_ID;
  const { creditConfig, userStake, creditLine } = creditStateAddresses(owner, programId);
  const [configAccount, stakeAccount, lineAccount] = await localnetConnection(options.connection)
    .getMultipleAccountsInfo([creditConfig, userStake, creditLine], "confirmed");
  const config = decodeCreditConfig(configAccount, programId);
  if (config.ltv_bps > 8_000) throw new V2ClientError("LtvTooHigh", "The configured loan-to-value ratio exceeds the protocol limit.");
  const stake = stakeAccount && decode<UserStake>("UserStake", stakeAccount, programId);
  const line = lineAccount && decode<CreditLine>("CreditLine", lineAccount, programId);
  const collateral = stake?.staked_amount ?? new BN(0);
  const creditLimit = collateral.muln(config.ltv_bps).divn(10_000);
  const outstandingDebt = line?.outstanding_debt ?? new BN(0);
  return {
    collateral,
    creditLimit,
    outstandingDebt,
    availableCredit: BN.max(creditLimit.sub(outstandingDebt), new BN(0)),
    paused: config.paused,
    frozen: line?.frozen ?? false,
  };
}

/** Submits a draw signed only by the agent. Credit and mandate checks are enforced on-chain. */
export async function drawCredit(
  agent: Keypair,
  owner: PublicKey,
  merchant: PublicKey,
  principal: BN,
  installmentCount: number,
  intervalSeconds: BN,
  productId: string,
  options: V2DrawOptions = {},
): Promise<string> {
  if (principal.lten(0) || principal.bitLength() > 64) {
    throw new V2ClientError("InvalidAmount", "The draw amount must be positive and fit in an unsigned 64-bit integer.");
  }
  if (!Number.isInteger(installmentCount) || installmentCount < 2 || installmentCount > 12) {
    throw new V2ClientError("InvalidInstallments", "Installment count must be between 2 and 12.");
  }
  if (intervalSeconds.lten(0) || intervalSeconds.bitLength() > 63) {
    throw new V2ClientError("InvalidInterval", "The payment interval must be positive and fit in a signed 64-bit integer.");
  }
  const programId = options.programId ?? V2_PROGRAM_ID;
  const accounts = deriveV2Accounts(owner, agent.publicKey, productId, programId);
  const connection = localnetConnection(options.connection);
  const config = decodeCreditConfig(await connection.getAccountInfo(accounts.creditConfig, "confirmed"), programId);
  const merchantUsdc = options.merchantUsdc ?? getAssociatedTokenAddressSync(config.usdc_mint, merchant, true);
  const provider = new AnchorProvider(connection, new Wallet(agent), {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const program = new Program({ ...idl, address: programId.toBase58() } as Idl, provider);
  return program.methods.agentDrawCredit(principal, installmentCount, intervalSeconds, productId)
    .accountsStrict({
      ...accounts,
      agent: agent.publicKey,
      owner,
      merchant,
      merchantUsdc,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }).rpc();
}

const errorsByName = new Map(idl.errors.map((error) => [error.name, error]));
const errorsByNumber = new Map(idl.errors.map((error) => [error.code, error]));
const plainMessages: Record<string, string> = {
  LtvTooHigh: "The configured loan-to-value ratio exceeds the protocol limit.",
  MathOverflow: "The credit program could not safely calculate the draw or repayment schedule.",
};

/** Returns a refusal reason and preserves an unfamiliar program's raw error code. */
export function explainV2Error(err: unknown): { code: string; message: string } {
  if (err instanceof V2ClientError) return { code: err.code, message: err.message };
  const failure = err as {
    error?: { errorCode?: { code?: string; number?: number } };
    logs?: string[];
    code?: string | number;
  } | null;
  const text = [...(Array.isArray(failure?.logs) ? failure.logs : []), String(err)].join("\n");
  const name = failure?.error?.errorCode?.code ?? text.match(/Error Code: (\w+)/)?.[1];
  const rawCode = failure?.error?.errorCode?.number ?? failure?.code ??
    text.match(/custom program error:\s*(0x[\da-f]+|\d+)|"Custom"\s*:\s*(\d+)/i)?.slice(1).find(Boolean);
  const known = name ? errorsByName.get(name) : errorsByNumber.get(Number(rawCode));
  if (known) return { code: known.name, message: plainMessages[known.name] ?? `${known.msg}.` };
  const code = name ?? String(rawCode ?? "Unknown");
  return { code, message: `The v2 credit draw was refused (${code}).` };
}
