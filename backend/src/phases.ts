// Whitelist & gated mint phase helpers: canonical Merkle tree (matching
// programs/iq-inscription-nft/src/lib.rs merkle_root), verified inscribed
// wallet-list loader, SPL + Token-2022 balance lookup, Metaplex Core + Token
// Metadata NFT ownership lookup, and per-wallet phase eligibility evaluation.

import { createHash } from "node:crypto";
import { PublicKey, type Connection } from "@solana/web3.js";
import { config, MPL_CORE } from "./config.ts";
import { TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "./currencies.ts";
import { withConnection } from "./rpcpool.ts";
import { passOf, fetchPass, depositFor, type OnChainPhase } from "./program.ts";
import { db, nowSec, type CollectionRow } from "./db.ts";

export const TOKEN_METADATA_PROGRAM = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
// An ineligible wallet is told only this, never that it is gated out.
export const NOT_ELIGIBLE = "something went wrong, please try again";
const CORE_ASSET_V1_KEY = 1;
const CORE_UPDATE_AUTH_COLLECTION = 2;

const sha = (...parts: Uint8Array[]): Buffer => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

// Parse an inscribed or pasted wallet list. Accepts newline/comma/whitespace
// separated base58 pubkeys, a JSON string array, or JSON { wallets: [...] }.
// Deduplicates while preserving input order so roots remain deterministic.
export function parseWalletList(raw: string): { wallets: string[]; invalid: string[] } {
  let tokens: string[] = [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.wallets) ? parsed.wallets : null;
      if (arr) tokens = arr.map((x) => String(x ?? "").trim()).filter(Boolean);
    } catch {
      // Fall through to plain-text splitting.
    }
  }
  if (!tokens.length && trimmed) {
    tokens = trimmed
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*$/, "").trim())
      .filter(Boolean)
      .flatMap((line) => line.split(/[\s,;]+/))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const seen = new Set<string>();
  const wallets: string[] = [];
  const invalid: string[] = [];
  for (const t of tokens) {
    try {
      const pk = new PublicKey(t).toBase58();
      if (!seen.has(pk)) {
        seen.add(pk);
        wallets.push(pk);
      }
    } catch {
      invalid.push(t);
    }
  }
  return { wallets, invalid };
}

export type MerkleTree = {
  wallets: string[];
  root: Buffer;
  rootHex: string;
  indexByWallet: Map<string, number>;
  proof(wallet: string): number[][] | null;
};

// Sorted-pair SHA-256 tree matching lib.rs merkle_root:
//   leaf = sha256(0x00 || wallet_bytes)
//   node = sha256(0x01 || min(a, b) || max(a, b))
// Odd level nodes duplicate the last element, matching tests/registry.test.ts.
export function buildMerkleTree(wallets: string[]): MerkleTree {
  if (!wallets.length) throw new Error("allowlist must contain at least one wallet");
  const deduped: string[] = [];
  const indexByWallet = new Map<string, number>();
  for (const w of wallets) {
    const canonical = new PublicKey(w).toBase58();
    if (!indexByWallet.has(canonical)) {
      indexByWallet.set(canonical, deduped.length);
      deduped.push(canonical);
    }
  }
  let level: Buffer[] = deduped.map((w) => sha(Buffer.from([0]), new PublicKey(w).toBytes()));
  const levels: Buffer[][] = [level];
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] ?? left;
      const [a, b] = Buffer.compare(left, right) <= 0 ? [left, right] : [right, left];
      next.push(sha(Buffer.from([1]), a, b));
    }
    levels.push((level = next));
  }
  const root = level[0];
  return {
    wallets: deduped,
    root,
    rootHex: root.toString("hex"),
    indexByWallet,
    proof(wallet: string): number[][] | null {
      let canonical: string;
      try {
        canonical = new PublicKey(wallet).toBase58();
      } catch {
        return null;
      }
      let idx = indexByWallet.get(canonical);
      if (idx === undefined) return null;
      return levels.slice(0, -1).map((l) => {
        const sib = l[idx! ^ 1] ?? l[idx!];
        idx = idx! >> 1;
        return Array.from(sib);
      });
    },
  };
}

