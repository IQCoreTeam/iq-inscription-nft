// The HTTP surface: reserve, canonical metadata, mint (verify + co-sign), the
// public auditor, and read-only collection views. Holds the registrar key and
// the RPC pool; neither reaches a browser.

import nacl from "tweetnacl";
import { shuffleMessage } from "./shuffle.ts";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { createHash, randomBytes } from "node:crypto";
import { PublicKey, Connection, Transaction, TransactionInstruction } from "@solana/web3.js";
import { config } from "./config.ts";
import { rarityOf } from "./rarity.ts";
import { db, nowSec, type CollectionRow, type ReservationRow } from "./db.ts";
import { getCollection, getItem, heldBy, listCollections, mintedIndices, mirrorPhasePrice, publicView } from "./collections.ts";
import { reserve, ReserveError } from "./allocator.ts";
import { getReservation, markAwaitingSubmit, markCancelled, markLanded, markRejected, touchReservation } from "./reservations.ts";
import {
  buildAddPhaseIx,
  buildRemovePhaseIx,
  buildUpdatePhaseIx,
  fetchPass,
  fetchPhases,
  fetchRegistry,
  isMinted,
  passOf,
  registryOf,
  royaltyBps,
  type PhaseConfigInput,
} from "./program.ts";
import {
  evaluatePhase,
  fetchVerifiedMerkleTree,
  findHolderNftAccounts,
  findHolderTokenAccount,
  pickActivePhase,
  MEMO_PROGRAM,
  phaseNamesMemo,
  recordPhaseNames,
  type PhaseNames,
} from "./phases.ts";
import { verifyItem, verifySingle } from "./verifier.ts";
import { buildClaimPassTx, coSignRegisterItem, coSignRegisterSingle } from "./cosigner.ts";
import { buildMetadata } from "./metadata.ts";
import { validateItemIndices, stageCollection, uploadItems, finishStage, buildDeploy, recordCollection, deployCharge, buildCollectionJson, imgUrl, type DeploySpec, type StageItem, type ManifestItem, type Staged } from "./creator.ts";
import { isAllowedCurrency, isSol, currencyList, currencyInfo, currencyIcon, refreshCurrencies } from "./currencies.ts";
import { countryOf, stockAllowed } from "./geo.ts";
import { reconcile, type ReconcileReport } from "./reconciler.ts";
import { reap } from "./reaper.ts";
import { startTensorPoller, recentSales, activeListings, recentListings, marketSummary, tensorDiag } from "./tensor.ts";
import { buildListTx, buildBuyTx, buildDelistTx } from "./tensor-trade.ts";
import { poolStats } from "./rpcpool.ts";
import { manifestReference, parseStorageReferences, StorageReferenceError, verifyStorageReference } from "./creator-storage.ts";

export const app = new Hono();
app.use(
  "*",
  cors({
    origin: (origin) => {
      if (config.corsOrigins.includes("*")) return origin || "*";
      if (config.corsOrigins.includes(origin)) return origin;
      // Dev convenience: on devnet, allow localhost so a branch can be tested
      // from a local static server. Never on mainnet.
      if (config.cluster === "devnet" && origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
      return null;
    },
  }),
);

let lastReconcile: ReconcileReport | null = null;

function isPubkey(s: unknown): s is string {
  if (typeof s !== "string") return false;
  try {
    new PublicKey(s);
    return true;
  } catch {
    return false;
  }
}
const isSig = (s: unknown): s is string => typeof s === "string" && s.length >= 80 && s.length <= 90;

// Per-IP reserve rate limit, sliding minute.
const hits = new Map<string, number[]>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const arr = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > config.reservePerIpPerMinute;
}
// Behind Cloudflare the proxy's peer is an edge node shared by many users, so
// the caller's own address is CF-Connecting-IP.
const clientIp = (c: Context) => c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for")?.split(",")[0].trim() || c.req.header("x-real-ip") || "local";

// A stock-priced collection does not exist for a caller who may not use its
// currency, whether by region or because the currency is no longer offered:
// every route resolves its collection through here, so lists, pages,
// reservations and the mint co-sign all answer as if it was never made.
const visible = (c: Context, col: CollectionRow) => isAllowedCurrency(col.currency_mint ?? "SOL", stockAllowed(c));
function colFor(c: Context, slug = c.req.param("slug")): CollectionRow | null {
  const col = getCollection(slug);
  return col && visible(c, col) ? col : null;
}

// country + stocks echo what this caller's request resolved to (geo.ts), so the
// fence can be checked from any location with one request.
app.get("/health", (c) => c.json({ ok: true, cluster: config.cluster, programId: config.programId.toBase58(), country: countryOf(c), stocks: stockAllowed(c) }));

app.get("/c", (c) => c.json({ collections: listCollections().filter((col) => visible(c, col)).map(publicView) }));

app.get("/c/:slug", (c) => {
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  return c.json({ ...publicView(col), mintedIndices: mintedIndices(col.slug) });
});

// What phases exist on chain and whether the connected wallet qualifies right
// now. Keeps the existing top-level shape (open, reason, priceLamports,
// depositLamports, treasury) for older clients while adding phaseId, gate info,
// pass status, and the full phases[] list for the whitelist UI.
app.get("/c/:slug/phase", async (c) => {
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  if (col.max_supply === 0) return c.json({ open: false, reason: "this collection has no items to reserve", phases: [] });
  const walletQ = c.req.query("wallet");
  if (walletQ !== undefined && walletQ !== "" && !isPubkey(walletQ)) {
    return c.json({ error: "wallet must be a base58 pubkey" }, 400);
  }
  const wallet = walletQ || null;
  const phaseIdQ = c.req.query("phaseId");
  const requestedPhaseId = phaseIdQ !== undefined && phaseIdQ !== "" ? Number(phaseIdQ) : null;
  if (requestedPhaseId !== null && (!Number.isInteger(requestedPhaseId) || requestedPhaseId < 0 || requestedPhaseId > 255)) {
    return c.json({ error: "phaseId must be an integer 0..255" }, 400);
  }
  try {
    const onChain = await fetchPhases(new PublicKey(col.registry));
    const evals = await Promise.all(onChain.map((p) => evaluatePhase(col, p, wallet)));
    const active = pickActivePhase(evals, requestedPhaseId);
    const openPublic = onChain.find((p) => p.gate === "open");
    if (openPublic) mirrorPhasePrice(col, openPublic);
    if (!active) {
      return c.json({
        open: false,
        reason: requestedPhaseId !== null ? `phase ${requestedPhaseId} not found` : "no open mint phase right now",
        priceLamports: col.price_lamports,
        depositLamports: col.deposit_lamports,
        treasury: col.treasury,
        phaseId: null,
        phases: evals,
      });
    }
    return c.json({
      open: active.open,
      reason: active.reason,
      priceLamports: active.priceLamports,
      depositLamports: active.depositLamports,
      treasury: col.treasury,
      phaseId: active.id,
      gate: active.gate,
      gateInfo: active.gateInfo,
      needsPass: active.needsPass,
      hasPass: active.hasPass,
      perWallet: active.perWallet,
      walletMints: active.walletMints,
      eligible: active.eligible,
      phases: evals,
    });
  } catch (e) {
    console.error("[phase]", e);
    return c.json({ error: "phase check failed" }, 503);
  }
});

