import { BorshAccountsCoder, Idl } from "@coral-xyz/anchor";
import { MintLayout, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { AccountInfo, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { assert } from "chai";
import { rejects } from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { explorerLink, redactRpcOutput } from "../client/devnet-output";
import idl from "../idl/relicpay_agents.json";
import {
  DEMO_MINT, DEMO_POOL, DEMO_PROGRAM, DEVNET_GENESIS, assertDedicatedPayerPath,
  assertMerchantPayout, assertPurchaseResult, verifyDevnet,
} from "../scripts/demo-safety";

const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const account = (owner: PublicKey, data: Buffer = Buffer.alloc(0), executable = false): AccountInfo<Buffer> =>
  ({ owner, data, executable, lamports: 1 });

describe("pilot demo safety", () => {
  it("checks genesis first and reads the exact finalized program, pool and mint", async () => {
    const order: string[] = [];
    const pool = await new BorshAccountsCoder(idl as Idl).encode("Pool", {
      authority: loader, mint: DEMO_MINT, total_lent: new BN(0), total_repaid: new BN(0), bump: 254,
    });
    const mint = Buffer.alloc(MintLayout.span);
    MintLayout.encode({
      mintAuthorityOption: 1, mintAuthority: DEMO_POOL, supply: 0n, decimals: 6,
      isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default,
    }, mint);
    await verifyDevnet({
      getGenesisHash: async () => { order.push("genesis"); return DEVNET_GENESIS; },
      getMultipleAccountsInfo: async (keys, commitment) => {
        order.push("accounts");
        assert.deepEqual(keys, [DEMO_PROGRAM, DEMO_POOL, DEMO_MINT]);
        assert.equal(commitment, "finalized");
        return [account(loader, undefined, true), account(DEMO_PROGRAM, pool), account(TOKEN_PROGRAM_ID, mint)];
      },
    });
    assert.deepEqual(order, ["genesis", "accounts"]);
  });

  it("rejects an empty or wrong genesis without reading accounts", async () => {
    for (const genesis of ["", "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]) {
      await rejects(verifyDevnet({
        getGenesisHash: async () => genesis,
        getMultipleAccountsInfo: async () => { throw new Error("Account read must not run"); },
      }), /genesis is not Solana devnet/);
    }
  });

  it("rejects absent or invalid deployed accounts", async () => {
    const rpc = (accounts: (AccountInfo<Buffer> | null)[]) => ({
      getGenesisHash: async () => DEVNET_GENESIS,
      getMultipleAccountsInfo: async () => accounts,
    });
    const deployed = account(loader, undefined, true);
    await rejects(verifyDevnet(rpc([null, null, null])), /program is missing or invalid/);
    await rejects(verifyDevnet(rpc([deployed, null, null])), /pool is missing or invalid/);
    await rejects(verifyDevnet(rpc([deployed, account(DEMO_PROGRAM), null])), /pool does not use/);
    const pool = await new BorshAccountsCoder(idl as Idl).encode("Pool", {
      authority: loader, mint: DEMO_MINT, total_lent: new BN(0), total_repaid: new BN(0), bump: 254,
    });
    await rejects(verifyDevnet(rpc([deployed, account(DEMO_PROGRAM, pool), null])), /mint is missing or invalid/);
  });

  it("redacts endpoints and hosts while retaining standard devnet explorer links", () => {
    const endpoint = "https://private.example/rpc/secret?key=private-query";
    const tx = explorerLink("tx", "123");
    assert.equal(tx, "https://explorer.solana.com/tx/123?cluster=devnet");
    assert.equal(explorerLink("address", DEMO_PROGRAM.toBase58()),
      `https://explorer.solana.com/address/${DEMO_PROGRAM.toBase58()}?cluster=devnet`);
    const safe = redactRpcOutput(`Failed at ${endpoint}; ws wss://ws.private.example/path?key=ws-key private.example\n${tx}`, endpoint);
    assert.notMatch(safe, /private\.example|private-query|ws-key|secret/);
    assert.include(safe, tx);
    assert.equal(redactRpcOutput("", endpoint), "");
    assert.equal(redactRpcOutput("https://explorer.solana.com/tx/123?cluster=devnet&key=no"), "[redacted URL]");
  });

  it("uses custom Explorer links only for loopback RPCs and never includes remote credentials", () => {
    for (const endpoint of ["http://127.0.0.1:8899", "http://localhost:18999"]) {
      const query = `?cluster=custom&customUrl=${encodeURIComponent(endpoint)}`;
      assert.equal(explorerLink("tx", "123", endpoint), `https://explorer.solana.com/tx/123${query}`);
      assert.equal(explorerLink("address", "123", endpoint), `https://explorer.solana.com/address/123${query}`);
    }
    for (const endpoint of ["https://private.example/rpc?key=secret", "https://localhost.private.example/rpc", "https://localhost@private.example/rpc"]) {
      assert.equal(explorerLink("tx", "123", endpoint), "https://explorer.solana.com/tx/123?cluster=devnet");
      assert.equal(explorerLink("address", "123", endpoint), "https://explorer.solana.com/address/123?cluster=devnet");
    }
  });

  it("excludes the standard Solana key directory", () => {
    assert.throws(() => assertDedicatedPayerPath(join(homedir(), ".config/solana/id.json")), /dedicated demo payer/);
    assert.doesNotThrow(() => assertDedicatedPayerPath("./fee-payer.json"));
  });

  it("requires the signature or exact unsigned refusal as appropriate", () => {
    assert.doesNotThrow(() => assertPurchaseResult({ ok: true, sig: "signature" }));
    assert.doesNotThrow(() => assertPurchaseResult({ ok: false, code: "OverPurchaseCap" }, "OverPurchaseCap"));
    assert.throws(() => assertPurchaseResult({ ok: true }), /confirmed purchase/);
    assert.throws(() => assertPurchaseResult({ ok: false }, "OverPurchaseCap"), /Expected refusal: OverPurchaseCap/);
    assert.throws(() => assertPurchaseResult({ ok: false, sig: "signature", code: "OverPurchaseCap" }, "OverPurchaseCap"));
  });

  it("checks the exact finalized transaction delta, including a newly created ATA", () => {
    const token = (amount: string) => ({ accountIndex: 0, mint: DEMO_MINT.toBase58(), uiTokenAmount: { amount } });
    const transaction = (before: string | undefined, after: string) => ({
      transaction: { message: { staticAccountKeys: [DEMO_POOL] } },
      meta: { err: null, preTokenBalances: before ? [token(before)] : [], postTokenBalances: [token(after)] },
    }) as Parameters<typeof assertMerchantPayout>[0];
    assert.doesNotThrow(() => assertMerchantPayout(transaction("200000000", "240000000"), DEMO_POOL, 40_000_000n));
    assert.doesNotThrow(() => assertMerchantPayout(transaction(undefined, "40000000"), DEMO_POOL, 40_000_000n));
    assert.throws(() => assertMerchantPayout(transaction("200000000", "239999999"), DEMO_POOL, 40_000_000n), /exact expected/);
    assert.throws(() => assertMerchantPayout(null, DEMO_POOL, 40_000_000n), /exact expected/);
  });
});
