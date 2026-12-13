import { assert } from "chai";
import { PriceGuardInput, priceGuard, SOL_MINT } from "../agent/priceGuard";
import solana from "./fixtures/coingecko-simple-solana.json";
import unauthorized from "./fixtures/coingecko-keyless-onchain-401.json";

const input: PriceGuardInput = {
  quoteToken: SOL_MINT,
  quoteAmount: 2,
  usdcAmount: 2 * solana.solana.usd,
  policy: { maxDeviationBps: 200, maxPriceAgeSec: 120 },
};
const observedAt = solana.solana.last_updated_at * 1000;
const fixture = (body: unknown, status = 200): typeof fetch =>
  async () => new Response(JSON.stringify(body), { status });
const options = { fetch: fixture(solana), now: () => observedAt + 30_000, apiKey: "" };

describe("CoinGecko price guard", () => {
  it("allows a fair quote and uses timestamped simple price without a key", async () => {
    const result = await priceGuard(input, options);
    assert.isTrue(result.allow);
    assert.strictEqual(result.cgPriceUsd, solana.solana.usd);
    assert.strictEqual(result.fairUsdc, input.usdcAmount);
    assert.strictEqual(result.deviationBps, 0);
    assert.strictEqual(result.priceUpdatedAt, new Date(observedAt).toISOString());
    assert.include(result.endpoint, "/simple/price?ids=solana&vs_currencies=usd&include_last_updated_at=true");
  });

  it("refuses a price gap in either direction", async () => {
    for (const factor of [0.5, 1.5]) {
      const result = await priceGuard({ ...input, usdcAmount: input.usdcAmount * factor }, options);
      assert.isFalse(result.allow);
      assert.match(result.reason, /price gap/);
      assert.approximately(result.deviationBps, 5000, 1e-8);
    }
  });

  it("refuses stale prices even if they have just been fetched", async () => {
    const result = await priceGuard(input, { ...options, now: () => observedAt + 121_000 });
    assert.isFalse(result.allow);
    assert.match(result.reason, /stale/);
    assert.strictEqual(result.fairUsdc, input.usdcAmount);
  });

  it("refuses missing price data", async () => {
    const result = await priceGuard(input, { ...options, fetch: fixture({}) });
    assert.isFalse(result.allow);
    assert.match(result.reason, /Missing or invalid CoinGecko price/);
    assert.isNull(result.cgPriceUsd);
  });

  it("refuses an untimestamped or future-dated price", async () => {
    for (const timestamp of [undefined, solana.solana.last_updated_at + 300]) {
      const result = await priceGuard(input, {
        ...options, fetch: fixture({ solana: { ...solana.solana, last_updated_at: timestamp } }),
      });
      assert.isFalse(result.allow);
      assert.match(result.reason, /market timestamp/);
    }
  });

  it("uses the onchain endpoint with a key and fails closed on HTTP errors without a fallback", async () => {
    for (const plan of ["demo", "pro"]) {
      let calls = 0;
      let seenKey: string;
      const result = await priceGuard(input, {
        ...options, apiKey: "test-only", apiPlan: plan,
        fetch: async (url, init) => {
          calls++;
          seenKey = new Headers(init.headers).get(`x-cg-${plan}-api-key`);
          return fixture(unauthorized, 401)(url, init);
        },
      });
      assert.isFalse(result.allow);
      assert.strictEqual(result.reason, "CoinGecko HTTP 401");
      const host = plan === "pro" ? "pro-api" : "api";
      assert.strictEqual(result.endpoint, `https://${host}.coingecko.com/api/v3/onchain/simple/networks/solana/token_price/${SOL_MINT}`);
      assert.notInclude(result.endpoint, "test-only");
      assert.strictEqual(seenKey, "test-only");
      assert.strictEqual(calls, 1);
    }
  });

  it("uses the string price and last trade timestamp in the onchain response", async () => {
    const raw = String(solana.solana.usd);
    const result = await priceGuard(input, {
      ...options, apiKey: "test-only",
      fetch: fixture({ data: { attributes: {
        token_prices: { [SOL_MINT]: raw },
        last_trade_timestamp: { [SOL_MINT]: String(solana.solana.last_updated_at) },
      } } }),
    });
    assert.isTrue(result.allow);
    assert.strictEqual(result.rawPriceUsd, raw);
    assert.strictEqual(result.priceUpdatedAt, new Date(observedAt).toISOString());
  });

  it("refuses when the request throws", async () => {
    const result = await priceGuard(input, { ...options, fetch: async () => { throw new Error("offline"); } });
    assert.isFalse(result.allow);
    assert.match(result.reason, /request or response failed/);
  });
});