// Build an unsigned claim_pass transaction for a Merkle or per-wallet phase.
// The burner (payer) signs and pays the small Pass rent with zero extra popup;
// for a Merkle phase the backend loads the verified inscribed wallet list and
// computes the proof against the on-chain root.
app.post("/c/:slug/claim-pass", async (c) => {
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  if (col.max_supply === 0) return c.json({ error: "single collections have no phases" }, 400);
  const body = await c.req.json().catch(() => ({}));
  if (!isPubkey(body.wallet)) return c.json({ error: "wallet must be a base58 pubkey" }, 400);
  const payer = body.payer ? body.payer : body.wallet;
  if (!isPubkey(payer)) return c.json({ error: "payer must be a base58 pubkey" }, 400);
  const phaseId = Number(body.phaseId);
  if (!Number.isInteger(phaseId) || phaseId < 0 || phaseId > 255) {
    return c.json({ error: "phaseId must be an integer 0..255" }, 400);
  }
  try {
    const registry = new PublicKey(col.registry);
    const walletPk = new PublicKey(body.wallet);
    const phases = await fetchPhases(registry);
    const phase = phases.find((p) => p.id === phaseId);
    if (!phase) return c.json({ error: `phase ${phaseId} not found` }, 404);
    if (!phase.needsPass) return c.json({ error: "this phase does not require a pass" }, 400);
    const now = nowSec();
    if (phase.startAt && now < phase.startAt) return c.json({ error: "mint phase has not started yet" }, 403);
    if (phase.endAt && now > phase.endAt) return c.json({ error: "mint phase has ended" }, 403);

    const existing = await fetchPass(registry, phaseId, walletPk);
    if (existing.exists) {
      return c.json({ alreadyClaimed: true, pass: passOf(registry, phaseId, walletPk).toBase58(), mints: existing.mints });
    }

    let proof: number[][] = [];
    if (phase.gate === "merkle" && phase.merkle) {
      const tree = await fetchVerifiedMerkleTree(phase.merkle.listSig, phase.merkle.root);
      const found = tree.proof(body.wallet);
      if (!found) return c.json({ error: "wallet is not on the allowlist for this phase" }, 403);
      proof = found;
    }

    const built = await buildClaimPassTx({
      registry,
      phaseId,
      wallet: walletPk,
      payer: new PublicKey(payer),
      proof,
    });
    return c.json({ alreadyClaimed: false, ...built });
  } catch (e) {
    console.error("[claim-pass]", e);
    return c.json({ error: e instanceof Error ? e.message : "claim-pass failed" }, 502);
  }
});

// Items are public before mint (the images sit on Arweave), so the page can
// render the grid. Paged; names and Arweave ids only.
app.get("/c/:slug/items", (c) => {
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  const offset = Math.max(0, Number(c.req.query("offset") ?? 0) || 0);
  const limit = Math.min(Math.max(1, Number(c.req.query("limit") ?? 60) || 60), 500);
  const rows = db
    .query<{ item_index: number; name: string; arweave_id: string; image_mime: string }, [string, number, number]>(
      "SELECT item_index, name, arweave_id, image_mime FROM item WHERE slug = ? ORDER BY item_index LIMIT ? OFFSET ?"
    )
    .all(col.slug, limit, offset);
  const minted = new Set(mintedIndices(col.slug));
  // Asset address + inscribed image per minted index, so the client can link a
  // minted cell to the on-chain viewer and show the on-chain image. Only minted
  // items have a slot row; unminted art stays sealed (no image url).
  // The client renders a minted image from its inscription (gateway /img/{C})
  // with the gateway host it already knows for the cluster, so only the
  // signature is sent here.
  const slotByIndex = new Map<number, { asset: string; owner: string; inscriptionSig: string }>();
  for (const s of db
    .query<{ item_index: number; asset: string; owner: string; inscription_sig: string }, [string]>("SELECT item_index, asset, owner, inscription_sig FROM slot WHERE slug = ?")
    .all(col.slug))
    slotByIndex.set(s.item_index, { asset: s.asset, owner: s.owner, inscriptionSig: s.inscription_sig });
  // Trait rarity (rank + tier) only for minted items: a sealed item's tier
  // would tell sequential-mint buyers what is coming next.
  const rarity = rarityOf(col.slug);
  return c.json({
    hasRarity: rarity !== null,
    items: rows.map((r) => {
      const s = slotByIndex.get(r.item_index), isMinted = minted.has(r.item_index);
      const rr = isMinted && rarity ? rarity.get(r.item_index) : null;
      return { index: r.item_index, name: r.name, arweaveId: r.arweave_id, mime: r.image_mime, minted: isMinted, asset: s?.asset ?? null, owner: s?.owner ?? null, inscriptionSig: s?.inscriptionSig ?? null, rarity: rr ? { rank: rr.rank, tier: rr.tier } : null };
    }),
    total: col.max_supply,
  });
});

// One-way, idempotent transition. Replaying an authorized message must never
// rewind a shuffle that has already started.
app.post("/c/:slug/shuffle", bodyLimit({ maxSize: 2048 }), async (c) => {
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  if (!col.max_supply) return c.json({ error: "an edition collection is required" }, 400);
  const { admin, expires, signature } = (await c.req.json().catch(() => null)) ?? {};
  const now = nowSec();
  if (!isPubkey(admin) || !Number.isSafeInteger(expires) || expires <= now || expires > now + 300 ||
      typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) {
    return c.json({ error: "expected an admin signature expiring within five minutes" }, 400);
  }
  if (!nacl.sign.detached.verify(shuffleMessage(config.cluster, col.registry, expires),
      Buffer.from(signature, "base64"), new PublicKey(admin).toBytes())) {
    return c.json({ error: "invalid shuffle signature" }, 403);
  }
  const registry = registryOf(new PublicKey(col.core_collection));
  if (registry.toBase58() !== col.registry) return c.json({ error: "registry mismatch" }, 409);
  const chain = await fetchRegistry(registry, "finalized");
  if (chain.admin !== admin) return c.json({ error: "registry admin signature required" }, 403);
  if (nowSec() >= expires) return c.json({ error: "shuffle signature expired" }, 400);
  if (chain.maxSupply !== col.max_supply || chain.shuffleCommit !== col.shuffle_commit ||
      !/^[0-9a-f]{64}$/.test(col.shuffle_seed) ||
      createHash("sha256").update(Buffer.from(col.shuffle_seed, "hex")).digest("hex") !== chain.shuffleCommit) {
    return c.json({ error: "collection does not match the committed shuffle" }, 409);
  }
  db.transaction(() => {
    const result = db.run("UPDATE collection SET sequential = 0, cursor = 0 WHERE slug = ? AND sequential = 1", [col.slug]);
    if (result.changes) db.run("DELETE FROM returned WHERE slug = ?", [col.slug]);
  }).immediate();
  return c.json({ registry: col.registry, sequential: false });
});

app.post("/c/:slug/reserve", async (c) => {
  if (rateLimited(clientIp(c))) return c.json({ error: "rate limited" }, 429);
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  if (!isPubkey(body.wallet) || !isPubkey(body.burner)) return c.json({ error: "wallet and burner must be base58 pubkeys" }, 400);
  const phaseId = body.phaseId !== undefined && body.phaseId !== null ? Number(body.phaseId) : null;
  if (phaseId !== null && (!Number.isInteger(phaseId) || phaseId < 0 || phaseId > 255)) {
    return c.json({ error: "phaseId must be an integer 0..255" }, 400);
  }
  try {
    return c.json(await reserve(col, body.wallet, body.burner, typeof body.depositSig === "string" ? body.depositSig : null, phaseId));
  } catch (e) {
    if (e instanceof ReserveError) return c.json({ error: e.message }, e.status as any);
    console.error("[reserve]", e);
    return c.json({ error: "reserve failed" }, 500);
  }
});

