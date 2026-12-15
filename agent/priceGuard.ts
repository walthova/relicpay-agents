import { PublicKey } from "@solana/web3.js";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const PRICE_ATTRIBUTION = "Price data by CoinGecko (https://www.coingecko.com/)";
export const GECKOTERMINAL_ATTRIBUTION = "On-chain price data by GeckoTerminal (https://www.geckoterminal.com/), a CoinGecko product (https://www.coingecko.com/)";
const GECKOTERMINAL_API = "https://api.geckoterminal.com/api/v2";
const POOL_SORTS = ["h24_volume_usd_desc", "h24_volume_usd_liquidity_desc"];
const POOLS_PER_SORT = 3;

const SIMPLE_IDS = new Map([
  [SOL_MINT, "solana"],
  ["JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "jupiter-exchange-solana"],
]);

export type PricePolicy = { maxDeviationBps: number; maxPriceAgeSec: number };
export type PriceGuardInput = {
  quoteToken: string;
  quoteAmount: number;
  usdcAmount: number;
  policy: PricePolicy;
};
export type PriceDecision = {
  allow: boolean;
  reason: string;
  deviationBps: number | null;
  cgPriceUsd: number | null;
  rawPriceUsd: string | number | null;
  fairUsdc: number | null;
  fetchedAt: string | null;
  priceUpdatedAt: string | null;
  endpoint: string | null;
  timestampEndpoint: string | null;
  primaryEndpoint: string | null;
  primarySkippedReason: string | null;
};

type PriceOptions = {
  fetch?: typeof fetch;
  now?: () => number;
  apiKey?: string;
  apiPlan?: string;
};

type OnchainResponse = {
  data?: { attributes?: {
    token_prices?: Record<string, unknown>;
    last_trade_timestamp?: Record<string, unknown>;
  } };
};
type SimpleResponse = Record<string, { usd?: unknown; last_updated_at?: unknown }>;
type PoolResponse = { data?: { attributes?: { address?: unknown } }[] };
type TradesResponse = { data?: { attributes?: {
  block_timestamp?: unknown;
  from_token_address?: unknown;
  to_token_address?: unknown;
  price_from_in_usd?: unknown;
  price_to_in_usd?: unknown;
  is_anomalous?: unknown;
} }[] };
class PriceSourceError extends Error {}

export function priceAttribution(endpoint: string | null): string {
  return endpoint?.startsWith(GECKOTERMINAL_API + "/") ? GECKOTERMINAL_ATTRIBUTION : PRICE_ATTRIBUTION;
}

function numberFrom(value: unknown): number | null {
  if (typeof value !== "number" &&
      (typeof value !== "string" || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))) return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

async function newestMatchingTrade(get: (url: string) => Promise<Response>, mint: string, price: unknown) {
  const rankings = await Promise.allSettled(POOL_SORTS.map(async (sort) => {
    const pools = await get(`${GECKOTERMINAL_API}/networks/solana/tokens/${mint}/pools?page=1&sort=${sort}`);
    if (!pools.ok) throw new PriceSourceError(`GeckoTerminal pools HTTP ${pools.status}`);
    const rows = (await pools.json() as PoolResponse)?.data;
    if (!Array.isArray(rows) || !rows.length) throw new PriceSourceError("Missing GeckoTerminal pools for price timestamp");
    return rows.slice(0, POOLS_PER_SORT).map((pool) => pool?.attributes?.address)
      .filter((address): address is string => typeof address === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address));
  }));
  const addresses = new Set(rankings.flatMap((ranking) => ranking.status === "fulfilled" ? ranking.value : []));
  if (!addresses.size) {
    const first = rankings.find((ranking) => ranking.status === "rejected");
    if (first?.status === "rejected") throw first.reason;
    throw new PriceSourceError("Missing valid GeckoTerminal pool addresses for price timestamp");
  }
  const results = await Promise.allSettled([...addresses].map(async (address) => {
    const endpoint = `${GECKOTERMINAL_API}/networks/solana/pools/${address}/trades`;
    const response = await get(endpoint);
    if (!response.ok) throw new PriceSourceError(`GeckoTerminal trades HTTP ${response.status}`);
    const trades = (await response.json() as TradesResponse)?.data;
    if (!Array.isArray(trades)) throw new PriceSourceError("Invalid GeckoTerminal trades response");
    let seconds: number | null = null;
    for (const row of trades) {
      const trade = row?.attributes;
      if (trade?.is_anomalous !== false ||
          !((trade.from_token_address === mint && trade.price_from_in_usd === price) ||
            (trade.to_token_address === mint && trade.price_to_in_usd === price))) continue;
      const timestamp = trade.block_timestamp;
      if (typeof timestamp !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(timestamp)) continue;
      const ms = Date.parse(timestamp);
      if (Number.isFinite(ms) && new Date(ms).toISOString() === timestamp.replace("Z", ".000Z") &&
          (seconds === null || ms / 1000 > seconds)) seconds = ms / 1000;
    }
    return { seconds, endpoint };
  }));
  let newest: { seconds: number; endpoint: string } | null = null;
  for (const result of results) {
    if (result.status === "fulfilled" && result.value.seconds !== null &&
        (!newest || result.value.seconds > newest.seconds)) newest = result.value;
  }
  if (!newest && results.every((result) => result.status === "rejected")) {
    const first = results[0];
    if (first.status === "rejected") throw first.reason;
  }
  return newest;
}

