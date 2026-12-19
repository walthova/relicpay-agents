import { AnchorProvider, Idl, Program, Wallet } from "@coral-xyz/anchor";
import { createAccount, createAssociatedTokenAccount, createMint, getAccount, mintTo } from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import BN from "bn.js";
import { assert } from "chai";
import { rejects } from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { act, Intent } from "../agent/agent";
import { SOL_MINT } from "../agent/priceGuard";
import { deriveV2Accounts, drawCredit, explainV2Error, readCreditState, V2_PROGRAM_ID } from "../client/v2";
import idl from "../client/v2/relicpay_v2.idl.json";

const workspace = resolve(__dirname, "../.localnet");
const programFile = join(workspace, "relicpay-v2/target/deploy/relicpay.so");
const connection = new Connection("http://127.0.0.1:28899", "confirmed");
const clientOptions = { connection };
const usdc = (amount: number) => new BN(amount * 1_000_000);
const productId = "integration";
const pda = (seed: string, ...parts: Buffer[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], V2_PROGRAM_ID)[0];
const programData = PublicKey.findProgramAddressSync([V2_PROGRAM_ID.toBuffer()],
  new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"))[0];

function fixtureQuote(secondsAgo: number, quoteMint = SOL_MINT) {
  const fetch = globalThis.fetch;
  const timestamp = Math.floor(Date.now() / 1000) - secondsAgo;
  return mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === connection.rpcEndpoint) return fetch(input, init);
    assert.include(["api.geckoterminal.com", "api.coingecko.com", "pro-api.coingecko.com"], url.hostname);
    assert.isTrue(url.pathname.endsWith(`/simple/networks/solana/token_price/${quoteMint}`));
    return Response.json({ data: { attributes: {
      token_prices: { [quoteMint]: "100" }, last_trade_timestamp: { [quoteMint]: timestamp },
    } } });
  });
}

