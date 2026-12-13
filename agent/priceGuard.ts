import { PublicKey } from "@solana/web3.js";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const PRICE_ATTRIBUTION = "Price data by CoinGecko (https://www.coingecko.com/)";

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

function numberFrom(value: unknown): number | null {
  if (typeof value !== "number" &&
      (typeof value !== "string" || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))) return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

export async function priceGuard(
  input: PriceGuardInput,
  options: PriceOptions = {}
): Promise<PriceDecision> {
  const figures: Omit<PriceDecision, "allow" | "reason"> = {
    deviationBps: null, cgPriceUsd: null, rawPriceUsd: null, fairUsdc: null,
    fetchedAt: null, priceUpdatedAt: null, endpoint: null,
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
    if (key) {
      figures.endpoint = `https://${pro ? "pro-api" : "api"}.coingecko.com/api/v3/onchain/simple/networks/solana/token_price/${mint}`;
      headers[pro ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] = key;
    } else if (id) {
      figures.endpoint = `https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd&include_last_updated_at=true`;
    } else {
      return refuse("Missing CoinGecko data: no keyless price for this mint");
    }

    const response = await request(figures.endpoint, { headers, redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok) {
      figures.fetchedAt = new Date(now()).toISOString();
      return refuse(`CoinGecko HTTP ${response.status}`);
    }
    const body = await response.json();
    const receivedAt = now();
    figures.fetchedAt = new Date(receivedAt).toISOString();
    const attributes = (body as OnchainResponse)?.data?.attributes;
    const simple = (body as SimpleResponse)?.[id];
    const rawPrice = key ? attributes?.token_prices?.[mint] : simple?.usd;
    const rawTimestamp = key ? attributes?.last_trade_timestamp?.[mint] : simple?.last_updated_at;
    figures.cgPriceUsd = numberFrom(rawPrice);
    if (figures.cgPriceUsd === null) return refuse("Missing or invalid CoinGecko price");
    figures.rawPriceUsd = rawPrice as string | number;

    const fairUsdc = quoteAmount * figures.cgPriceUsd;
    const deviationBps = Math.abs(usdcAmount - fairUsdc) / fairUsdc * 10_000;
    if (!Number.isFinite(fairUsdc) || fairUsdc <= 0 || !Number.isFinite(deviationBps))
      return refuse("Invalid fair value or deviation");
    figures.fairUsdc = fairUsdc;
    figures.deviationBps = deviationBps;

    const seconds = numberFrom(rawTimestamp);
    if (!Number.isSafeInteger(seconds) || seconds * 1000 > receivedAt)
      return refuse("Missing or invalid CoinGecko market timestamp");
    figures.priceUpdatedAt = new Date(seconds * 1000).toISOString();
    if (receivedAt - seconds * 1000 > policy.maxPriceAgeSec * 1000) return refuse("CoinGecko price is stale");
    if (deviationBps > policy.maxDeviationBps) return refuse("CoinGecko price gap exceeds owner policy");
    return { allow: true, reason: "Within owner price policy", ...figures };
  } catch {
    return refuse("CoinGecko request or response failed");
  }
}
