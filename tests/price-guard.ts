import { assert } from "chai";
import { PriceGuardInput, priceGuard, SOL_MINT } from "../agent/priceGuard";
import solana from "./fixtures/coingecko-simple-solana.json";
import unauthorized from "./fixtures/coingecko-keyless-onchain-401.json";
import geckoTerminal from "./fixtures/geckoterminal-solana.json";

const input: PriceGuardInput = {
  quoteToken: SOL_MINT,
  quoteAmount: 2,
  usdcAmount: 2 * solana.solana.usd,
  policy: { maxDeviationBps: 200, maxPriceAgeSec: 120 },
};
const observedAt = solana.solana.last_updated_at * 1000;
const fixture = (body: unknown, status = 200): typeof fetch =>
  async () => new Response(JSON.stringify(body), { status });
const geckoApi = "https://api.geckoterminal.com/api/v2";
const geckoPrice = `${geckoApi}/simple/networks/solana/token_price/${SOL_MINT}`;
const pools = `${geckoApi}/networks/solana/tokens/${SOL_MINT}/pools?page=1&sort=h24_volume_usd_desc`;
const liquidityPools = pools.replace("h24_volume_usd_desc", "h24_volume_usd_liquidity_desc");
const trades = `${geckoApi}/networks/solana/pools/${geckoTerminal.pools.data[0].attributes.address}/trades`;
const simplePrice = "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd&include_last_updated_at=true";
const withSimpleFallback = (body: unknown): typeof fetch => (url, init) => {
  if (url === geckoPrice) return fixture({ data: { attributes: { token_prices: {} } } })(url, init);
  if (url === simplePrice) return fixture(body)(url, init);
  throw new Error(`Unexpected URL: ${url}`);
};
const options = { fetch: withSimpleFallback(solana), now: () => observedAt + 30_000, apiKey: "" };

