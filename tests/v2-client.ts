import { BorshAccountsCoder, BorshInstructionCoder, Idl } from "@coral-xyz/anchor";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { AccountInfo, Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import BN from "bn.js";
import { assert } from "chai";
import { deriveV2Accounts, drawCredit, explainV2Error, readCreditState, V2_PROGRAM_ID } from "../client/v2";
import idl from "../client/v2/relicpay_v2.idl.json";

const coder = new BorshAccountsCoder(idl as Idl);
const owner = Keypair.generate().publicKey;
const agent = Keypair.generate();
const merchant = Keypair.generate().publicKey;
const mint = Keypair.generate().publicKey;
const programId = V2_PROGRAM_ID;
const productId = "print-001";
const pdas = deriveV2Accounts(owner, agent.publicKey, productId);

async function account(name: string, data: object, accountOwner = programId): Promise<AccountInfo<Buffer>> {
  return { data: await coder.encode(name, data), owner: accountOwner, executable: false, lamports: 1 };
}

const config = (paused = false) => account("CreditConfig", {
  authority: owner, usdc_mint: mint, ltv_bps: 8000, paused, bump: 0, pending_authority: null,
  authority_epoch: new BN(0), guardian: owner, pending_guardian: null, guardian_epoch: new BN(0),
});

describe("v2 credit client", () => {
  it("derives the v2 PDAs and checks product IDs by UTF-8 byte length", () => {
    const pda = (seed: string, ...parts: Buffer[]) =>
      PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], programId)[0];
    assert.deepEqual(pdas, {
      creditConfig: pda("credit_config"), stakePool: pda("stake_pool"),
      userStake: pda("user_stake", owner.toBuffer()), creditLine: pda("credit_line", owner.toBuffer()),
      mandate: pda("agent_mandate", owner.toBuffer(), agent.publicKey.toBuffer()), lendingPool: pda("lending_pool"),
      lendingVault: pda("lending_vault", pda("lending_pool").toBuffer()),
      creditDraw: pda("credit_draw", owner.toBuffer(), Buffer.from(productId)),
    });
    assert.deepEqual(deriveV2Accounts(owner, merchant, productId).creditDraw, pdas.creditDraw);
    assert.deepEqual(deriveV2Accounts(owner, agent.publicKey, "").creditDraw, pda("credit_draw", owner.toBuffer(), Buffer.alloc(0)));
    assert.deepEqual(deriveV2Accounts(owner, agent.publicKey, "é".repeat(16)).creditDraw,
      pda("credit_draw", owner.toBuffer(), Buffer.from("é".repeat(16))));
    assert.throws(() => deriveV2Accounts(owner, agent.publicKey, "é".repeat(17)), "32 UTF-8 bytes");
  });

  it("reads exact base units and flags, rounding the credit limit down and clamping available credit", async () => {
    const connection = new Connection("http://127.0.0.1:8899");
    const stake = await account("UserStake", {
      owner, staked_amount: new BN("18446744073709551614"), yield_accrued: new BN(0),
      last_update: new BN(1), tier: 0, bump: 0,
    });
    const line = (debt: string) => account("CreditLine", {
      owner, outstanding_debt: new BN(debt), seizure_pending: new BN(0), total_borrowed: new BN(debt),
      total_repaid: new BN(0), draws_repaid: 0, frozen: true, bump: 0, last_draw_slot: new BN(0),
      min_unstake_slot: new BN(0),
    });
    const creditConfig = await config(true);
    let creditLine = await line("14757395258967641289");
    connection.getMultipleAccountsInfo = async (addresses) => {
      assert.deepEqual(addresses, [pdas.creditConfig, pdas.userStake, pdas.creditLine]);
      return [creditConfig, stake, creditLine];
    };
    const state = await readCreditState(owner, { connection });
    assert.equal(state.collateral.toString(), "18446744073709551614");
    assert.equal(state.creditLimit.toString(), "14757395258967641291");
    assert.equal(state.outstandingDebt.toString(), "14757395258967641289");
    assert.equal(state.availableCredit.toString(), "2");
    assert.isTrue(state.paused);
    assert.isTrue(state.frozen);
    creditLine = await line("14757395258967641292");
    assert.isTrue((await readCreditState(owner, { connection })).availableCredit.isZero());
  });

  it("treats absent owner accounts as empty without treating missing configuration as ready", async () => {
    const connection = new Connection("http://127.0.0.1:8899");
    let creditConfig = await config();
    connection.getMultipleAccountsInfo = async () => [creditConfig, null, null];
    const state = await readCreditState(owner, { connection });
    assert.isTrue([state.collateral, state.creditLimit, state.outstandingDebt, state.availableCredit].every((amount) => amount.isZero()));
    assert.isFalse(state.paused);
    assert.isFalse(state.frozen);
    creditConfig = null;
    await assertRefusal(readCreditState(owner, { connection }), "CreditConfigMissing");
    creditConfig = { ...await config(), owner: merchant };
    await assertRefusal(readCreditState(owner, { connection }), "InvalidCreditAccount");
  });

  it("signs only as the agent and pays the configured mint's merchant ATA", async () => {
    const connection = new Connection("http://127.0.0.1:8899");
    connection.getAccountInfo = async (address) => {
      assert.deepEqual(address, pdas.creditConfig);
      return config();
    };
    connection.getLatestBlockhash = async () => ({ blockhash: merchant.toBase58(), lastValidBlockHeight: 30 });
    connection.confirmTransaction = async () => ({ context: { slot: 20 }, value: { err: null } });
    connection.sendRawTransaction = async (serialized) => {
      const tx = Transaction.from(serialized);
      assert.isTrue(tx.verifySignatures());
      assert.deepEqual(tx.signatures.map(({ publicKey }) => publicKey), [agent.publicKey]);
      const [instruction] = tx.instructions;
      assert.deepEqual(instruction.programId, programId);
      assert.deepEqual(instruction.keys.map(({ pubkey }) => pubkey).slice(0, 12), [
        pdas.mandate, agent.publicKey, owner, merchant, pdas.creditConfig, pdas.stakePool, pdas.userStake,
        pdas.creditLine, pdas.creditDraw, pdas.lendingPool, pdas.lendingVault, getAssociatedTokenAddressSync(mint, merchant),
      ]);
      const decoded = new BorshInstructionCoder(idl as Idl).decode(instruction.data);
      assert.equal(decoded.name, "agent_draw_credit");
      const { principal, installment_count, interval_seconds, product_id } = decoded.data as {
        principal: BN; installment_count: number; interval_seconds: BN; product_id: string;
      };
      assert.equal(principal.toString(), "12345");
      assert.equal(installment_count, 2);
      assert.equal(interval_seconds.toString(), "30");
      assert.equal(product_id, productId);
      return "local-signature";
    };
    assert.equal(await drawCredit(agent, owner, merchant, new BN(12345), 2, new BN(30), productId, { connection }), "local-signature");
  });

  it("refuses invalid values and a non-local RPC before a transaction", async () => {
    const connection = new Connection("https://api.devnet.solana.com");
    const draw = (principal: BN, installments: number, interval: BN) =>
      drawCredit(agent, owner, merchant, principal, installments, interval, productId, { connection });
    await assertRefusal(draw(new BN(-1), 2, new BN(30)), "InvalidAmount");
    await assertRefusal(draw(new BN(1).ushln(64), 2, new BN(30)), "InvalidAmount");
    await assertRefusal(draw(new BN(1), 2.5, new BN(30)), "InvalidInstallments");
    await assertRefusal(draw(new BN(1), 2, new BN(1).ushln(63)), "InvalidInterval");
    await assertRefusal(draw(new BN(1), 2, new BN(30)), "V2LocalnetOnly");
  });

  it("explains each draw refusal and preserves unknown symbolic or numeric codes", () => {
    for (const code of ["InvalidAmount", "InvalidInstallments", "InvalidInterval", "InvalidProductId",
      "MathOverflow", "MandateRevoked", "MandateExpired", "MerchantNotApproved", "AgentPurchaseCapExceeded",
      "AgentPeriodCapExceeded", "AgentPurchaseLimitReached", "OwnerApprovalRequired", "LtvTooHigh",
      "ExceedsCreditLimit", "CreditPaused", "CreditLineFrozen", "InsufficientLendingLiquidity",
      "InvalidCreditDestination", "CreditMintMismatch", "CreditNotAuthorized", "SameSlotCreditActivity",
      "DrawCapExceeded", "UtilizationCapExceeded", "InvalidUtilizationCap"]) {
      const reason = explainV2Error({ logs: [`Program log: Error Code: ${code}.`] });
      assert.equal(reason.code, code);
      assert.match(reason.message, /\.$/);
      assert.notInclude(reason.message, code);
    }
    assert.deepEqual(explainV2Error({ code: 6038 }), { code: "CreditPaused", message: "New credit draws are paused." });
    assert.equal(explainV2Error(new Error('Transaction failed: {"Custom": 6047}')).code, "SameSlotCreditActivity");
    assert.deepEqual(explainV2Error(new Error("custom program error: 0xeeee")), {
      code: "0xeeee", message: "The v2 credit draw was refused (0xeeee).",
    });
    assert.equal(explainV2Error({ error: { errorCode: { code: "FutureRefusal", number: 6999 } } }).code, "FutureRefusal");
  });
});

async function assertRefusal(result: Promise<unknown>, code: string) {
  try {
    await result;
  } catch (err) {
    assert.equal(explainV2Error(err).code, code);
    return;
  }
  assert.fail(`Expected ${code}`);
}