describe("v2-localnet credit backend", () => {
  const payer = Keypair.generate();
  const agent = Keypair.generate();
  const merchant = Keypair.generate().publicKey;
  const unapprovedMerchant = Keypair.generate().publicKey;
  const { stakePool, creditConfig, lendingPool, lendingVault } = deriveV2Accounts(payer.publicKey, agent.publicKey, productId);
  const poolVault = pda("pool_vault", stakePool.toBuffer());
  const provider = new AnchorProvider(connection, new Wallet(payer), { commitment: "confirmed", preflightCommitment: "confirmed" });
  const program = new Program(idl as Idl, provider);
  let validator: ChildProcess;
  let closed: Promise<void>;
  let runDir: string;
  let mint: PublicKey;
  let merchantUsdc: PublicKey;
  let owner: Keypair;
  let ownerUsdc: PublicKey;
  let accounts: ReturnType<typeof deriveV2Accounts>;

  const mandateLimits = (perPurchase: number) => ({
    perPurchaseCap: usdc(perPurchase), periodCap: usdc(300), periodSeconds: new BN(86400), maxPurchasesPerPeriod: 10,
    approvalThreshold: new BN(0), expiresAt: new BN(0), delegatedAllowance: usdc(1), allowedMerchants: [merchant],
  });
  const fundSol = (pubkey: PublicKey) => provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
    fromPubkey: payer.publicKey, toPubkey: pubkey, lamports: LAMPORTS_PER_SOL,
  })));
  const balance = async (address: PublicKey) => (await getAccount(connection, address, "confirmed")).amount;
  async function fetchAccount<T>(name: string, address: PublicKey): Promise<T> {
    const account = await connection.getAccountInfo(address, "confirmed");
    assert.isNotNull(account, `${name} is missing`);
    assert.isTrue(account.owner.equals(V2_PROGRAM_ID));
    return program.coder.accounts.decode<T>(name, account.data);
  }
  const rawDraw = (amount: number, product = productId) =>
    drawCredit(agent, owner.publicKey, merchant, usdc(amount), 3, new BN(3600), product, clientOptions);
  const setPaused = (paused: boolean) => program.methods.setCreditPaused(paused)
    .accountsPartial({ creditConfig, authority: payer.publicKey }).rpc();
  const setSlotGap = (slots: number) => program.methods.updateLendingPoolGuards(new BN(0), 0, new BN(slots))
    .accountsPartial({ lendingPool, authority: payer.publicKey }).rpc();
  const creditState = () => readCreditState(owner.publicKey, clientOptions);
  const purchase = (amount: number, details: Partial<Intent> = {}, log = (_line: string) => {}) =>
    act(agent, owner.publicKey, { merchant: merchant.toBase58(), amount, reason: "Localnet print", ...details }, log,
      { backend: "v2-localnet", v2: clientOptions });

  async function expectNoSend(code: string, run: () => ReturnType<typeof purchase>) {
    const send = mock.method(connection, "sendRawTransaction");
    try {
      const result = await run();
      assert.isFalse(result.ok);
      assert.strictEqual(result.code, code, result.message);
      assert.isUndefined(result.sig);
      assert.strictEqual(send.mock.callCount(), 0);
      return result;
    } finally {
      send.mock.restore();
    }
  }

  before(async () => {
    await access(programFile).catch(() => { throw new Error("Build the v2 program with scripts/build-v2-localnet.sh first."); });
    runDir = await mkdtemp(join(workspace, "v2-run-"));
    validator = spawn("solana-test-validator", [
      "--ledger", join(runDir, "ledger"), "--bind-address", "127.0.0.1",
      "--rpc-port", "28899", "--faucet-port", "28801", "--gossip-port", "28802",
      "--dynamic-port-range", "30300-30350", "--mint", payer.publicKey.toBase58(),
      "--upgradeable-program", V2_PROGRAM_ID.toBase58(), programFile, payer.publicKey.toBase58(), "--quiet",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stopped = false;
    let diagnostics = "";
    const record = (chunk: Buffer | string) => { diagnostics = (diagnostics + chunk).slice(-4_000); };
    validator.stdout.on("data", record);
    validator.stderr.on("data", record);
    validator.once("error", (err) => record(err.message));
    closed = new Promise<void>((done) => validator.once("close", () => { stopped = true; done(); }));
    const until = Date.now() + 25_000;
    while (true) {
      if (stopped || Date.now() > until) throw new Error(`v2 validator failed to start: ${diagnostics}`);
      const info = await connection.getMultipleAccountsInfo([payer.publicKey, V2_PROGRAM_ID]).catch(() => null);
      if (info?.[0] && info[1]?.executable && await connection.getSlot() > 1) break;
      await delay(200);
    }

    await fundSol(agent.publicKey);
    mint = await createMint(connection, payer, payer.publicKey, null, 6);
    const providerUsdc = await createAccount(connection, payer, mint, payer.publicKey);
    merchantUsdc = await createAssociatedTokenAccount(connection, payer, mint, merchant);
    await createAssociatedTokenAccount(connection, payer, mint, unapprovedMerchant);
    await mintTo(connection, payer, mint, providerUsdc, payer, 1_000_000_000);
    await program.methods.initStakePool().accountsPartial({ stakePool, poolVault, usdcMint: mint, authority: payer.publicKey }).rpc();
    const governance = { creditConfig, authority: payer.publicKey, upgradeAuthority: payer.publicKey, programData, usdcMint: mint };
    await program.methods.initCreditConfig().accountsPartial({ ...governance, stakePool }).rpc();
    await program.methods.initLendingPool().accountsPartial({ ...governance, lendingPool, lendingVault }).rpc();
    await program.methods.updateCreditConfig(8000, false).accountsPartial(governance).rpc();
    await program.methods.fundLendingPool(usdc(1000)).accountsPartial({
      lendingPool, lendingVault, provider: payer.publicKey, providerUsdc,
    }).rpc();
  });

  beforeEach(async () => {
    owner = Keypair.generate();
    accounts = deriveV2Accounts(owner.publicKey, agent.publicKey, productId);
    ownerUsdc = await createAccount(connection, payer, mint, owner.publicKey);
    await fundSol(owner.publicKey);
    await mintTo(connection, payer, mint, ownerUsdc, payer, 200_000_000);
    await program.methods.stakeUsdc(usdc(100)).accountsPartial({
      stakePool, poolVault, userStake: accounts.userStake, user: owner.publicKey, userUsdc: ownerUsdc,
    }).signers([owner]).rpc();
    const mandateGeneration = pda("mandate_generation", accounts.mandate.toBuffer());
    await program.methods.createAgentMandate(mandateLimits(100)).accountsPartial({
      owner: owner.publicKey, agent: agent.publicKey, ownerUsdc, mandate: accounts.mandate, mandateGeneration,
    }).signers([owner]).rpc();
    const { generation } = await fetchAccount<{ generation: BN }>("mandateGeneration", mandateGeneration);
    await program.methods.authorizeAgentCredit(generation).accountsPartial({
      owner: owner.publicKey, mandate: accounts.mandate,
    }).signers([owner]).rpc();
  });

  after(async () => {
    if (validator) {
      // Give web3.js's 500 ms idle timer time to close its confirmation socket.
      await delay(600);
      validator.kill("SIGTERM");
      const kill = setTimeout(() => validator.kill("SIGKILL"), 5000);
      try { await closed; } finally { clearTimeout(kill); }
    }
    if (runDir) await rm(runDir, { recursive: true, force: true });
  });

  it("pays the merchant from the lending vault up front and creates a CreditDraw", async () => {
    const [beforeMerchant, beforeVault] = await Promise.all([balance(merchantUsdc), balance(lendingVault)]);
    const lines: string[] = [];
    const fixture = fixtureQuote(1);
    try {
      const result = await purchase(25, { quoteToken: SOL_MINT, quoteAmount: 0.25 }, (line) => lines.push(line));
      assert.isTrue(result.ok, result.message);
      assert.isString(result.sig);
      assert.strictEqual(fixture.mock.callCount(), 1);
      const purchaseProduct = lines.find((line) => line.includes("Credit draw product ID:"))?.trim().split(" ").pop();
      assert.match(purchaseProduct, /^[a-f0-9]{32}$/);
      const drawAddress = deriveV2Accounts(owner.publicKey, agent.publicKey, purchaseProduct).creditDraw;
      const draw = await fetchAccount<{ owner: PublicKey; merchant: PublicKey; principal: BN; state: object }>("creditDraw", drawAddress);
      assert.deepEqual(draw.owner, owner.publicKey);
      assert.deepEqual(draw.merchant, merchant);
      assert.strictEqual(draw.principal.toString(), "25000000");
      assert.property(draw.state, "active");
    } finally {
      fixture.mock.restore();
    }
    const [afterMerchant, afterVault, state] = await Promise.all([balance(merchantUsdc), balance(lendingVault), creditState()]);
    const merchantDelta = afterMerchant - beforeMerchant;
    assert.strictEqual(merchantDelta, 25_000_000n);
    assert.strictEqual(beforeVault - afterVault, merchantDelta);
    assert.strictEqual(state.outstandingDebt.toString(), "25000000");
    console.log("\n  Allowed purchase transcript (fixture market quote, actual localnet transaction):");
    for (const line of lines) console.log(`  ${line}`);
    console.log(`    Verified merchant balance delta: +${merchantDelta} base units (25 USDC), equal to principal.`);
    console.log(`    Verified outstanding debt after draw: ${state.outstandingDebt} base units (25 USDC).\n`);
  });

  it("refuses a draw above the mandate's per-purchase cap", async () => {
    await program.methods.updateAgentMandate(mandateLimits(20)).accountsPartial({
      owner: owner.publicKey, ownerUsdc, mandate: accounts.mandate,
    }).signers([owner]).rpc();
    const result = await purchase(21);
    assert.isFalse(result.ok);
    assert.strictEqual(result.code, "AgentPurchaseCapExceeded", result.message);
  });

  it("refuses a draw for a merchant outside the allowlist", async () => {
    const result = await purchase(10, { merchant: unapprovedMerchant.toBase58() });
    assert.isFalse(result.ok);
    assert.strictEqual(result.code, "MerchantNotApproved", result.message);
  });

  it("refuses a draw after the owner revokes the mandate", async () => {
    await program.methods.revokeAgentMandate().accountsPartial({
      owner: owner.publicKey, ownerUsdc, mandate: accounts.mandate,
    }).signers([owner]).rpc();
    const result = await purchase(10);
    assert.isFalse(result.ok);
    assert.strictEqual(result.code, "MandateRevoked", result.message);
  });

  it("refuses a draw after set_credit_paused(true)", async () => {
    await setPaused(true);
    try {
      await expectNoSend("CreditPaused", () => purchase(10));
      await rejects(() => rawDraw(10), (err) => explainV2Error(err).code === "CreditPaused");
    } finally {
      await setPaused(false);
    }
  });

  it("refuses a draw above available credit both at pre-flight and on-chain", async () => {
    assert.strictEqual((await creditState()).availableCredit.toString(), "80000000");
    await expectNoSend("ExceedsCreditLimit", () => purchase(81));
    await rejects(() => rawDraw(81), (err) => explainV2Error(err).code === "ExceedsCreditLimit");
    assert.isNull(await connection.getAccountInfo(accounts.creditDraw));
    assert.isTrue((await creditState()).outstandingDebt.isZero());
  });

  it("refuses a second draw inside the configured slot gap", async () => {
    const slotGap = 1000;
    await setSlotGap(slotGap);
    try {
      await rawDraw(5);
      const { lastDrawSlot } = await fetchAccount<{ lastDrawSlot: BN }>("creditLine", accounts.creditLine);
      assert.isBelow(await connection.getSlot(), lastDrawSlot.toNumber() + slotGap);
      const result = await purchase(5);
      assert.isFalse(result.ok);
      assert.strictEqual(result.code, "SameSlotCreditActivity", result.message);
      assert.strictEqual((await creditState()).outstandingDebt.toString(), "5000000");
    } finally {
      await setSlotGap(0);
    }
  });

  it("sends no transaction when the price guard refuses a stale quote", async () => {
    const quoteToken = mint.toBase58();
    const fixture = fixtureQuote(3600, quoteToken);
    try {
      const result = await expectNoSend("PriceGuardRefused", () => purchase(25, { quoteToken, quoteAmount: 0.25 }));
      assert.strictEqual(result.message, "CoinGecko price is stale");
      assert.strictEqual(fixture.mock.callCount(), 1);
    } finally {
      fixture.mock.restore();
    }
    assert.isTrue((await creditState()).outstandingDebt.isZero());
  });

  it("reduces outstanding debt when the owner repays the draw", async () => {
    await rawDraw(25);
    const beforeRepay = await creditState();
    const beforeVault = await balance(lendingVault);
    assert.strictEqual(beforeRepay.outstandingDebt.toString(), "25000000");
    await program.methods.repayCreditDraw(usdc(10)).accountsPartial({
      owner: owner.publicKey, ownerUsdc, creditLine: accounts.creditLine, creditDraw: accounts.creditDraw,
      lendingPool, lendingVault,
    }).signers([owner]).rpc();
    const afterRepay = await creditState();
    assert.strictEqual(afterRepay.outstandingDebt.toString(), "15000000");
    assert.strictEqual((await balance(lendingVault)) - beforeVault, 10_000_000n);
  });
});