app.post("/c/:slug/reserve/touch", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (typeof body?.reservationId !== "string") return c.json({ error: "reservationId required" }, 400);
  const expiresAt = touchReservation(body.reservationId);
  return c.json(expiresAt == null ? { ok: false, reason: "not reserved" } : { ok: true, expiresAt });
});

// Give up a still-`reserved` item. The deposit is not refunded.
app.post("/c/:slug/reserve/cancel", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const r = typeof body?.reservationId === "string" ? getReservation(body.reservationId) : null;
  if (!r) return c.json({ ok: false, reason: "not found" });
  if (r.state !== "reserved") return c.json({ ok: false, reason: r.state });
  markCancelled(r);
  return c.json({ ok: true, released: true });
});

// The canonical metadata for (item, C): the exact bytes the minter must inscribe as M.
app.get("/c/:slug/json/:index", (c) => {
  const col = colFor(c);
  const index = Number(c.req.param("index"));
  const sig = c.req.query("c");
  if (!col) return c.json({ error: "not found" }, 404);
  if (!isSig(sig)) return c.json({ error: "c (base58 inscription signature) required" }, 400);
  const item = getItem(col.slug, index);
  if (!item) return c.json({ error: "index out of range" }, 404);
  return c.body(buildMetadata(col, item, sig), 200, { "content-type": "application/json" });
});

// Resolve the pass + live holding accounts needed by register_item for r.phase_id.
async function resolveGateForMint(
  col: CollectionRow,
  r: ReservationRow
): Promise<{ pass: PublicKey | null; holderNft: PublicKey | null; holderToken: PublicKey | null }> {
  const registry = new PublicKey(col.registry);
  const owner = new PublicKey(r.wallet);
  const phases = await fetchPhases(registry);
  const phase = phases.find((p) => p.id === r.phase_id);
  if (!phase) throw new ReserveError(409, `phase ${r.phase_id} no longer exists on chain`);

  let pass: PublicKey | null = null;
  if (phase.needsPass) {
    const found = await fetchPass(registry, phase.id, owner);
    if (!found.exists) throw new ReserveError(409, "mint pass not claimed yet; call /claim-pass first");
    if (phase.perWallet > 0 && found.mints >= phase.perWallet) {
      throw new ReserveError(403, `wallet already reached the ${phase.perWallet}-per-wallet limit for this phase`);
    }
    pass = passOf(registry, phase.id, owner);
  }

  let holderNft: PublicKey | null = null;
  let holderToken: PublicKey | null = null;
  if (phase.gate === "token" && phase.token) {
    const held = await findHolderTokenAccount(owner, new PublicKey(phase.token.mint), BigInt(phase.token.minAmount));
    if (!held) throw new ReserveError(403, "wallet no longer holds the required token balance for this phase");
    holderToken = held.account;
  } else if (phase.gate === "nft" && phase.nft) {
    const held = await findHolderNftAccounts(owner, new PublicKey(phase.nft.collection));
    if (!held) throw new ReserveError(403, "wallet no longer holds an NFT from the required collection");
    holderNft = held.holderNft;
    holderToken = held.holderToken;
  }
  return { pass, holderNft, holderToken };
}

app.post("/c/:slug/mint", async (c) => {
  const t0 = Date.now();
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  const { reservationId, inscriptionSig, metaSig, asset } = body ?? {};
  if (typeof reservationId !== "string") return c.json({ error: "reservationId required" }, 400);
  const r = getReservation(reservationId);
  if (!r || r.slug !== col.slug) return c.json({ error: "reservation not found" }, 404);
  const tag = `[mint] ${col.slug} #${r.item_index} resv=${reservationId.slice(0, 8)}`;
  const item = getItem(col.slug, r.item_index)!;

  if (r.state === "confirmed") return c.json({ status: "confirmed", index: r.item_index });
  if (r.state !== "reserved" && r.state !== "awaiting_submit") return c.json({ error: `reservation is ${r.state}` }, 409);
  if (r.expires_at < nowSec()) return c.json({ error: "reservation expired" }, 409);

  // Replay: already verified, re-issue with a fresh blockhash. No new verification.
  if (r.state === "awaiting_submit") {
    try {
      const gate = await resolveGateForMint(col, r);
      const co = await coSignRegisterItem(col, item, r, r.inscription_sig!, r.meta_sig!, r.asset!, gate);
      console.log(`${tag} path=replay ${Date.now() - t0}ms`);
      return c.json({ ...co, index: r.item_index, replay: true });
    } catch (e) {
      if (e instanceof ReserveError) return c.json({ error: e.message }, e.status as any);
      console.error(`${tag} replay gate error`, e);
      return c.json({ error: "phase gate check failed" }, 503);
    }
  }

  if (!isSig(inscriptionSig) || !isSig(metaSig)) return c.json({ error: "inscriptionSig and metaSig (base58) required" }, 400);
  if (!isPubkey(asset)) return c.json({ error: "asset must be a base58 pubkey" }, 400);

  const tv = Date.now();
  const result = await verifyItem(r, col, item, inscriptionSig, metaSig);
  if (!result.pass) {
    if (result.retry) {
      // Not a verdict: the chain could not be read. Keep the reservation, let the
      // client try again (touch keeps it alive).
      console.warn(`${tag} VERIFY-UNAVAILABLE verify=${Date.now() - tv}ms reason="${result.reason}"`);
      return c.json({ error: "verification unavailable, retry", reason: result.reason }, 503);
    }
    console.error(`${tag} VERIFY-REJECT verify=${Date.now() - tv}ms reason="${result.reason}"`);
    markRejected(r);
    return c.json({ error: "verification failed", reason: result.reason }, 400);
  }
  let gate: { pass: PublicKey | null; holderNft: PublicKey | null; holderToken: PublicKey | null };
  try {
    gate = await resolveGateForMint(col, r);
  } catch (e) {
    if (e instanceof ReserveError) return c.json({ error: e.message }, e.status as any);
    console.error(`${tag} gate check error`, e);
    return c.json({ error: "phase gate check failed" }, 503);
  }
  markAwaitingSubmit(r.id, inscriptionSig, metaSig, asset);
  const co = await coSignRegisterItem(col, item, r, inscriptionSig, metaSig, asset, gate);
  console.log(`${tag} path=first verify=${Date.now() - tv}ms total=${Date.now() - t0}ms`);
  return c.json({ ...co, index: r.item_index });
});

// The client reports that its register tx landed. The registry bitmap is the
// truth: if the index is sold, the reservation is confirmed and its slot
// mirrored right away (grid, My NFTs, the wallet's open-reservation count)
// instead of at the next reconcile. 202 = not visible yet, call again.
app.post("/c/:slug/mint/landed", async (c) => {
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  const r = typeof body?.reservationId === "string" ? getReservation(body.reservationId) : null;
  if (!r || r.slug !== col.slug) return c.json({ error: "reservation not found" }, 404);
  if (r.state === "confirmed") return c.json({ status: "confirmed", index: r.item_index, asset: r.asset });
  if (r.state !== "awaiting_submit") return c.json({ error: `reservation is ${r.state}` }, 409);
  let bitmap: Uint8Array;
  try { bitmap = (await fetchRegistry(new PublicKey(col.registry))).bitmap; }
  catch { return c.json({ error: "registry unavailable, retry" }, 503); }
  if (!isMinted(bitmap, r.item_index)) return c.json({ status: "pending", index: r.item_index }, 202);
  markLanded(r);
  console.log(`[landed] ${col.slug} #${r.item_index} resv=${r.id.slice(0, 8)}`);
  return c.json({ status: "confirmed", index: r.item_index, asset: r.asset });
});