export function verifyMerkleProof(wallet: string, proof: number[][], expectedRootHex: string): boolean {
  let node: Buffer = sha(Buffer.from([0]), new PublicKey(wallet).toBytes());
  for (const sibArr of proof) {
    const sib = Buffer.from(sibArr);
    const [a, b] = Buffer.compare(node, sib) <= 0 ? [node, sib] : [sib, node];
    node = sha(Buffer.from([1]), a, b);
  }
  return node.toString("hex") === expectedRootHex.toLowerCase();
}

// Verified immutable allowlists cached by `${listSig}:${expectedRootHex}`.
const merkleCache = new Map<string, MerkleTree>();

async function readInscriptionText(listSig: string): Promise<string> {
  // Primary: IQ Gateway cache of the immutable inscription.
  const gwUrl = `${config.gatewayBase.replace(/\/$/, "")}/data/${listSig}`;
  try {
    const r = await fetch(gwUrl, { signal: AbortSignal.timeout(10_000) });
    if (r.ok) {
      const txt = await r.text();
      if (txt.trim()) {
        // Gateway /data may wrap in JSON { data } or return raw inscription text.
        try {
          const parsed = JSON.parse(txt);
          if (typeof parsed?.data === "string") return parsed.data;
        } catch {}
        return txt;
      }
    }
  } catch {}

  // Fallback: direct on-chain read via IQ SDK over our rotating RPC pool.
  const { reader } = await import("@iqlabs-official/solana-sdk");
  const tx: any = await withConnection((cn) =>
    cn.getTransaction(listSig, { maxSupportedTransactionVersion: 1, commitment: "confirmed" })
  );
  if (!tx || tx.meta?.err) throw new Error(`allowlist inscription ${listSig} not found on chain`);
  const d = await reader.readUserInventoryCodeInFromTx(tx, config.verificationReadSpeed);
  const raw = d.data ?? (d.metadata ? JSON.parse(d.metadata).data ?? null : null);
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`allowlist inscription ${listSig} is empty`);
  return raw;
}

export async function fetchVerifiedMerkleTree(
  listSig: string,
  expectedRootHex: string,
  textLoader: (sig: string) => Promise<string> = readInscriptionText
): Promise<MerkleTree> {
  const key = `${listSig}:${expectedRootHex.toLowerCase()}`;
  const cached = merkleCache.get(key);
  if (cached) return cached;

  const text = await textLoader(listSig);
  const { wallets } = parseWalletList(text);
  if (!wallets.length) throw new Error("inscribed allowlist contains no valid wallet addresses");
  const tree = buildMerkleTree(wallets);
  if (tree.rootHex !== expectedRootHex.toLowerCase()) {
    throw new Error("inscribed allowlist does not match the on-chain Merkle root");
  }
  merkleCache.set(key, tree);
  return tree;
}

// Exact JS port of lib.rs metadata_verified_collection: checks MetadataV1 key,
// mint match, strict 0/1 option/bool tags, and verified collection key.
export function metadataVerifiedCollection(data: Uint8Array, mint: PublicKey): PublicKey | null {
  const buf = Buffer.from(data);
  const u32At = (at: number): number | null => (at + 4 <= buf.length ? buf.readUInt32LE(at) : null);
  const tag = (at: number): boolean | null => {
    if (at >= buf.length) return null;
    if (buf[at] === 0) return false;
    if (buf[at] === 1) return true;
    return null;
  };
  if (buf.length < 65 || buf[0] !== 4) return null;
  if (!buf.subarray(33, 65).equals(mint.toBuffer())) return null;
  let at = 65;
  for (let i = 0; i < 3; i++) {
    const len = u32At(at);
    if (len === null || at + 4 + len > buf.length) return null;
    at += 4 + len; // name, symbol, uri
  }
  if (at + 2 > buf.length) return null;
  at += 2; // seller_fee_basis_points
  const hasCreators = tag(at);
  if (hasCreators === null) return null;
  if (hasCreators) {
    const n = u32At(at + 1);
    if (n === null || at + 5 + n * 34 > buf.length) return null;
    at += 5 + n * 34;
  } else {
    at += 1;
  }
  if (tag(at) === null || tag(at + 1) === null) return null;
  at += 2; // primary_sale_happened, is_mutable
  for (let i = 0; i < 2; i++) {
    const t = tag(at);
    if (t === null) return null;
    at += 1 + (t ? 1 : 0); // edition_nonce, token_standard
  }
  const hasCol = tag(at);
  const verified = tag(at + 1);
  if (!hasCol || !verified || at + 34 > buf.length) return null;
  return new PublicKey(buf.subarray(at + 2, at + 34));
}

