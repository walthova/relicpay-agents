import BN from "bn.js";
import { assert } from "chai";
import fs from "fs";
import { mock } from "node:test";
import { Connection, Keypair } from "@solana/web3.js";
import { act, ActOptions, Intent } from "../agent/agent";
import * as guard from "../agent/priceGuard";
import * as relic from "../client/relic";
import * as v2 from "../client/v2";

const intent: Intent = { merchant: "IBG Shop", amount: 1, reason: "Print" };
const quotedIntent = { ...intent, quoteToken: guard.SOL_MINT, quoteAmount: 1 };
const options: ActOptions = { backend: "v2-localnet", v2: { connection: new Connection("http://127.0.0.1:28899") } };

function setup(overrides: Partial<v2.CreditState> = {}) {
  mock.method(fs, "mkdirSync", () => undefined);
  mock.method(fs, "openSync", () => 7);
  mock.method(fs, "appendFileSync", () => undefined);
  mock.method(fs, "closeSync", () => undefined);
  const status = mock.method(relic, "status", async () => { throw new Error("Prototype backend called"); });
  const requireDevnet = mock.method(relic, "requireDevnet", async () => { throw new Error("Devnet check called"); });
  const read = mock.method(v2, "readCreditState", async () => ({
    collateral: new BN(5_000_000), creditLimit: new BN(4_000_000), outstandingDebt: new BN(3_000_000),
    availableCredit: new BN(1_000_000), paused: false, frozen: false, ...overrides,
  }));
  const draw = mock.method(v2, "drawCredit", async () => "localnet-signature");
  const log = mock.fn();
  const agent = Keypair.generate();
  const owner = Keypair.generate().publicKey;
  const run = (request = intent, opts = options) => act(agent, owner, request, log, opts);
  const lines = () => log.mock.calls.map(({ arguments: args }) => String(args[0])).join("\n");
  return { read, draw, requireDevnet, status, run, lines, agent, owner };
}

describe("agent v2-localnet backend", () => {
  afterEach(() => mock.restoreAll());

  it("runs the price guard before reading credit and allows a draw at the exact credit boundary", async () => {
    const { read, draw, requireDevnet, status, run, lines, agent, owner } = setup();
    const price = mock.method(guard, "priceGuard", async () => {
      assert.strictEqual(read.mock.callCount(), 0);
      assert.strictEqual(draw.mock.callCount(), 0);
      return { allow: true, reason: "Within owner price policy" };
    });
    assert.deepEqual(await run(quotedIntent), { ok: true, sig: "localnet-signature" });
    assert.strictEqual(price.mock.callCount(), 1);
    assert.strictEqual(requireDevnet.mock.callCount(), 0);
    assert.strictEqual(status.mock.callCount(), 0);
    assert.deepEqual(read.mock.calls[0].arguments, [owner, options.v2]);
    assert.strictEqual(draw.mock.callCount(), 1);
    const [signer, borrower, merchant, principal, count, interval, productId, clientOptions] = draw.mock.calls[0].arguments;
    assert.strictEqual(signer, agent);
    assert.strictEqual(borrower, owner);
    assert.deepEqual(merchant, relic.MERCHANTS["IBG Shop"]);
    assert.strictEqual(principal.toString(), "1000000");
    assert.strictEqual(count, 3);
    assert.strictEqual(interval.toString(), "2592000");
    assert.match(productId, /^[a-f0-9]{32}$/);
    assert.strictEqual(clientOptions, options.v2);
    assert.match(lines(), /ALLOWED by agent-side price policy[\s\S]*Credit pre-flight:[^\n]*available 1 USDC/);
    assert.include(lines(), `Credit draw product ID: ${productId}`);
    assert.include(lines(), "IBG Shop paid 1 USDC up front by the v2 lending vault");
    assert.include(lines(), "Localnet transaction signature: localnet-signature");
  });

  it("does not bypass the price guard for the prototype mint or send a draw on a refusal", async () => {
    const { read, draw, requireDevnet, run, lines } = setup();
    const price = mock.method(guard, "priceGuard", async () => ({ allow: false, reason: "Stale quote" }));
    const request = { ...quotedIntent, quoteToken: relic.MINT.toBase58() };
    assert.deepEqual(await run(request), { ok: false, code: "PriceGuardRefused", message: "Stale quote" });
    assert.strictEqual(price.mock.callCount(), 1);
    assert.strictEqual(read.mock.callCount(), 0);
    assert.strictEqual(draw.mock.callCount(), 0);
    assert.strictEqual(requireDevnet.mock.callCount(), 0);
    assert.include(lines(), "No purchase transaction sent.");
  });

  const refusals: Array<[Partial<v2.CreditState>, string, string]> = [
    [{ paused: true }, "CreditPaused", "New credit draws are paused."],
    [{ frozen: true }, "CreditLineFrozen", "This credit line is frozen."],
    [{ availableCredit: new BN(999_999) }, "ExceedsCreditLimit", "The purchase exceeds available credit."],
    [{ availableCredit: new BN(0) }, "ExceedsCreditLimit", "The purchase exceeds available credit."],
  ];
  for (const [state, code, message] of refusals) {
    it(`refuses ${code} with ${state.availableCredit?.toString() ?? "available"} credit before sending a draw`, async () => {
      const { read, draw, run, lines } = setup(state);
      assert.deepEqual(await run(), { ok: false, code, message });
      assert.strictEqual(read.mock.callCount(), 1);
      assert.strictEqual(draw.mock.callCount(), 0);
      assert.include(lines(), `${message} No purchase transaction sent.`);
    });
  }

  it("fails closed if credit state cannot be read", async () => {
    const { read, draw, run, lines } = setup();
    read.mock.mockImplementation(async () => { throw new Error("RPC unavailable"); });
    const result = await run();
    assert.isFalse(result.ok);
    assert.include(result.message, "Could not read v2 credit state.");
    assert.include(lines(), "No purchase transaction sent.");
    assert.strictEqual(draw.mock.callCount(), 0);
  });

  it("reports the mapped on-chain refusal if a check fails after pre-flight", async () => {
    const { draw, run, lines } = setup();
    draw.mock.mockImplementation(async () => { throw new Error('Transaction failed: {"Custom": 6026}'); });
    assert.deepEqual(await run(), { ok: false, code: "AgentPurchaseCapExceeded", message: "Purchase exceeds the mandate's per-purchase cap." });
    assert.strictEqual(draw.mock.callCount(), 1);
    assert.include(lines(), "BLOCKED v2 draw (AgentPurchaseCapExceeded)");
  });

  it("supports the CLI environment override without falling back when it is invalid", async () => {
    const { read, draw, status, run } = setup();
    const previous = process.env.RELICPAY_BACKEND;
    try {
      process.env.RELICPAY_BACKEND = "v2-localnet";
      assert.isTrue((await run(intent, {})).ok);
      process.env.RELICPAY_BACKEND = "invalid";
      assert.strictEqual((await run(intent, {})).code, "InvalidBackend");
      assert.strictEqual(read.mock.callCount(), 1);
      assert.strictEqual(draw.mock.callCount(), 1);
      assert.strictEqual(status.mock.callCount(), 0);
      assert.isTrue((await run(intent, options)).ok);
    } finally {
      if (previous === undefined) delete process.env.RELICPAY_BACKEND;
      else process.env.RELICPAY_BACKEND = previous;
    }
  });
});