export async function priceGuard(
  input: PriceGuardInput,
  options: PriceOptions = {}
): Promise<PriceDecision> {
  const figures: Omit<PriceDecision, "allow" | "reason"> = {
    deviationBps: null, cgPriceUsd: null, rawPriceUsd: null, fairUsdc: null,
    fetchedAt: null, priceUpdatedAt: null, endpoint: null, timestampEndpoint: null,
    primaryEndpoint: null, primarySkippedReason: null,
  };
  const refuse = (reason: string): PriceDecision => ({ allow: false, reason, ...figures });

  try {
    const { quoteToken, quoteAmount, usdcAmount, policy } = input;
    const {
      fetch: request = globalThis.fetch,
      now = Date.now,
      apiKey = process.env.COINGECKO_API_KEY,
      apiPlan = process.env.COINGECKO_API_PLAN,
    } = options;
    if (!Number.isFinite(quoteAmount) || quoteAmount <= 0 ||
        !Number.isFinite(usdcAmount) || usdcAmount <= 0) return refuse("Invalid quote amounts");
    if (!policy || !Number.isFinite(policy.maxDeviationBps) || policy.maxDeviationBps < 0 ||
        !Number.isFinite(policy.maxPriceAgeSec) || policy.maxPriceAgeSec <= 0) return refuse("Invalid owner policy");
    if (typeof quoteToken !== "string") return refuse("Invalid Solana quote mint");
    let mint: string;
    try {
      mint = new PublicKey(quoteToken).toBase58();
    } catch {
      return refuse("Invalid Solana quote mint");
    }

    const key = apiKey?.trim();
    const id = SIMPLE_IDS.get(mint);
    const pro = apiPlan === "pro";
    const headers: Record<string, string> = {};
    const get = (url: string) => request(url, { headers, redirect: "error", signal: AbortSignal.timeout(5000) });
    if (key) {
      figures.endpoint = `https://${pro ? "pro-api" : "api"}.coingecko.com/api/v3/onchain/simple/networks/solana/token_price/${mint}`;
      headers[pro ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] = key;
    } else {
      figures.endpoint = `${GECKOTERMINAL_API}/simple/networks/solana/token_price/${mint}`;
    }

    const observe = async (source: "onchain" | "geckoterminal" | "simple"): Promise<string | null> => {
      const response = await get(figures.endpoint);
      figures.fetchedAt = new Date(now()).toISOString();
      if (!response.ok) return `CoinGecko HTTP ${response.status}`;
      const body = await response.json();
      const attributes = (body as OnchainResponse)?.data?.attributes;
      const simple = (body as SimpleResponse)?.[id];
      const rawPrice = source === "simple" ? simple?.usd : attributes?.token_prices?.[mint];
      const rawTimestamp = source === "simple" ? simple?.last_updated_at : attributes?.last_trade_timestamp?.[mint];
      let seconds = numberFrom(rawTimestamp);
      figures.cgPriceUsd = numberFrom(rawPrice);
      if (figures.cgPriceUsd === null) return "Missing or invalid CoinGecko price";
      figures.rawPriceUsd = rawPrice as string | number;
      const fairUsdc = quoteAmount * figures.cgPriceUsd;
      const deviationBps = Math.abs(usdcAmount - fairUsdc) / fairUsdc * 10_000;
      if (!Number.isFinite(fairUsdc) || fairUsdc <= 0 || !Number.isFinite(deviationBps))
        return "Invalid fair value or deviation";
      figures.fairUsdc = fairUsdc;
      figures.deviationBps = deviationBps;

      if (source === "geckoterminal" && rawTimestamp === undefined) {
        const matchingTrade = await newestMatchingTrade(get, mint, rawPrice);
        seconds = matchingTrade?.seconds ?? null;
        figures.timestampEndpoint = matchingTrade?.endpoint ?? null;
      }
      const checkedAt = now();
      if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds * 1000 > checkedAt)
        return "Missing or invalid CoinGecko market timestamp";
      figures.priceUpdatedAt = new Date(seconds * 1000).toISOString();
      return checkedAt - seconds * 1000 > policy.maxPriceAgeSec * 1000 ? "CoinGecko price is stale" : null;
    };
    let failure: string | null;
    try {
      failure = await observe(key ? "onchain" : "geckoterminal");
    } catch (error) {
      failure = error instanceof PriceSourceError ? error.message : "CoinGecko request or response failed";
    }
    if (!key && id && failure && failure !== "Invalid fair value or deviation") {
      Object.assign(figures, {
        primaryEndpoint: figures.endpoint, primarySkippedReason: failure,
        endpoint: `https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd&include_last_updated_at=true`,
        cgPriceUsd: null, rawPriceUsd: null, fairUsdc: null, deviationBps: null,
        fetchedAt: null, priceUpdatedAt: null, timestampEndpoint: null,
      });
      failure = await observe("simple");
    }
    if (failure) return refuse(failure);
    if (figures.deviationBps > policy.maxDeviationBps) return refuse("CoinGecko price gap exceeds owner policy");
    return { allow: true, reason: "Within owner price policy", ...figures };
  } catch {
    return refuse("CoinGecko request or response failed");
  }
}