// Every minted item a wallet holds, across collections (My NFTs).
app.get("/owner/:wallet", (c) => {
  const wallet = c.req.param("wallet");
  if (!isPubkey(wallet)) return c.json({ error: "wallet must be a base58 pubkey" }, 400);
  const items = heldBy(wallet).filter((r) => colFor(c, r.slug)).map((r) => {
    const rr = rarityOf(r.slug)?.get(r.item_index);
    return { slug: r.slug, collectionName: r.col_name, index: r.item_index, name: r.name, asset: r.asset, inscriptionSig: r.inscription_sig, registeredAt: r.registered_at, rarity: rr ? { rank: rr.rank, tier: rr.tier } : null };
  });
  return c.json({ items });
});

// Single NFT from the user's own inscription into the global collection.
app.post("/single/mint", async (c) => {
  const col = getCollection(config.singleSlug);
  if (!col) return c.json({ error: "single-NFT collection not configured" }, 500);
  const body = await c.req.json().catch(() => ({}));
  const { wallet, burner, inscriptionSig, metaSig, asset, name } = body ?? {};
  if (!isPubkey(wallet) || !isPubkey(burner) || !isPubkey(asset)) return c.json({ error: "wallet, burner, asset must be base58 pubkeys" }, 400);
  if (!isSig(inscriptionSig) || !isSig(metaSig)) return c.json({ error: "inscriptionSig and metaSig (base58) required" }, 400);
  if (typeof name !== "string" || name.length === 0 || Buffer.byteLength(name) > 80) return c.json({ error: "name must be 1..80 bytes" }, 400);
  const result = await verifySingle(wallet, burner, inscriptionSig, metaSig);
  if (!result.pass) return c.json({ error: result.retry ? "verification unavailable, retry" : "verification failed", reason: result.reason }, result.retry ? 503 : 400);
  return c.json(await coSignRegisterSingle(col, { wallet, burner, inscriptionSig, metaSig, name, asset }));
});

// ── Creator wizard: stage (Arweave + manifest; shuffle seed stays server-side)
//    -> the creator inscribes the returned bytes -> deploy (one tx incl. the
//    fee) -> finalize (DB rows after it lands). Staging holds the seed in memory
//    only, keyed by stagingId; a restart loses in-flight deploys (creator restarts).
// `staged` is set once staging is finished (the single-shot /creator/stage, or
// the last /creator/stage/batch followed by /creator/stage/finish). While a
// batched collection is still uploading, `acc` accumulates its ManifestItems and
// `items` accumulates the light (bytes-dropped) StageItems for recordCollection.
type Staging = { spec: DeploySpec; items: StageItem[]; staged?: Staged; acc?: ManifestItem[]; uploadLamports?: number; creator: string; collection?: string; registry?: string; manifestSig?: string; metaSig?: string; logoSig?: string; bannerSig?: string; creatorStorage?: { count: number; expires: number; busy: boolean } };
const staging = new Map<string, Staging>();
const CREATOR_STAGE_IDLE_MS = 24 * 60 * 60 * 1000;
let activeStorageBatches = 0;
function findStaging(id: unknown): Staging | undefined {
  if (typeof id !== "string") return;
  const session = staging.get(id);
  const storage = session?.creatorStorage;
  if (storage && !storage.busy && storage.expires <= Date.now()) {
    staging.delete(id);
    return;
  }
  return session;
}
const nftConn = () => new Connection(config.rpcUrls[0], "confirmed");
// What the creator's deploy transaction will charge in all: their storage, repaid
// to the upload wallet, plus the platform's share. The client funds against it.
const deployTotal = (staged: Staged) => { const c = deployCharge(staged.itemCount, staged.uploadLamports); return c.upload + c.platform; };
const stagedResult = (stage: Staged) => ({
  manifestJson: stage.manifestJson,
  collectionJson: stage.collectionJson,
  itemCount: stage.itemCount,
  deployFeeLamports: deployTotal(stage),
  arweaveGateway: config.arweaveGateway,
});

// Why an Arweave upload failed, in words a creator can act on. These answer 500,
// not 502: the proxy in front replaces a 502 from here with its own error page,
// which hid this message once already.
const uploadError = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e);
  return /insufficient lamports|custom program error: 0x1\b/.test(m) ? "the storage wallet is out of funds; nothing was charged to you. Please tell the team and try again later." : m.slice(0, 300);
};

// Validate the collection spec (shared by /creator/stage and /creator/stage/begin).
function parseSpec(b: any, stocks: boolean): { spec: DeploySpec } | { error: string; code: 400 | 409 } {
  const slug = typeof b.slug === "string" ? b.slug : "";
  if (!/^[a-z0-9-]{3,32}$/.test(slug)) return { error: "slug must be 3..32 of [a-z0-9-]", code: 400 };
  if (getCollection(slug)) return { error: "slug already exists", code: 409 };
  if (!isPubkey(b.creator)) return { error: "creator must be a base58 pubkey", code: 400 };
  if (typeof b.name !== "string" || !b.name || Buffer.byteLength(b.name) > 80) return { error: "name must be 1..80 bytes", code: 400 };
  if (typeof b.symbol !== "string" || !b.symbol) return { error: "symbol required", code: 400 };
  const currency = typeof b.currency === "string" && b.currency ? b.currency : "SOL";
  if (!isAllowedCurrency(currency, stocks)) return { error: "currency must be SOL or an allowed mint", code: 400 };
  const price = Number(b.price) || 0;
  return { spec: { slug, name: b.name, symbol: b.symbol, description: typeof b.description === "string" ? b.description : "", price, royaltyBps: Number(b.royaltyBps) || 0, sequential: !!b.sequential, currency } };
}

// Decode a request's items: [{ index, name, mime, imageBase64, template }] (the
// browser compresses first). `base` offsets the default index/name fallback so a
// batched upload does not collide across requests; the browser sends an explicit
// index per item anyway.
function toStageItems(raw: any, specName: string, base: number): StageItem[] {
  const arr = Array.isArray(raw) ? raw : [];
  return arr.map((it: any, i: number) => ({
    index: it.index === undefined ? base + i + 1 : Number(it.index),
    name: typeof it.name === "string" && it.name ? it.name : `${specName} #${base + i + 1}`,
    bytes: Buffer.from(typeof it.imageBase64 === "string" ? it.imageBase64 : "", "base64"),
    mime: typeof it.mime === "string" ? it.mime : "image/png",
    template: typeof it.template === "object" && it.template ? it.template : {},
  }));
}
// Drop the raw bytes once Arweave has them; keep index/name/template for recordCollection.
const lightItems = (items: StageItem[]) => items.map((it) => ({ ...it, bytes: Buffer.alloc(0) }));

// Single-shot stage: the CLI and small collections upload every image in one
// request. Large collections use begin/batch/finish below so no single request
// carries the whole collection or runs the whole Arweave upload.
// The non-SOL currencies a creator may price a collection in (SOL is implicit).
// Empty where stock currencies are not offered: the client draws its currency
// controls from this list alone, so an empty list is the SOL-only site.
app.get("/creator/currencies", (c) => c.json({ currencies: stockAllowed(c) ? currencyList() : [] }));
// A listed token's own logo, already checked to be a plain image (currencies.ts).
app.get("/currency/:mint/icon", (c) => {
  const icon = currencyIcon(c.req.param("mint"));
  if (!icon) return c.json({ error: "no icon" }, 404);
  return c.body(icon.bytes, 200, { "content-type": icon.mime, "x-content-type-options": "nosniff", "cache-control": "public, max-age=86400" });
});

