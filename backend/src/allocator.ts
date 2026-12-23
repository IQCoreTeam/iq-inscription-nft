// The allocator: hand out an item, locking it before the user inscribes.
// Returned indices are served before the shuffle cursor advances, so a released
// item is reused, not skipped. Three layers stop a double allocation: BEGIN
// IMMEDIATE serializes concurrent reserves, the partial unique index rejects a
// second live row for an item, and the on-chain ItemSlot init is the backstop.
//
// The deposit: a plain transfer from the user's burner to the creator treasury,
// landed before the index is revealed. One transfer backs exactly one
// reservation (unique column). It is what makes "draw, look, cancel" cost money.

import { randomUUID } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { db, nowSec, type CollectionRow } from "./db.ts";
import { config } from "./config.ts";
import { getCollection, getItem, mirrorPhasePrice, permutationOf } from "./collections.ts";
import { withConnection } from "./rpcpool.ts";
import { depositFor, fetchPhases, fetchRegistry, isMinted, type OnChainPhase } from "./program.ts";
import { evaluatePhase, pickActivePhase } from "./phases.ts";

export class ReserveError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const openByWallet = db.query<{ n: number }, [string]>(
  `SELECT COUNT(*) AS n FROM reservation WHERE wallet = ? AND state IN ('reserved','awaiting_submit')`
);
const heldInCollection = db.query<{ n: number }, [string, string]>(
  // A bitmap-only recovery marks an unknown prior mint confirmed without an
  // inscription signature; it must not count against this requester's quota.
  `SELECT COUNT(*) AS n FROM reservation WHERE slug = ? AND wallet = ?
   AND (state IN ('reserved','awaiting_submit') OR (state = 'confirmed' AND inscription_sig IS NOT NULL))`
);
const liveInPhase = db.query<{ n: number }, [string, number]>(
  `SELECT COUNT(*) AS n FROM reservation WHERE slug = ? AND phase_id = ? AND state IN ('reserved','awaiting_submit')`
);
const liveInPhaseForWallet = db.query<{ n: number }, [string, number, string]>(
  `SELECT COUNT(*) AS n FROM reservation WHERE slug = ? AND phase_id = ? AND wallet = ? AND state IN ('reserved','awaiting_submit')`
);
const onAllowlist = db.query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM allowlist WHERE slug = ? AND wallet = ?");
const depositUsed = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM reservation WHERE deposit_sig = ?");
const takeReturned = db.query<{ item_index: number }, [string]>(
  "SELECT item_index FROM returned WHERE slug = ? ORDER BY returned_at LIMIT 1"
);
const deleteReturned = db.query("DELETE FROM returned WHERE slug = ? AND item_index = ?");
const assigned = db.query(
  `SELECT 1 FROM reservation WHERE slug = ?1 AND item_index = ?2 AND state IN ('reserved','awaiting_submit','confirmed')
   UNION ALL SELECT 1 FROM slot WHERE slug = ?1 AND item_index = ?2 LIMIT 1`
);
const setCursor = db.query("UPDATE collection SET cursor = ?2 WHERE slug = ?1");
const insertReservation = db.query(
  `INSERT INTO reservation (id, slug, item_index, wallet, burner, deposit_sig, state, created_at, expires_at, phase_id, price_lamports, holder_nft, holder_token)
   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`
);

export type Reservation = {
  reservationId: string;
  index: number;
  name: string;
  arweaveId: string;
  imageSha256: string;
  imageMime: string;
  expiresAt: number;
  phaseId: number;
  priceLamports: number;
  needsPass: boolean;
  hasPass: boolean;
};

function checkEligibility(c: CollectionRow, wallet: string): void {
  const now = nowSec();
  if (c.start_at && now < c.start_at) throw new ReserveError(403, "mint has not started");
  if (c.end_at && now > c.end_at) throw new ReserveError(403, "mint has ended");
  if (c.allowlist_only && (onAllowlist.get(c.slug, wallet)?.n ?? 0) === 0) {
    throw new ReserveError(403, "wallet is not on the allowlist");
  }
  if (c.max_per_wallet && (heldInCollection.get(c.slug, wallet)?.n ?? 0) >= c.max_per_wallet) {
    throw new ReserveError(403, `wallet already holds ${c.max_per_wallet} in this collection`);
  }
  if ((openByWallet.get(wallet)?.n ?? 0) >= config.maxOpenReservationsPerWallet) {
    throw new ReserveError(429, `wallet already has ${config.maxOpenReservationsPerWallet} open reservations`);
  }
}

// Why a phase cannot take one more reservation right now, or null if it can. A
// reservation is a promise that the mint will be accepted, so it needs the
// whole reservation window before the phase ends, and a free slot once the
// reservations still in flight are counted. Otherwise the user pays the deposit
// and the inscriptions and is refused on chain.
export function phaseFull(c: CollectionRow, phase: OnChainPhase): string | null {
  if (phase.endAt && nowSec() + config.reservationTtlSeconds > phase.endAt) return "the mint phase ends too soon to finish a mint";
  if (phase.maxMints && phase.minted + (liveInPhase.get(c.slug, phase.id)?.n ?? 0) >= phase.maxMints) return "every mint in this phase is taken or reserved";
  return null;
}

