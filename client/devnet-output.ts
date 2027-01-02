export function explorerLink(kind: "tx" | "address", value: string, endpoint = ""): string {
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  const isLocal = url && ["http:", "https:"].includes(url.protocol) &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  const query = isLocal ? `cluster=custom&customUrl=${encodeURIComponent(endpoint)}` : "cluster=devnet";
  return `https://explorer.solana.com/${kind}/${encodeURIComponent(value)}?${query}`;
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