app.post("/creator/stage", async (c) => {
  const b = await c.req.json().catch(() => ({} as any));
  const sp = parseSpec(b, stockAllowed(c));
  if ("error" in sp) return c.json({ error: sp.error }, sp.code);
  const items = toStageItems(b.items, sp.spec.name, 0);
  try { validateItemIndices(items); }
  catch (e) { return c.json({ error: (e as Error).message }, 400); }
  for (const it of items) if (Buffer.byteLength(it.name) > 80) return c.json({ error: `name over 80 bytes at item ${it.index}` }, 400);
  if (!b.single && items.length === 0) return c.json({ error: "no items (or pass single:true)" }, 400);
  if (items.length && config.requireCreatorStorage) return c.json({ error: "upload with your wallet and submit storage references" }, 403);

  try {
    const staged = await stageCollection(sp.spec, items);
    const id = randomBytes(16).toString("hex");
    staging.set(id, { spec: sp.spec, items: lightItems(items), staged, creator: b.creator });
    return c.json({ stagingId: id, ...stagedResult(staged) });
  } catch (e) {
    console.error("[creator/stage]", e);
    return c.json({ error: "stage failed: " + uploadError(e) }, 500);
  }
});

// Batched stage for large collections: begin (spec only) -> batch (N images at a
// time, uploaded to Arweave) x many -> finish (validate the full set, build the
// manifest + collection.json). Keeps every request small and fast.
app.post("/creator/stage/begin", async (c) => {
  const b = await c.req.json().catch(() => ({} as any));
  const sp = parseSpec(b, stockAllowed(c));
  if ("error" in sp) return c.json({ error: sp.error }, sp.code);
  if (b.storage !== undefined && b.storage !== "creator") return c.json({ error: "unknown storage mode" }, 400);
  const creatorPaid = b.storage === "creator";
  if (!creatorPaid && config.requireCreatorStorage) return c.json({ error: "creator-funded storage is required" }, 403);
  if (creatorPaid && (!Number.isInteger(b.itemCount) || b.itemCount < 1 || b.itemCount > 10_000)) {
    return c.json({ error: "itemCount must be between 1 and 10000" }, 400);
  }
  const id = randomBytes(16).toString("hex");
  if (creatorPaid) {
    let active = 0;
    for (const [key, session] of staging) {
      const storage = session.creatorStorage;
      if (!storage) continue;
      if (!storage.busy && storage.expires <= Date.now()) staging.delete(key);
      else active++;
    }
    if (active >= 64) return c.json({ error: "staging at capacity, try again later" }, 503);
  }
  const creatorStorage = creatorPaid ? { count: b.itemCount, expires: Date.now() + CREATOR_STAGE_IDLE_MS, busy: false } : undefined;
  staging.set(id, { spec: sp.spec, items: [], acc: [], uploadLamports: 0, creator: b.creator, creatorStorage });
  return c.json({ stagingId: id, ...(creatorPaid ? { storage: "creator" } : {}) });
});

app.post("/creator/stage/batch", async (c) => {
  const b = await c.req.json().catch(() => ({} as any));
  const s = findStaging(b.stagingId);
  if (!s || !s.acc) return c.json({ error: "unknown stagingId (begin first; a finished staging cannot take more)" }, 404);
  if (s.creatorStorage || config.requireCreatorStorage) return c.json({ error: "submit creator-funded storage references" }, 403);
  const items = toStageItems(b.items, s.spec.name, s.acc.length);
  if (items.length === 0) return c.json({ error: "no items in batch" }, 400);
  for (const it of items) if (Buffer.byteLength(it.name) > 80) return c.json({ error: `name over 80 bytes at item ${it.index}` }, 400);
  try {
    const { rows, uploadLamports } = await uploadItems(items);
    s.acc.push(...rows);
    s.uploadLamports = (s.uploadLamports ?? 0) + uploadLamports;
    s.items.push(...lightItems(items));
    return c.json({ received: s.acc.length });
  } catch (e) {
    console.error("[creator/stage/batch]", e);
    return c.json({ error: "batch upload failed: " + uploadError(e) }, 500);
  }
});

app.post("/creator/stage/references", bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
  const b = await c.req.json().catch(() => null);
  const s = findStaging(b?.stagingId);
  const storage = s?.creatorStorage;
  if (!s?.acc || !storage || storage.expires <= Date.now()) {
    return c.json({ error: "unknown, expired or finished creator storage session" }, 404);
  }
  if (storage.busy || activeStorageBatches >= 4) return c.json({ error: "storage verification busy, retry this batch" }, 503);
  const first = b.items?.[0]?.index;
  if (!Number.isInteger(first) || first < 1 || first > s.acc.length + 1) {
    return c.json({ error: "start at the next item index or replay a complete accepted batch" }, 400);
  }
  try {
    const refs = parseStorageReferences(b.items, first);
    const rows = refs.map(manifestReference);
    const last = rows.at(-1)!.index;
    if (last > storage.count) return c.json({ error: "batch exceeds the declared item count" }, 400);
    if (first <= s.acc.length) {
      const previous = s.acc.slice(first - 1, last);
      if (JSON.stringify(rows) !== JSON.stringify(previous)) return c.json({ error: "batch conflicts with accepted references" }, 409);
      return c.json({ received: s.acc.length });
    }
    storage.busy = true;
    activeStorageBatches++;
    try {
      const items: StageItem[] = [];
      const deadline = AbortSignal.timeout(30_000);
      for (const ref of refs) items.push(await verifyStorageReference(ref, deadline));
      s.acc.push(...rows);
      s.items.push(...items);
      storage.expires = Date.now() + CREATOR_STAGE_IDLE_MS;
      return c.json({ received: s.acc.length });
    } finally {
      storage.busy = false;
      activeStorageBatches--;
    }
  } catch (error) {
    if (error instanceof StorageReferenceError) return c.json({ error: error.message }, error.status);
    console.error("[creator/stage/references]", error);
    return c.json({ error: "storage verification failed" }, 500);
  }
});

app.post("/creator/stage/finish", async (c) => {
  const b = await c.req.json().catch(() => ({} as any));
  const s = findStaging(b.stagingId);
  if (s?.creatorStorage && s.staged) return c.json(stagedResult(s.staged));
  if (!s || !s.acc) return c.json({ error: "unknown or already-finished stagingId" }, 404);
  if (s.creatorStorage) {
    if (s.creatorStorage.busy || s.acc.length !== s.creatorStorage.count) {
      return c.json({ error: "finish requires every declared item to be verified" }, 409);
    }
    s.creatorStorage.expires = Date.now() + CREATOR_STAGE_IDLE_MS;
  }
  if (s.acc.length === 0) return c.json({ error: "no items uploaded" }, 400);
  let staged: Staged;
  try { staged = finishStage(s.spec, s.acc, s.uploadLamports ?? 0); } // validates the full index set
  catch (e) { return c.json({ error: (e as Error).message }, 400); }
  s.staged = staged;
  s.acc = undefined; // staging is finished; the deploy flow reads s.staged from here on
  return c.json(stagedResult(staged));
});

