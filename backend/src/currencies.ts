// The mints a collection may price its mint in, besides native SOL. The program
// accepts any mint as the registry `currency`; this list is what the backend
// offers and displays. It is the tokenized stocks one issuer has on Solana
// (Backpack Securities), read from Jupiter's verified token list and refreshed
// while the server runs, so a newly issued stock appears without a deploy.
// transfer_checked reads decimals from the mint on chain, so the decimals here
// are display-only. On devnet any valid mint is allowed (test flexibility); on
// mainnet only SOL + this list, so a typo can never become the price.

import { PublicKey } from "@solana/web3.js";
import { config } from "./config.ts";

export const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
// The registry stores Pubkey::default() (all ones in base58) to mean native SOL.
export const SOL_SENTINEL = PublicKey.default.toBase58();

// name = the company or fund ("Nvidia"); issuer = who issued the token.
// icon = this server's path to the token's own logo, set only once the image
// was fetched and checked (see fetchIcon).
export type CurrencyInfo = { mint: string; symbol: string; decimals: number; issuer: string; name?: string; icon?: string };

const ISSUER = "Backpack Securities";
// Offered until the first refresh lands (and if it never does). All Token-2022.
let list: CurrencyInfo[] = [
  { mint: "NVDAVuiB7hwd3m5Wa1JuHNovPaPG6BH1QNztbKFxNjv", symbol: "NVDA", decimals: 6, issuer: ISSUER, name: "Nvidia" },
  { mint: "BLKKYfF41c6xRPrtX1rdYbxLE1xxEdZUnxQsB5hcZ8Nf", symbol: "BLK", decimals: 6, issuer: ISSUER, name: "BlackRock" },
  { mint: "SPYBo66VJPFjh1pXMb9Le53kDYWTK1zzYVDeVRWtsbi", symbol: "SPY", decimals: 6, issuer: ISSUER, name: "SPDR S&P 500 ETF" },
];
let byMint = new Map(list.map((c) => [c.mint, c]));

// Token logos, served from this server so a page never loads an image from a
// host it does not know. The token list names each logo's URL; only the two
// hosts that publish them are fetched (never an address the list could point at
// our own network), and only bytes that are a real PNG, JPEG, WebP or GIF under
// the size cap are kept. Anything else leaves the token without a logo.
const ICON_HOSTS = new Set(["static.datapi.jup.ag", "backpack.exchange"]);
const ICON_MAX_BYTES = 512 * 1024;
const icons = new Map<string, { bytes: Uint8Array; mime: string }>();
export const currencyIcon = (mint: string) => icons.get(mint);

function imageMime(b: Uint8Array): string | null {
  const at = (i: number, ...sig: number[]) => sig.every((v, k) => b[i + k] === v);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  return null;
}

async function fetchIcon(mint: string, url: unknown): Promise<void> {
  if (icons.has(mint) || typeof url !== "string") return;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || !ICON_HOSTS.has(u.hostname)) return;
    const r = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(8000) });
    if (!r.ok || Number(r.headers.get("content-length") ?? 0) > ICON_MAX_BYTES) return;
    const bytes = new Uint8Array(await r.arrayBuffer());
    const mime = imageMime(bytes);
    if (mime && bytes.length <= ICON_MAX_BYTES) icons.set(mint, { bytes, mime });
  } catch {}
}

// Replace the list with the issuer's current stocks: Jupiter's verified tokens
// tagged as that issuer's stocks, Token-2022 only (the one token program the
// payment path handles), deepest liquidity first. A failed or empty fetch keeps
// the list as it was. Returns how many are offered.
export async function refreshCurrencies(): Promise<number> {
  const r = await fetch("https://lite-api.jup.ag/tokens/v2/tag?query=verified");
  const tokens = (await r.json()) as any[];
  if (!r.ok || !Array.isArray(tokens)) throw new Error("token list unavailable (" + r.status + ")");
  const picked = tokens
    .filter((t) => Array.isArray(t.tags) && t.tags.includes("backpack") && t.tags.includes("stocks") && t.tokenProgram === TOKEN_2022_PROGRAM.toBase58())
    .sort((a, b) => (b.liquidity ?? 0) - (a.liquidity ?? 0));
  for (let i = 0; i < picked.length; i += 8) await Promise.all(picked.slice(i, i + 8).map((t) => fetchIcon(t.id, t.icon)));
  const next = picked.map((t): CurrencyInfo => ({
    mint: t.id, symbol: t.symbol, decimals: t.decimals, issuer: ISSUER, name: String(t.name).replace(/ - Backpack Securities$/, ""),
    ...(icons.has(t.id) ? { icon: "/currency/" + t.id + "/icon" } : {}),
  }));
  if (next.length) { list = next; byMint = new Map(next.map((c) => [c.mint, c])); }
  return list.length;
}

export const SOL_INFO: CurrencyInfo = { mint: "SOL", symbol: "SOL", decimals: 9, issuer: "" };

// Is this currency native SOL? ("SOL", empty, or the default-pubkey sentinel.)
export const isSol = (mint: string | null | undefined): boolean =>
  !mint || mint === "SOL" || mint === SOL_SENTINEL;

export function currencyList(): CurrencyInfo[] {
  return list;
}

// Display info for a stored currency mint. SOL for the native case; the known
// entry for a listed mint; a generic entry (symbol = short mint) otherwise, so
// an unknown-but-valid devnet mint still renders.
export function currencyInfo(mint: string | null | undefined): CurrencyInfo {
  if (isSol(mint)) return SOL_INFO;
  return byMint.get(mint!) ?? { mint: mint!, symbol: mint!.slice(0, 4), decimals: 0, issuer: "" };
}

// What a creator or trader may use. SOL is always allowed. A non-SOL currency
// needs `stocks` (geo.ts stockAllowed for this request: the switch and the
// caller's country); then the known mints on mainnet and any valid mint on
// devnet (for tests).
export function isAllowedCurrency(mint: string, stocks: boolean): boolean {
  if (isSol(mint)) return true;
  if (!stocks) return false;
  if (byMint.has(mint)) return true;
  if (config.cluster !== "mainnet") {
    try { new PublicKey(mint); return true; } catch { return false; }
  }
  return false;
}

// All target stock tokens are Token-2022; a mint not in the list (devnet test)
// is also created as Token-2022. Classic SPL is not a target, so default 2022.
export function tokenProgramFor(_mint: string): PublicKey {
  return TOKEN_2022_PROGRAM;
}

// The associated token account for an owner + mint under a token program.
// Hand-derived so the backend needs no @solana/spl-token dependency.
export function ataFor(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM
  )[0];
}