// The deposit transfer must be a landed system transfer burner -> treasury of at
// least the phase's required deposit, recent, and not already spent.
async function checkDeposit(c: CollectionRow, requiredDeposit: number, burner: string, depositSig: string | null): Promise<void> {
  if (requiredDeposit === 0) return;
  if (!depositSig) throw new ReserveError(400, "depositSig required");
  if ((depositUsed.get(depositSig)?.n ?? 0) > 0) throw new ReserveError(409, "deposit already used");
  const tx = await withConnection(
    (cn) => cn.getParsedTransaction(depositSig, { maxSupportedTransactionVersion: 1, commitment: "confirmed" }),
    { retableOnNull: true }
  );
  if (!tx) throw new ReserveError(404, "deposit transaction not found");
  if (tx.meta?.err) throw new ReserveError(400, "deposit transaction failed on chain");
  if ((tx.blockTime ?? 0) < nowSec() - config.depositMaxAgeSeconds) throw new ReserveError(400, "deposit transaction too old");
  const ok = tx.transaction.message.instructions.some((ix: any) => {
    const p = ix.parsed;
    return (
      ix.program === "system" &&
      p?.type === "transfer" &&
      p.info.source === burner &&
      p.info.destination === c.treasury &&
      Number(p.info.lamports) >= requiredDeposit
    );
  });
  if (!ok) throw new ReserveError(400, `deposit must transfer at least ${requiredDeposit} lamports from the burner to ${c.treasury}`);
}

export async function reserve(
  c: CollectionRow,
  wallet: string,
  burner: string,
  depositSig: string | null,
  requestedPhaseId?: number | null
): Promise<Reservation> {
  if (c.max_supply === 0) throw new ReserveError(400, "this collection has no items to reserve");
  new PublicKey(wallet);
  new PublicKey(burner);
  checkEligibility(c, wallet);

  const phases = await fetchPhases(new PublicKey(c.registry));
  const evals = await Promise.all(phases.map((p) => evaluatePhase(c, p, wallet)));
  const chosen = pickActivePhase(evals, requestedPhaseId);
  if (!chosen) {
    throw new ReserveError(404, requestedPhaseId != null ? `phase ${requestedPhaseId} not found` : "no mint phases configured");
  }
  const phase = phases.find((p) => p.id === chosen.id)!;
  if (chosen.status === "sold_out" || (chosen.status === "ended" && chosen.reason?.includes("too soon"))) {
    throw new ReserveError(409, chosen.reason ?? "phase cannot take a reservation");
  }
  if (!chosen.open || chosen.eligible === false) {
    throw new ReserveError(403, chosen.reason ?? "wallet is not eligible for this mint phase");
  }
  if (phase.gate === "open") mirrorPhasePrice(c, phase);
  const requiredDeposit = depositFor(phase.price, c.currency_mint);
  await checkDeposit(c, requiredDeposit, burner, depositSig);

  // The registry's minted bitmap is the chain's own sold list: one account read
  // per reservation. An index whose bit is set (the DB was rolled back, or a
  // mint happened around the backend) is held as confirmed so it is never
  // offered again, and the next one is taken; the reconciler fills in its asset.
  const { bitmap } = await fetchRegistry(new PublicKey(c.registry));
  let id: string;
  let index: number;
  let expiresAt: number;
  let minted: boolean;
  for (;;) {
    const now = nowSec();
    expiresAt = now + config.reservationTtlSeconds;
    id = randomUUID();
    db.run("BEGIN IMMEDIATE");
    try {
      // RPC awaits above can let another reservation consume this wallet's limit
      // or the phase's last slot.
      checkEligibility(c, wallet);
      const taken = phaseFull(c, phase);
      if (taken) throw new ReserveError(409, taken);
      if (phase.perWallet > 0 && chosen.walletMints + (liveInPhaseForWallet.get(c.slug, phase.id, wallet)?.n ?? 0) >= phase.perWallet) {
        throw new ReserveError(403, `wallet already reached the ${phase.perWallet}-per-wallet limit for this phase`);
      }
      if (requiredDeposit && depositSig && (depositUsed.get(depositSig)?.n ?? 0) > 0) {
        throw new ReserveError(409, "deposit already used");
      }
      const returned = takeReturned.get(c.slug);
      if (returned) {
        index = returned.item_index;
        deleteReturned.run(c.slug, index);
      } else {
        // An admin can switch modes during the RPC await. Read the mode and
        // cursor from the same SQLite transaction that claims the index.
        const current = getCollection(c.slug)!;
        const cursor = current.cursor;
        if (cursor >= c.max_supply) throw new ReserveError(409, "sold out: every item is reserved or minted");
        index = permutationOf(current)[cursor];
        setCursor.run(c.slug, cursor + 1);
      }
      // A restarted shuffle can revisit a pre-switch assignment. Advance past
      // it without invalidating an active reservation or counting a mint twice.
      if (assigned.get(c.slug, index)) {
        db.run("COMMIT");
        continue;
      }
      minted = isMinted(bitmap, index);
      // A recovered mint predates this request. Only the usable item consumes its deposit.
      insertReservation.run(
        id,
        c.slug,
        index,
        wallet,
        burner,
        requiredDeposit && !minted ? depositSig : null,
        minted ? "confirmed" : "reserved",
        now,
        expiresAt,
        phase.id,
        phase.price,
        chosen.holderNft ?? null,
        chosen.holderToken ?? null
      );
      db.run("COMMIT");
    } catch (e) {
      db.run("ROLLBACK");
      throw e;
    }
    if (!minted) break;
    console.warn(`[reserve] ${c.slug} #${index} is already minted on chain but the DB did not know; holding and skipping`);
  }

  const item = getItem(c.slug, index)!;
  return {
    reservationId: id,
    index,
    name: item.name,
    arweaveId: item.arweave_id,
    imageSha256: item.image_sha256,
    imageMime: item.image_mime,
    expiresAt,
    phaseId: phase.id,
    priceLamports: phase.price,
    needsPass: phase.needsPass,
    hasPass: chosen.hasPass,
  };
}
