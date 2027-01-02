import { PublicKey } from "@solana/web3.js";
import merchants from "./merchants.json";

export function parseApprovedMerchants(input: string): PublicKey[] {
  return input.split(/[\n,]+/).map(value => value.trim()).filter(Boolean).flatMap(value => {
    const named = Object.entries(merchants).find(([name]) => name.toLowerCase() === value.toLowerCase());
    return (named ? [named[1]] : value.split(/\s+/)).map(key => new PublicKey(key));
  });
}