export function metadataAddress(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("metadata"), TOKEN_METADATA_PROGRAM.toBuffer(), mint.toBuffer()],
    TOKEN_METADATA_PROGRAM
  )[0];
}

// Parse BaseAssetV1 header for Metaplex Core:
//   [0] key = 1 (AssetV1)
//   [1..33] owner (32B)
//   [33] update_authority discriminant = 2 (Collection)
//   [34..66] collection pubkey (32B)
export function coreAssetMatchesCollection(data: Uint8Array, wallet: PublicKey, collection: PublicKey): boolean {
  const buf = Buffer.from(data);
  if (buf.length < 66) return false;
  return (
    buf[0] === CORE_ASSET_V1_KEY &&
    buf.subarray(1, 33).equals(wallet.toBuffer()) &&
    buf[33] === CORE_UPDATE_AUTH_COLLECTION &&
    buf.subarray(34, 66).equals(collection.toBuffer())
  );
}

// Finds the wallet's SPL or Token-2022 token account holding >= minAmount of `mint`.
// getParsedTokenAccountsByOwner({ mint }) automatically searches whichever token
// program (SPL Token or Token-2022) owns the mint.
export async function findHolderTokenAccount(
  wallet: PublicKey,
  mint: PublicKey,
  minAmount: bigint,
  connOverride?: Connection
): Promise<{ account: PublicKey; amount: bigint } | null> {
  const res = await (connOverride
    ? connOverride.getParsedTokenAccountsByOwner(wallet, { mint }, "confirmed")
    : withConnection((cn) => cn.getParsedTokenAccountsByOwner(wallet, { mint }, "confirmed")));

  let best: { account: PublicKey; amount: bigint } | null = null;
  for (const item of res.value) {
    const info = (item.account.data as any)?.parsed?.info;
    const raw = info?.tokenAmount?.amount;
    if (typeof raw !== "string") continue;
    const amount = BigInt(raw);
    if (amount >= minAmount && (!best || amount > best.amount)) {
      best = { account: item.pubkey, amount };
    }
  }
  return best;
}

// Finds a qualifying NFT held by `wallet` in `gateCollection`:
// 1. Metaplex Core AssetV1 (returns { holderNft: asset, holderToken: null })
// 2. Token Metadata NFT with verified collection (returns { holderNft: metadataPda, holderToken: tokenAccount })
export async function findHolderNftAccounts(
  wallet: PublicKey,
  gateCollection: PublicKey,
  connOverride?: Connection
): Promise<{ holderNft: PublicKey; holderToken: PublicKey | null } | null> {
  const run = <T>(fn: (cn: Connection) => Promise<T>) => (connOverride ? fn(connOverride) : withConnection(fn));

  // 1. Metaplex Core check (fast memcmp on key=1 + owner + update_authority=Collection(gateCollection))
  const coreFilter = Buffer.concat([
    Buffer.from([CORE_ASSET_V1_KEY]),
    wallet.toBuffer(),
    Buffer.from([CORE_UPDATE_AUTH_COLLECTION]),
    gateCollection.toBuffer(),
  ]);
  const coreMatches = await run((cn) =>
    cn.getProgramAccounts(MPL_CORE, {
      commitment: "confirmed",
      dataSlice: { offset: 0, length: 66 },
      filters: [{ memcmp: { offset: 0, bytes: coreFilter.toString("base64"), encoding: "base64" } }],
    })
  ).catch(() => []);
  for (const acc of coreMatches) {
    if (coreAssetMatchesCollection(acc.account.data, wallet, gateCollection)) {
      return { holderNft: acc.pubkey, holderToken: null };
    }
  }

  // 2. Token Metadata NFT check (SPL Token + Token-2022 accounts with amount >= 1 & decimals === 0)
  const candidates: Array<{ tokenAccount: PublicKey; mint: PublicKey; metadata: PublicKey }> = [];
  for (const programId of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
    const tokRes = await run((cn) => cn.getParsedTokenAccountsByOwner(wallet, { programId }, "confirmed")).catch(() => ({
      value: [],
    }));
    for (const item of tokRes.value) {
      const info = (item.account.data as any)?.parsed?.info;
      const ta = info?.tokenAmount;
      if (!ta || Number(ta.decimals) !== 0 || BigInt(ta.amount ?? "0") < 1n) continue;
      try {
        const mint = new PublicKey(info.mint);
        candidates.push({ tokenAccount: item.pubkey, mint, metadata: metadataAddress(mint) });
      } catch {}
    }
  }

  for (let i = 0; i < candidates.length; i += 100) {
    const slice = candidates.slice(i, i + 100);
    const infos = await run((cn) => cn.getMultipleAccountsInfo(slice.map((c) => c.metadata), "confirmed"));
    for (let j = 0; j < slice.length; j++) {
      const info = infos[j];
      if (!info || !info.owner.equals(TOKEN_METADATA_PROGRAM)) continue;
      const verified = metadataVerifiedCollection(info.data, slice[j].mint);
      if (verified && verified.equals(gateCollection)) {
        return { holderNft: slice[j].metadata, holderToken: slice[j].tokenAccount };
      }
    }
  }
  return null;
}