const rawGeckoPrice = geckoTerminal.price.data.attributes.token_prices[SOL_MINT];
const geckoInput = { ...input, usdcAmount: input.quoteAmount * Number(rawGeckoPrice) };
const trade = geckoTerminal.trades.data[0].attributes;
const tradedAt = Date.parse(trade.block_timestamp);
const withGeckoTerminal = (tradeBody: unknown, calls: string[], fallback = solana): typeof fetch => (url, init) => {
  calls.push(String(url));
  if (url === geckoPrice) return fixture(geckoTerminal.price)(url, init);
  if (url === pools || url === liquidityPools) return fixture(geckoTerminal.pools)(url, init);
  if (url === trades) return fixture(tradeBody)(url, init);
  if (url === simplePrice) return fixture(fallback)(url, init);
  throw new Error(`Unexpected URL: ${url}`);
};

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
    const result = await priceGuard(input, { ...options, fetch: withSimpleFallback({}) });
    assert.isFalse(result.allow);
    assert.match(result.reason, /Missing or invalid CoinGecko price/);
    assert.isNull(result.cgPriceUsd);
  });

  it("refuses an untimestamped or future-dated price", async () => {
    for (const timestamp of [undefined, solana.solana.last_updated_at + 300]) {
      const result = await priceGuard(input, {
        ...options, fetch: withSimpleFallback({ solana: { ...solana.solana, last_updated_at: timestamp } }),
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

  it("uses GeckoTerminal without a key and dates the exact price using its matching top-pool trade", async () => {
    const calls: string[] = [];
    const result = await priceGuard(geckoInput, {
      apiKey: "", now: () => tradedAt + 30_000, fetch: withGeckoTerminal(geckoTerminal.trades, calls),
    });
    assert.isTrue(result.allow);
    assert.deepEqual(calls, [geckoPrice, pools, liquidityPools, trades]);
    assert.strictEqual(result.endpoint, geckoPrice);
    assert.strictEqual(result.timestampEndpoint, trades);
    assert.strictEqual(result.rawPriceUsd, rawGeckoPrice);
    assert.strictEqual(result.priceUpdatedAt, new Date(tradedAt).toISOString());
  });

  it("uses a fresh Simple Price observation when GeckoTerminal's matching trade is stale", async () => {
    const calls: string[] = [];
    const now = tradedAt + 121_000;
    const result = await priceGuard(geckoInput, {
      apiKey: "", now: () => now,
      fetch: withGeckoTerminal(geckoTerminal.trades, calls, {
        solana: { usd: Number(rawGeckoPrice), last_updated_at: now / 1000 - 10 },
      }),
    });
    assert.isTrue(result.allow);
    assert.strictEqual(result.endpoint, simplePrice);
    assert.strictEqual(result.primaryEndpoint, geckoPrice);
    assert.match(result.primarySkippedReason, /stale/);
    assert.strictEqual(result.priceUpdatedAt, new Date(now - 10_000).toISOString());
    assert.deepEqual(calls, [geckoPrice, pools, liquidityPools, trades, simplePrice]);
  });

  it("refuses an unmatched, anomalous or future-dated GeckoTerminal trade", async () => {
    for (const untrusted of [
      { ...trade, price_to_in_usd: "55.82" },
      { ...trade, to_token_address: geckoTerminal.pools.data[0].attributes.address },
      { ...trade, is_anomalous: true },
      { ...trade, block_timestamp: "2026-12-15T00:07:10Z" },
    ]) {
      const result = await priceGuard(geckoInput, {
        apiKey: "", now: () => tradedAt + 30_000,
        fetch: withGeckoTerminal({ data: [{ attributes: untrusted }] }, []),
      });
      assert.isFalse(result.allow);
      assert.match(result.primarySkippedReason, /market timestamp/);
      assert.match(result.reason, /stale/);
      assert.strictEqual(result.endpoint, simplePrice);
    }
  });

  it("does not fall back on a GeckoTerminal HTTP error for a non-allowlisted mint", async () => {
    const calls: string[] = [];
    const quoteToken = geckoTerminal.pools.data[0].attributes.address;
    const result = await priceGuard({ ...input, quoteToken }, {
      ...options, fetch: (url, init) => {
        calls.push(String(url));
        return fixture({}, 429)(url, init);
      },
    });
    assert.isFalse(result.allow);
    assert.strictEqual(result.reason, "CoinGecko HTTP 429");
    assert.deepEqual(calls, [`${geckoApi}/simple/networks/solana/token_price/${quoteToken}`]);
  });

  it("uses the newest exact non-anomalous match across pools and trades", async () => {
    const secondPool = SOL_MINT;
    const secondTrades = `${geckoApi}/networks/solana/pools/${secondPool}/trades`;
    const calls: string[] = [];
    const result = await priceGuard(geckoInput, {
      apiKey: "", now: () => tradedAt + 150_000,
      fetch: (url, init) => {
        if (url === pools) return fixture({ data: [
          geckoTerminal.pools.data[0], { attributes: { address: secondPool } },
        ] })(url, init);
        if (url === secondTrades) return fixture({ data: [
          { attributes: { ...trade, price_to_in_usd: "56", block_timestamp: "2026-12-15T00:08:30Z" } },
          { attributes: { ...trade, block_timestamp: "2026-12-15T00:08:10Z" } },
          { attributes: { ...trade, block_timestamp: "2026-12-15T00:07:10Z" } },
        ] })(url, init);
        return withGeckoTerminal(geckoTerminal.trades, calls)(url, init);
      },
    });
    assert.isTrue(result.allow);
    assert.strictEqual(result.timestampEndpoint, secondTrades);
    assert.strictEqual(result.priceUpdatedAt, "2026-12-15T00:08:10.000Z");
    assert.notInclude(calls, simplePrice);
  });

  it("uses fresh Simple Price for an unmatched primary but refuses it for an unallowlisted mint", async () => {
    const now = tradedAt + 30_000;
    const fallback = { solana: { usd: Number(rawGeckoPrice), last_updated_at: now / 1000 - 3 } };
    const unmatched = { data: [{ attributes: { ...trade, price_to_in_usd: "56" } }] };
    const priced = await priceGuard(geckoInput, {
      apiKey: "", now: () => now, fetch: withGeckoTerminal(unmatched, [], fallback),
    });
    assert.isTrue(priced.allow);
    assert.match(priced.primarySkippedReason, /market timestamp/);

    const mint = geckoTerminal.pools.data[0].attributes.address;
    const calls: string[] = [];
    const refused = await priceGuard({ ...geckoInput, quoteToken: mint }, {
      apiKey: "", now: () => now, fetch: (url, init) => {
        if (url === `${geckoApi}/simple/networks/solana/token_price/${mint}`)
          return fixture({ data: { attributes: { token_prices: { [mint]: rawGeckoPrice } } } })(url, init);
        if (url === pools.replace(SOL_MINT, mint) || url === liquidityPools.replace(SOL_MINT, mint))
          return fixture(geckoTerminal.pools)(url, init);
        return withGeckoTerminal(unmatched, calls, fallback)(url, init);
      },
    });
    assert.isFalse(refused.allow);
    assert.match(refused.reason, /market timestamp/);
    assert.deepEqual(calls, [trades]);
  });

  it("verifies a non-allowlisted price via a liquidity-ranked pool absent from the volume ranking", async () => {
    const mint = geckoTerminal.pools.data[0].attributes.address;
    const liquidityTrades = `${geckoApi}/networks/solana/pools/${SOL_MINT}/trades`;
    const calls: string[] = [];
    const result = await priceGuard({ ...geckoInput, quoteToken: mint }, {
      apiKey: "", now: () => tradedAt + 30_000, fetch: (url, init) => {
        calls.push(String(url));
        if (url === geckoPrice.replace(SOL_MINT, mint))
          return fixture({ data: { attributes: { token_prices: { [mint]: rawGeckoPrice } } } })(url, init);
        if (url === pools.replace(SOL_MINT, mint))
          return fixture(geckoTerminal.pools)(url, init);
        if (url === liquidityPools.replace(SOL_MINT, mint)) return fixture({ data: [
          ...geckoTerminal.pools.data, { attributes: { address: SOL_MINT } },
        ] })(url, init);
        if (url === trades) return fixture({ data: [] })(url, init);
        if (url === liquidityTrades)
          return fixture({ data: [{ attributes: { ...trade, to_token_address: mint } }] })(url, init);
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.isTrue(result.allow);
    assert.strictEqual(result.timestampEndpoint, liquidityTrades);
    assert.strictEqual(calls.filter((url) => url === trades).length, 1);
    assert.notInclude(calls, simplePrice);
  });
});
