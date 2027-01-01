export function devnetExplorer(kind: "tx" | "address", value: string): string {
  return `https://explorer.solana.com/${kind}/${encodeURIComponent(value)}?cluster=devnet`;
}

export function redactRpcOutput(message: string, endpoint = ""): string {
  let safe = endpoint ? message.split(endpoint).join("[redacted RPC]") : message;
  safe = safe.replace(/(?:https?|wss?):(?:\/\/|%2f%2f|\\\/\\\/)[^\s"'<>]+/gi, url =>
    /^https:\/\/explorer\.solana\.com\/(tx|address)\/[1-9A-HJ-NP-Za-km-z]+\?cluster=devnet$/.test(url)
      ? url : "[redacted URL]",
  );
  if (!URL.canParse(endpoint)) return safe;
  const { hostname } = new URL(endpoint);
  return hostname ? safe.split(hostname).join("[redacted RPC host]") : safe;
}
