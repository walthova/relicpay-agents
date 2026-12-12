import { assert } from "chai";
import BN from "bn.js";
import fs from "fs";
import { mock } from "node:test";
import { Keypair } from "@solana/web3.js";
import { act, Intent } from "../agent/agent";
import * as relic from "../client/relic";

const intent: Intent = { merchant: "IBG Shop", amount: 1, reason: "Print" };

function mockPurchase() {
  mock.method(relic, "status", async () => ({
    mandate: { budget: new BN(2_000_000), spent: new BN(0), purchases: 0 },
    line: 2_000_000,
    debt: 0,
  }));
  const send = mock.fn(async () => "confirmed-signature");
  const purchase = mock.fn((_amount: BN, _reason: string) => ({
    accountsPartial: () => ({ rpc: send }),
  }));
  mock.method(relic, "programFor", () => ({ methods: { agentPurchase: purchase } }));
  mock.method(fs, "mkdirSync", () => undefined);
  mock.method(fs, "openSync", () => 7);
  mock.method(fs, "closeSync", () => undefined);
  const agent = Keypair.generate();
  const owner = Keypair.generate().publicKey;
  return { send, purchase, run: (request: Intent, log = mock.fn()) => act(agent, owner, request, log) };
}

describe("agent purchase", () => {
  afterEach(() => mock.restoreAll());

  it("returns the confirmed signature if appending the decision log fails", async () => {
    const { send, run } = mockPurchase();
    mock.method(fs, "appendFileSync", () => { throw new Error("disk is full"); });
    const warn = mock.method(console, "warn", () => undefined);

    assert.deepEqual(await run(intent), { ok: true, sig: "confirmed-signature" });
    assert.strictEqual(send.mock.callCount(), 1);
    assert.include(String(warn.mock.calls[0].arguments[0]), "confirmed-signature");
  });
});