const liveInPhaseStmt = db.query<{ n: number }, [string, number]>(
  `SELECT COUNT(*) AS n FROM reservation WHERE slug = ? AND phase_id = ? AND state IN ('reserved','awaiting_submit')`
);
const liveInPhaseForWalletStmt = db.query<{ n: number }, [string, number, string]>(
  `SELECT COUNT(*) AS n FROM reservation WHERE slug = ? AND phase_id = ? AND wallet = ? AND state IN ('reserved','awaiting_submit')`
);

export type PhaseStatus = "live" | "upcoming" | "ended" | "sold_out";

export type PhaseEvaluation = {
  id: number;
  name: string;
  minted: number;
  maxMints: number;
  reserved: number;
  priceLamports: number;
  depositLamports: number;
  startAt: number;
  endAt: number;
  perWallet: number;
  gate: OnChainPhase["gate"];
  gateInfo: OnChainPhase["merkle"] | OnChainPhase["token"] | OnChainPhase["nft"] | null;
  needsPass: boolean;
  status: PhaseStatus;
  open: boolean;
  eligible: boolean | null; // null when no wallet was passed
  reason: string | null;
  hasPass: boolean;
  walletMints: number;
  walletReserved: number;
  holderNft?: string | null;
  holderToken?: string | null;
};

export function phaseWindowStatus(
  phase: OnChainPhase,
  reserved: number,
  now = nowSec()
): { status: PhaseStatus; reason: string | null } {
  if (phase.startAt && now < phase.startAt) return { status: "upcoming", reason: "mint phase has not started yet" };
  if (phase.endAt && now > phase.endAt) return { status: "ended", reason: "mint phase has ended" };
  if (phase.endAt && now + config.reservationTtlSeconds > phase.endAt) {
    return { status: "ended", reason: "the mint phase ends too soon to finish a mint" };
  }
  if (phase.maxMints && phase.minted + reserved >= phase.maxMints) {
    return { status: "sold_out", reason: "every mint in this phase is taken or reserved" };
  }
  return { status: "live", reason: null };
}

