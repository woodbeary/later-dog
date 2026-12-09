const PRIVATE_NAME = /(?:^|\.)(?:localhost|local|internal|invalid|test|home|lan|corp)$/;
const ADDRESS_HOST = /^\[[^\]]*\]$|^\d+(?:\.\d+){3}$/;

export function previewTarget(raw: string): URL | null {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || ADDRESS_HOST.test(host) || PRIVATE_NAME.test(host)) return null;
  url.hash = "";
  return url;
}
