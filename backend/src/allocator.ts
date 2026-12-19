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
import { getItem, permutationOf, syncMintPhase } from "./collections.ts";
import { withConnection } from "./rpcpool.ts";
import { fetchRegistry, isMinted, type OnChainPhase } from "./program.ts";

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
const onAllowlist = db.query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM allowlist WHERE slug = ? AND wallet = ?");
const liveInPhase = db.query<{ n: number }, [string, number]>(
  `SELECT COUNT(*) AS n FROM reservation WHERE slug = ? AND phase_id = ? AND state IN ('reserved','awaiting_submit')`
);
const depositUsed = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM reservation WHERE deposit_sig = ?");
const takeReturned = db.query<{ item_index: number }, [string]>(
  "SELECT item_index FROM returned WHERE slug = ? ORDER BY returned_at LIMIT 1"
);
const deleteReturned = db.query("DELETE FROM returned WHERE slug = ? AND item_index = ?");
const getCursor = db.query<{ cursor: number }, [string]>("SELECT cursor FROM collection WHERE slug = ?");
const setCursor = db.query("UPDATE collection SET cursor = ?2 WHERE slug = ?1");
const insertReservation = db.query(
  `INSERT INTO reservation (id, slug, item_index, wallet, burner, deposit_sig, state, created_at, expires_at, phase_id, price_lamports)
   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`
);

export type Reservation = {
  reservationId: string;
  index: number;
  name: string;
  arweaveId: string;
  imageSha256: string;
  imageMime: string;
  expiresAt: number;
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

export type PhaseAvailability =
  | { open: true; remaining: number | null }
  | { open: false; status: 403 | 409; reason: string };

// Check whether a phase has enough time left to finish inscribing and still
// has capacity once live (reserved + awaiting_submit) holds are counted.
export function checkPhaseAvailability(c: CollectionRow, phase: OnChainPhase, now: number): PhaseAvailability {
  if (c.start_at && now < c.start_at) return { open: false, status: 403, reason: "mint has not started" };
  if (c.end_at && now > c.end_at) return { open: false, status: 403, reason: "mint has ended" };
  if (now < phase.startAt) return { open: false, status: 403, reason: "mint phase has not started" };
  if (phase.endAt > 0 && now + config.reservationTtlSeconds > phase.endAt) {
    return { open: false, status: 403, reason: "mint phase is ending too soon to complete a mint" };
  }
  if (phase.maxMints > 0) {
    const live = liveInPhase.get(c.slug, phase.id)?.n ?? 0;
    const remaining = phase.maxMints - phase.minted - live;
    if (remaining <= 0) {
      return { open: false, status: 409, reason: "phase sold out: every slot in this phase is reserved or minted" };
    }
    return { open: true, remaining };
  }
  return { open: true, remaining: null };
}

function assertPhaseReservable(c: CollectionRow, phase: OnChainPhase, now: number): void {
  const avail = checkPhaseAvailability(c, phase, now);
  if (!avail.open) throw new ReserveError(avail.status, avail.reason);
}

// The deposit transfer must be a landed system transfer burner -> treasury of at
// least the configured amount, recent, and not already spent on a reservation.
async function checkDeposit(c: CollectionRow, burner: string, depositSig: string | null): Promise<void> {
  if (c.deposit_lamports === 0) return;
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
      Number(p.info.lamports) >= c.deposit_lamports
    );
  });
  if (!ok) throw new ReserveError(400, `deposit must transfer at least ${c.deposit_lamports} lamports from the burner to ${c.treasury}`);
}

export async function reserve(c: CollectionRow, wallet: string, burner: string, depositSig: string | null): Promise<Reservation> {
  if (c.max_supply === 0) throw new ReserveError(400, "this collection has no items to reserve");
  new PublicKey(wallet);
  new PublicKey(burner);
  checkEligibility(c, wallet);
  // The chain's phase decides the price; this also refreshes c.price_lamports
  // and c.deposit_lamports, which the deposit check below reads.
  const phase = await syncMintPhase(c);
  if (!phase) throw new ReserveError(403, "no open mint phase right now");
  assertPhaseReservable(c, phase, nowSec());
  await checkDeposit(c, burner, depositSig);

  const permutation = permutationOf(c);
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
      // or the remaining slots/time in this phase.
      checkEligibility(c, wallet);
      assertPhaseReservable(c, phase, now);
      if (c.deposit_lamports && depositSig && (depositUsed.get(depositSig)?.n ?? 0) > 0) {
        throw new ReserveError(409, "deposit already used");
      }
      const returned = takeReturned.get(c.slug);
      if (returned) {
        index = returned.item_index;
        deleteReturned.run(c.slug, index);
      } else {
        const cursor = getCursor.get(c.slug)!.cursor;
        if (cursor >= c.max_supply) throw new ReserveError(409, "sold out: every item is reserved or minted");
        index = permutation[cursor];
        setCursor.run(c.slug, cursor + 1);
      }
      minted = isMinted(bitmap, index);
      // A recovered mint predates this request. Only the usable item consumes its deposit.
      insertReservation.run(id, c.slug, index, wallet, burner,
        c.deposit_lamports && !minted ? depositSig : null,
        minted ? "confirmed" : "reserved", now, expiresAt, phase.id, phase.price);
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
  };
}