export async function evaluatePhase(
  col: CollectionRow,
  phase: OnChainPhase,
  wallet?: string | null,
  deps?: {
    now?: number;
    loadMerkle?: (listSig: string, rootHex: string) => Promise<MerkleTree>;
    loadPass?: (registry: PublicKey, phaseId: number, wallet: PublicKey) => Promise<{ exists: boolean; mints: number }>;
    findToken?: (wallet: PublicKey, mint: PublicKey, minAmount: bigint) => Promise<{ account: PublicKey; amount: bigint } | null>;
    findNft?: (wallet: PublicKey, collection: PublicKey) => Promise<{ holderNft: PublicKey; holderToken: PublicKey | null } | null>;
  }
): Promise<PhaseEvaluation> {
  const now = deps?.now ?? nowSec();
  const reserved = liveInPhaseStmt.get(col.slug, phase.id)?.n ?? 0;
  const { status, reason: windowReason } = phaseWindowStatus(phase, reserved, now);
  const depositLamports = depositFor(phase.price, col.currency_mint);
  const gateInfo = phase.merkle ?? phase.token ?? phase.nft ?? null;

  const base: PhaseEvaluation = {
    id: phase.id,
    name: phaseName(col.slug, phase),
    minted: phase.minted,
    maxMints: phase.maxMints,
    reserved,
    priceLamports: phase.price,
    depositLamports,
    startAt: phase.startAt,
    endAt: phase.endAt,
    perWallet: phase.perWallet,
    gate: phase.gate,
    gateInfo,
    needsPass: phase.needsPass,
    status,
    open: status === "live",
    eligible: wallet ? true : null,
    reason: windowReason,
    hasPass: false,
    walletMints: 0,
    walletReserved: 0,
    holderNft: null,
    holderToken: null,
  };

  if (!wallet) return base;

  const walletPk = new PublicKey(wallet);
  const registryPk = new PublicKey(col.registry);
  base.walletReserved = liveInPhaseForWalletStmt.get(col.slug, phase.id, wallet)?.n ?? 0;

  if (phase.needsPass) {
    const pass = await (deps?.loadPass ?? fetchPass)(registryPk, phase.id, walletPk);
    base.hasPass = pass.exists;
    base.walletMints = pass.mints;
    if (phase.perWallet > 0 && pass.mints + base.walletReserved >= phase.perWallet) {
      base.eligible = false;
      base.reason = base.reason ?? `wallet already reached the ${phase.perWallet}-per-wallet limit for this phase`;
      base.open = false;
      return base;
    }
  }

  if (phase.gate === "merkle" && phase.merkle) {
    if (!base.hasPass) {
      try {
        const tree = await (deps?.loadMerkle ?? fetchVerifiedMerkleTree)(phase.merkle.listSig, phase.merkle.root);
        if (!tree.indexByWallet.has(walletPk.toBase58())) {
          base.eligible = false;
          base.reason = base.reason ?? NOT_ELIGIBLE;
        }
      } catch (e) {
        base.eligible = false;
        base.reason = base.reason ?? `allowlist unavailable: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
  } else if (phase.gate === "token" && phase.token) {
    const held = await (deps?.findToken ?? findHolderTokenAccount)(
      walletPk,
      new PublicKey(phase.token.mint),
      BigInt(phase.token.minAmount)
    );
    if (!held) {
      base.eligible = false;
      base.reason = base.reason ?? "wallet does not hold the required token balance for this phase";
    } else {
      base.holderToken = held.account.toBase58();
    }
  } else if (phase.gate === "nft" && phase.nft) {
    const held = await (deps?.findNft ?? findHolderNftAccounts)(walletPk, new PublicKey(phase.nft.collection));
    if (!held) {
      base.eligible = false;
      base.reason = base.reason ?? "wallet does not hold an NFT from the required collection";
    } else {
      base.holderNft = held.holderNft.toBase58();
      base.holderToken = held.holderToken ? held.holderToken.toBase58() : null;
    }
  }

  if (base.eligible === false) base.open = false;
  return base;
}

// Pick the best active phase when the caller did not name a specific phaseId:
// prefer a live phase the wallet is eligible for (cheapest first; gated ahead of
// open on equal price), else any live open phase, else the first phase.
export function pickActivePhase(evals: PhaseEvaluation[], requestedPhaseId?: number | null): PhaseEvaluation | null {
  if (!evals.length) return null;
  if (requestedPhaseId !== undefined && requestedPhaseId !== null) {
    return evals.find((p) => p.id === requestedPhaseId) ?? null;
  }
  const liveEligible = evals.filter((p) => p.status === "live" && p.eligible !== false);
  if (liveEligible.length) {
    return [...liveEligible].sort((a, b) => {
      if (a.priceLamports !== b.priceLamports) return a.priceLamports - b.priceLamports;
      const aGated = a.gate === "open" ? 1 : 0;
      const bGated = b.gate === "open" ? 1 : 0;
      return aGated - bGated || a.id - b.id;
    })[0];
  }
  const liveOpen = evals.find((p) => p.status === "live" && p.gate === "open");
  if (liveOpen) return liveOpen;
  return evals.find((p) => p.status === "live") ?? evals.find((p) => p.status === "upcoming") ?? evals[0];
}

// ---- phase names ----
// The program stores no name for a phase. The creator's page puts the names in
// a memo instruction of the same admin-signed transaction that adds or updates
// the phases, so a name is exactly as authentic as the phase change it rides
// with, and this table is only a mirror of it.
export const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const MEMO_TAG = "iq-phases:";
const NAME_MAX = 24;
export type PhaseNames = { added: string[]; renamed: Record<string, string> };

export const phaseNamesMemo = (names: PhaseNames): string => MEMO_TAG + JSON.stringify(names);

const GATE_NAME: Record<OnChainPhase["gate"], string> = { open: "Public", merkle: "Wallet list", token: "Token holders", nft: "NFT holders" };
const nameOf = db.query<{ name: string }, [string, number]>("SELECT name FROM phase_name WHERE slug = ? AND phase_id = ?");
const setName = db.query("INSERT INTO phase_name (slug, phase_id, name) VALUES (?1, ?2, ?3) ON CONFLICT(slug, phase_id) DO UPDATE SET name = ?3");
const seenNameTx = db.query<{ one: number }, [string]>("SELECT 1 AS one FROM phase_name_tx WHERE signature = ?");
const markNameTx = db.query("INSERT OR IGNORE INTO phase_name_tx (signature) VALUES (?)");

export function phaseName(slug: string, phase: Pick<OnChainPhase, "id" | "gate">): string {
  return nameOf.get(slug, phase.id)?.name ?? GATE_NAME[phase.gate];
}

const cleanName = (s: unknown): string | null => {
  const t = typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, NAME_MAX) : "";
  return t || null;
};

// Read the names out of a landed phase transaction. Accepted only when the
// transaction succeeded, was signed by the registry admin and touched this
// registry's phases account, so nobody else can name a creator's phases.
export async function recordPhaseNames(col: CollectionRow, signature: string, admin: string, phases: OnChainPhase[]): Promise<number> {
  if (seenNameTx.get(signature)) return 0;
  const tx: any = await withConnection(
    (cn) => cn.getParsedTransaction(signature, { maxSupportedTransactionVersion: 1, commitment: "confirmed" }),
    { retableOnNull: true }
  );
  if (!tx || tx.meta?.err) throw new Error("phase transaction not found or failed");
  const keys: { pubkey: PublicKey; signer: boolean }[] = tx.transaction.message.accountKeys;
  if (!keys.some((k) => k.signer && k.pubkey.toBase58() === admin)) throw new Error("transaction was not signed by the collection admin");
  const phasesAccount = PublicKey.findProgramAddressSync([Buffer.from("phases"), new PublicKey(col.registry).toBuffer()], config.programId)[0].toBase58();
  if (!keys.some((k) => k.pubkey.toBase58() === phasesAccount)) throw new Error("transaction does not touch this collection's phases");
  const memo = tx.transaction.message.instructions
    .map((ix: any) => (ix.programId?.toBase58?.() === MEMO_PROGRAM.toBase58() && typeof ix.parsed === "string" ? ix.parsed : null))
    .find((m: string | null) => m?.startsWith(MEMO_TAG));
  markNameTx.run(signature);
  if (!memo) return 0;
  const names = JSON.parse(memo.slice(MEMO_TAG.length)) as PhaseNames;
  let written = 0;
  for (const [id, raw] of Object.entries(names.renamed ?? {})) {
    const name = cleanName(raw);
    if (name && phases.some((p) => p.id === Number(id))) { setName.run(col.slug, Number(id), name); written++; }
  }
  // Phase ids only ever grow, so the phases this transaction added are the
  // highest ids, in the order they were added.
  const added = (names.added ?? []).map(cleanName);
  const newest = [...phases].sort((a, b) => a.id - b.id).slice(-added.length);
  if (added.length && newest.length === added.length) {
    newest.forEach((p, i) => { if (added[i]) { setName.run(col.slug, p.id, added[i]!); written++; } });
  }
  return written;
}