app.post("/creator/deploy", async (c) => {
  const b = await c.req.json().catch(() => ({} as any));
  const s = findStaging(b.stagingId);
  if (!s) return c.json({ error: "unknown or expired stagingId" }, 404);
  // Staging may have begun elsewhere; the transaction is only built for a caller
  // who may use the currency now.
  if (!isAllowedCurrency(s.spec.currency, stockAllowed(c))) return c.json({ error: "currency not available", currency: s.spec.currency }, 403);
  if (!s.staged) return c.json({ error: "stage not finished; call /creator/stage/finish first" }, 409);
  if (!isPubkey(b.creator) || b.creator !== s.creator) return c.json({ error: "creator mismatch" }, 400);
  if (!isPubkey(b.collection)) return c.json({ error: "collection must be a base58 pubkey" }, 400);
  const payer = isPubkey(b.payer) ? b.payer : b.creator; // the wallet itself, or its burner
  const manifestSig = s.staged.itemCount ? b.manifestSig : "";
  if (s.staged.itemCount && !isSig(manifestSig)) return c.json({ error: "manifestSig required" }, 400);
  if (!isSig(b.metaSig)) return c.json({ error: "metaSig required" }, 400);
  try {
    const conn = nftConn();
    const { tx, registry } = await buildDeploy({
      connection: conn, creatorPubkey: new PublicKey(b.creator), payerPubkey: new PublicKey(payer), collectionPubkey: new PublicKey(b.collection),
      spec: s.spec, itemCount: s.staged.itemCount, uploadLamports: s.staged.uploadLamports, manifestHash: s.staged.manifestHash, manifestSig, shuffleCommit: s.staged.shuffleCommit, metaSig: b.metaSig,
    });
    s.collection = b.collection; s.registry = registry.toBase58(); s.manifestSig = manifestSig; s.metaSig = b.metaSig;
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = new PublicKey(payer);
    return c.json({ transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"), lastValidBlockHeight, registry: registry.toBase58() });
  } catch (e) {
    console.error("[creator/deploy]", e);
    return c.json({ error: "deploy build failed: " + (e instanceof Error ? e.message : String(e)) }, 500);
  }
});

// Rebuild collection.json once the creator has inscribed their logo/banner, so
// its image/banner point at those on-chain inscriptions. The creator inscribes
// the returned string (-> metaSig) before /creator/deploy. Optional: with no
// sigs it falls back to the first-item image (same as stage).
app.post("/creator/collection-json", async (c) => {
  const b = await c.req.json().catch(() => ({} as any));
  const s = findStaging(b.stagingId);
  if (!s || !s.staged) return c.json({ error: "unknown or unfinished stagingId" }, 404);
  const logoSig = isSig(b.logoSig) ? b.logoSig : undefined;
  const bannerSig = isSig(b.bannerSig) ? b.bannerSig : undefined;
  const fallback = s.staged.manifestItems.length ? `${config.arweaveGateway}/${s.staged.manifestItems[0].arweave_id}` : "";
  const collectionJson = buildCollectionJson(s.spec, logoSig ? imgUrl(logoSig) : fallback, bannerSig ? imgUrl(bannerSig) : "");
  s.logoSig = logoSig;
  s.bannerSig = bannerSig;
  return c.json({ collectionJson });
});

app.post("/creator/finalize", async (c) => {
  const b = await c.req.json().catch(() => ({} as any));
  const s = findStaging(b.stagingId);
  if (!s || !s.staged || !s.collection || !s.registry) return c.json({ error: "nothing to finalize for this stagingId" }, 404);
  if (getCollection(s.spec.slug)) { staging.delete(b.stagingId); return c.json({ ok: true, slug: s.spec.slug, already: true }); }
  // Record only once the registry actually exists on chain (the deploy tx landed).
  const info = await nftConn().getAccountInfo(new PublicKey(s.registry)).catch(() => null);
  if (!info) return c.json({ error: "registry not on chain yet; send the deploy tx, then retry" }, 409);
  try {
    recordCollection({ spec: s.spec, collectionPubkey: new PublicKey(s.collection), registry: new PublicKey(s.registry), creatorPubkey: new PublicKey(s.creator), staged: s.staged, items: s.items, manifestSig: s.manifestSig || "", metaSig: s.metaSig || "", logoSig: s.logoSig, bannerSig: s.bannerSig });
    staging.delete(b.stagingId);
    return c.json({ ok: true, slug: s.spec.slug, collection: s.collection, registry: s.registry });
  } catch (e) {
    console.error("[creator/finalize]", e);
    return c.json({ error: "finalize failed: " + (e instanceof Error ? e.message : String(e)) }, 500);
  }
});

// The page reports the phase transaction that carried the names memo. Nothing
// here is trusted from the request: the names are read from the landed
// transaction itself, which the registry admin signed.
app.post("/c/:slug/phases-landed", async (c) => {
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  if (!isSig(body.signature)) return c.json({ error: "signature (base58) required" }, 400);
  try {
    const registry = new PublicKey(col.registry);
    const [reg, phases] = await Promise.all([fetchRegistry(registry), fetchPhases(registry)]);
    return c.json({ named: await recordPhaseNames(col, body.signature, reg.admin, phases) });
  } catch (e) {
    console.error("[phases-landed]", e);
    return c.json({ error: e instanceof Error ? e.message : "could not read the phase transaction" }, 400);
  }
});

// Build an unsigned admin-signed transaction to configure mint phases on chain.
// Used both right after wizard deploy (replaceDefault + phases[]) and from the
// collection page's Manage Phases modal (ops: add / update / remove).
app.post("/creator/phases-tx", async (c) => {
  const b = await c.req.json().catch(() => ({} as any));
  if (!isPubkey(b.collection) || !isPubkey(b.admin)) {
    return c.json({ error: "collection and admin must be base58 pubkeys" }, 400);
  }
  const payer = isPubkey(b.payer) ? b.payer : b.admin;
  try {
    const collectionPk = new PublicKey(b.collection);
    const adminPk = new PublicKey(b.admin);
    const registry = registryOf(collectionPk);
    const reg = await fetchRegistry(registry);
    if (reg.admin !== adminPk.toBase58()) {
      return c.json({ error: "signer is not the on-chain admin for this collection" }, 403);
    }
    const existing = await fetchPhases(registry);
    const ixs = [];

    if (Array.isArray(b.phases) && b.phases.length > 0) {
      if (b.phases.length > 8) return c.json({ error: "at most 8 phases are supported on chain" }, 400);
      const replaceDefault = !!b.replaceDefault;
      // If replacing Phase 0, add all custom phases first (unless total would
      // momentarily exceed 8, in which case update Phase 0 in place if open or
      // remove after the first add so the phase list is never empty).
      let removedDefault = false;
      const hasDefault = replaceDefault && existing.some((p) => p.id === 0);
      if (hasDefault && existing.length + b.phases.length > 8) {
        // Add first phase, then remove 0, then add remaining so count stays 1..8.
        ixs.push(await buildAddPhaseIx(registry, adminPk, b.phases[0] as PhaseConfigInput));
        ixs.push(await buildRemovePhaseIx(registry, adminPk, 0));
        removedDefault = true;
        for (const p of b.phases.slice(1)) {
          ixs.push(await buildAddPhaseIx(registry, adminPk, p as PhaseConfigInput));
        }
      } else {
        for (const p of b.phases) {
          ixs.push(await buildAddPhaseIx(registry, adminPk, p as PhaseConfigInput));
        }
        if (hasDefault && !removedDefault) {
          ixs.push(await buildRemovePhaseIx(registry, adminPk, 0));
        }
      }
    } else if (Array.isArray(b.ops) && b.ops.length > 0) {
      for (const op of b.ops) {
        if (op.op === "add") {
          ixs.push(await buildAddPhaseIx(registry, adminPk, op.config as PhaseConfigInput));
        } else if (op.op === "update") {
          if (!Number.isInteger(op.id) || op.id < 0 || op.id > 255) return c.json({ error: "invalid phase id" }, 400);
          ixs.push(await buildUpdatePhaseIx(registry, adminPk, op.id, op.config as PhaseConfigInput));
        } else if (op.op === "remove") {
          if (!Number.isInteger(op.id) || op.id < 0 || op.id > 255) return c.json({ error: "invalid phase id" }, 400);
          ixs.push(await buildRemovePhaseIx(registry, adminPk, op.id));
        } else {
          return c.json({ error: `unknown phase op ${String(op.op)}` }, 400);
        }
      }
    } else {
      return c.json({ error: "phases[] or ops[] required" }, 400);
    }

    // The names the creator gave, in a memo behind the phase instructions (the
    // program stores none). It ends up in the last transaction, whose signature
    // the page reports to /phases-landed.
    const names: PhaseNames = { added: [], renamed: {} };
    for (const p of Array.isArray(b.phases) ? b.phases : []) names.added.push(typeof p.name === "string" ? p.name : "");
    for (const op of Array.isArray(b.ops) ? b.ops : []) {
      if (op.op === "add") names.added.push(typeof op.config?.name === "string" ? op.config.name : "");
      else if (op.op === "update" && typeof op.config?.name === "string") names.renamed[op.id] = op.config.name;
    }
    if (names.added.some(Boolean) || Object.keys(names.renamed).length) {
      ixs.push(new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(phaseNamesMemo(names)) }));
    }

    const conn = nftConn();
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const payerPk = new PublicKey(payer);
    // Pack instructions into <= 1200 B legacy transactions (usually 1 tx; 6-8
    // phases with Merkle list_sigs split cleanly into 2 txs).
    const txs: string[] = [];
    let batch: typeof ixs = [];
    const flushBatch = () => {
      if (!batch.length) return;
      const tx = new Transaction().add(...batch);
      tx.feePayer = payerPk;
      tx.recentBlockhash = blockhash;
      txs.push(tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"));
      batch = [];
    };
    for (const ix of ixs) {
      const trial = new Transaction().add(...batch, ix);
      trial.feePayer = payerPk;
      trial.recentBlockhash = blockhash;
      const size = trial.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
      if (batch.length && size > 1200) flushBatch();
      batch.push(ix);
    }
    flushBatch();
    return c.json({
      transaction: txs[0],
      transactions: txs,
      lastValidBlockHeight,
      registry: registry.toBase58(),
    });
  } catch (e) {
    console.error("[creator/phases-tx]", e);
    return c.json({ error: e instanceof Error ? e.message : "phases-tx build failed" }, 400);
  }
});

// The public auditor: re-read the inscriptions and expose every value so a
// third party can redo the work.
app.get("/c/:slug/verify/:index", async (c) => {
  const col = colFor(c);
  const index = Number(c.req.param("index"));
  if (!col) return c.json({ error: "not found" }, 404);
  const item = getItem(col.slug, index);
  const slot = db
    .query<{ inscription_sig: string; meta_sig: string; asset: string; owner: string }, [string, number]>(
      "SELECT inscription_sig, meta_sig, asset, owner FROM slot WHERE slug = ? AND item_index = ?"
    )
    .get(col.slug, index);
  if (!item || !slot) return c.json({ error: "item not minted yet" }, 404);
  const { withConnection } = await import("./rpcpool.ts");
  const { reader } = await import("@iqlabs-official/solana-sdk");
  const read = async (sig: string) => {
    const tx: any = await withConnection((cn) => cn.getTransaction(sig, { maxSupportedTransactionVersion: 1, commitment: "confirmed" }));
    if (!tx || tx.meta?.err) return null;
    const d = await reader.readUserInventoryCodeInFromTx(tx);
    return d.data ?? (d.metadata ? JSON.parse(d.metadata).data ?? null : null);
  };
  try {
    const row = await read(slot.inscription_sig);
    const body = row ? String(JSON.parse(row).body ?? "") : "";
    const at = body.indexOf(";base64,");
    const inscribedHash = at >= 0 ? createHash("sha256").update(Buffer.from(body.slice(at + 8), "base64")).digest("hex") : null;
    const meta = await read(slot.meta_sig);
    return c.json({
      index,
      name: item.name,
      asset: slot.asset,
      owner: slot.owner,
      inscriptionSig: slot.inscription_sig,
      metaSig: slot.meta_sig,
      manifestHash: item.image_sha256,
      inscribedHash,
      metadataMatches: meta === buildMetadata(col, item, slot.inscription_sig),
      matches: inscribedHash === item.image_sha256 && meta === buildMetadata(col, item, slot.inscription_sig),
    });
  } catch (e) {
    return c.json({ error: `could not read inscriptions: ${e}` }, 502);
  }
});

app.get("/c/:slug/item/:index", (c) => {
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  const index = Number(c.req.param("index"));
  const item = db.query<{ name: string }, [string, number]>("SELECT name FROM item WHERE slug = ? AND item_index = ?").get(col.slug, index);
  if (!item) return c.json({ error: "no such item" }, 404);
  const s = db.query<{ asset: string; owner: string; inscription_sig: string }, [string, number]>("SELECT asset, owner, inscription_sig FROM slot WHERE slug = ? AND item_index = ?").get(col.slug, index);
  const rr = s ? rarityOf(col.slug)?.get(index) : null;
  return c.json({ index, name: item.name, minted: !!s, asset: s?.asset ?? null, owner: s?.owner ?? null, inscriptionSig: s?.inscription_sig ?? null, rarity: rr ? { rank: rr.rank, tier: rr.tier, score: rr.score, total: col.max_supply } : null });
});

// Asset lookup for the viewer: everything the registry mirror knows about a
// minted item, keyed by its Core asset address. Lets the viewer open with zero
// rpc calls; DECODE FROM CHAIN re-reads the account and both inscriptions.
app.get("/asset/:address", (c) => {
  const s = db
    .query<{ slug: string; item_index: number; owner: string; inscription_sig: string; meta_sig: string }, [string]>(
      "SELECT slug, item_index, owner, inscription_sig, meta_sig FROM slot WHERE asset = ?"
    )
    .get(c.req.param("address"));
  const col = s && colFor(c, s.slug);
  if (!s || !col) return c.json({ error: "not a minted item in this registry" }, 404);
  const item = db.query<{ name: string }, [string, number]>("SELECT name FROM item WHERE slug = ? AND item_index = ?").get(s.slug, s.item_index);
  const rr = rarityOf(s.slug)?.get(s.item_index);
  return c.json({
    asset: c.req.param("address"), slug: s.slug, collection: col.core_collection, collectionName: col.name,
    index: s.item_index, name: item?.name ?? null, owner: s.owner, inscriptionSig: s.inscription_sig, metaSig: s.meta_sig,
    rarity: rr ? { rank: rr.rank, tier: rr.tier, score: rr.score, total: col.max_supply } : null,
  });
});

app.get("/c/:slug/recent", (c) => {
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  const limit = Math.min(Number(c.req.query("limit") ?? 20) || 20, 100);
  // inscriptionSig lets the feed render the item's on-chain image (gateway
  // /img/{C}) without a second round trip.
  const rows = db
    .query<{ item_index: number; asset: string; owner: string; registered_at: number; inscription_sig: string }, [string, number]>(
      "SELECT item_index, asset, owner, registered_at, inscription_sig FROM slot WHERE slug = ? ORDER BY registered_at DESC, item_index DESC LIMIT ?"
    )
    .all(col.slug, limit);
  const mints = rows.map((r) => ({ kind: "mint", index: r.item_index, asset: r.asset, owner: r.owner, registeredAt: r.registered_at, inscriptionSig: r.inscription_sig }));
  // Secondary-market sales (Tensor, mainnet only) interleave with mints, newest
  // first. Empty on devnet, so the feed is unchanged there.
  const sales = recentSales(col.slug, limit).map((s) => ({ kind: "sale", index: s.index, asset: s.asset, price: s.price, buyer: s.buyer, source: s.source, registeredAt: s.blockTime, inscriptionSig: s.inscriptionSig }));
  const lists = recentListings(col.slug, limit).map((l) => ({ kind: "list", index: l.index, asset: l.asset, price: l.price, seller: l.seller, source: l.source, registeredAt: l.listedAt, inscriptionSig: l.inscriptionSig }));
  const recent = [...mints, ...sales, ...lists].sort((a, b) => (b.registeredAt || 0) - (a.registeredAt || 0)).slice(0, limit);
  return c.json({ recent });
});

// Active secondary-market listings (Tensor, mainnet only). Empty on devnet or
// until the poller indexes the collection. Floor is the cheapest active ask.
app.get("/c/:slug/listings", (c) => {
  const col = colFor(c);
  if (!col) return c.json({ error: "not found" }, 404);
  const limit = Math.min(Number(c.req.query("limit") ?? 200) || 200, 500);
  const rarity = rarityOf(col.slug);
  const listings = activeListings(col.slug, limit).map((l) => ({ ...l, rarity: (l.index != null && rarity?.get(l.index)?.tier) || null }));
  return c.json({ listings, floor: listings.length ? listings[0].price : 0, count: listings.length });
});

// The market's collection list: every collection this caller may see, with its
// floor, listed count and 24h change, the most recently sold first.
app.get("/market", (c) => {
  const rows = listCollections().filter((col) => col.max_supply > 0 && visible(c, col)).map((col) => ({ ...publicView(col), ...marketSummary(col.slug) }));
  return c.json({ collections: rows.sort((a, b) => b.lastSaleAt - a.lastSaleAt) });
});

// Secondary-market trade transactions (Tensor), built server-side (the API key
// stays here) and returned unsigned for the client to sign and send. Our
// treasury is the broker, so our share of Tensor's taker fee comes back. The
// trade settles on Tensor's program, not ours.
//
// Only items minted through this registry trade here, and always in their
// collection's own currency: a collection priced in a stock token lists and
// sells in that token and nothing else, a SOL collection in SOL. The client does
// not choose; a `currency` it sends is only checked against the collection's.
// A stock collection the caller may not see (geo.ts) has no market either.
const slotSlug = db.query<{ slug: string }, [string]>("SELECT slug FROM slot WHERE asset = ?");
function tradeCurrency(c: Context, asset: string, asked: unknown): { currency: string; collection: string } | { error: string; code: 400 | 404 } {
  const slot = slotSlug.get(asset);
  const col = slot && colFor(c, slot.slug);
  if (!col) return { error: "not a minted item in this registry", code: 404 };
  const currency = col.currency_mint ?? "SOL";
  if (typeof asked === "string" && asked && (isSol(asked) ? "SOL" : asked) !== currency) return { error: `${col.name} trades in ${currencyInfo(col.currency_mint).symbol} only`, code: 400 };
  return { currency, collection: col.core_collection };
}

app.post("/market/list", async (c) => {
  const b = await c.req.json().catch(() => ({}));
  if (!isPubkey(b.mint) || !isPubkey(b.owner)) return c.json({ error: "mint and owner must be base58 pubkeys" }, 400);
  const price = Number(b.price);
  if (!Number.isFinite(price) || price <= 0) return c.json({ error: "price must be a positive number" }, 400);
  const t = tradeCurrency(c, b.mint, b.currency);
  if ("error" in t) return c.json({ error: t.error }, t.code);
  try { return c.json(await buildListTx({ mint: b.mint, owner: b.owner, price, currency: t.currency })); }
  catch (e) { return c.json({ error: String((e as any)?.message ?? e) }, 400); }
});

app.post("/market/buy", async (c) => {
  const b = await c.req.json().catch(() => ({}));
  if (!isPubkey(b.mint) || !isPubkey(b.buyer) || !isPubkey(b.owner)) return c.json({ error: "mint, buyer, owner must be base58 pubkeys" }, 400);
  const maxPrice = Number(b.maxPrice);
  if (!Number.isFinite(maxPrice) || maxPrice <= 0) return c.json({ error: "maxPrice must be a positive number" }, 400);
  const t = tradeCurrency(c, b.mint, b.currency);
  if ("error" in t) return c.json({ error: t.error }, t.code);
  // royaltyBps lets the client split Tensor's total into price, creator royalty
  // and marketplace fee.
  try { return c.json({ ...(await buildBuyTx({ mint: b.mint, buyer: b.buyer, owner: b.owner, maxPrice, currency: t.currency })), royaltyBps: await royaltyBps(t.collection).catch(() => null) }); }
  catch (e) { return c.json({ error: String((e as any)?.message ?? e) }, 400); }
});

// Cancelling is always open, from anywhere: a seller must be able to take an
// item back.
app.post("/market/delist", async (c) => {
  const b = await c.req.json().catch(() => ({}));
  if (!isPubkey(b.mint) || !isPubkey(b.owner)) return c.json({ error: "mint and owner must be base58 pubkeys" }, 400);
  try { return c.json(await buildDelistTx({ mint: b.mint, owner: b.owner })); }
  catch (e) { return c.json({ error: String((e as any)?.message ?? e) }, 400); }
});

app.get("/stats", (c) => {
  const counts: Record<string, number> = {};
  for (const row of db.query<{ state: string; n: number }, []>("SELECT state, COUNT(*) AS n FROM reservation GROUP BY state").all()) counts[row.state] = row.n;
  return c.json({ collections: listCollections().length, reservations: counts, rpcPool: poolStats(), lastReconcile, tensor: tensorDiag() });
});

export function startJobs() {
  setInterval(() => {
    reconcile().then((r) => (lastReconcile = r)).catch((e) => console.error("[reconciler]", e));
  }, config.reconcileMs);
  setInterval(() => {
    reap().catch((e) => console.error("[reaper]", e));
  }, config.reaperMs);
  startTensorPoller(); // no-op unless TENSOR_API_KEY is set and cluster is mainnet
  const currencies = () => refreshCurrencies().then((n) => console.log(`[currencies] ${n} offered`), (e) => console.error("[currencies]", e));
  void currencies();
  setInterval(currencies, 3600_000);
}

// Mint verification walks chunk transactions before writing a response. Keep
// ordinary endpoints on the short timeout; only co-sign requests get more time.
export const httpServerOptions = {
  idleTimeout: 10,
  fetch(req: Request, server: { timeout(req: Request, seconds: number): void }) {
    const pathname = new URL(req.url).pathname;
    if (req.method === "POST" && (/^\/c\/[^/]+\/mint$/.test(pathname) || pathname === "/single/mint")) {
      server.timeout(req, config.mintHttpIdleSeconds);
    }
    return app.fetch(req);
  },
};

if (import.meta.main) {
  lastReconcile = await reconcile().catch((e) => {
    console.error("[boot reconcile]", e);
    return null;
  });
  startJobs();
  Bun.serve({ ...httpServerOptions, port: config.port });
  console.log(`iq-inscription-nft backend on :${config.port} (${config.cluster}, program ${config.programId.toBase58()})`);
}
