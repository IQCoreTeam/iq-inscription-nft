// The co-signer: build the register instruction and partial-sign it as the
// registrar. The burner is the fee payer, the asset is a fresh keypair the
// client holds, the owner is the user's wallet. We add only the registrar
// signature and return the rest for the client to complete.

import { AddressLookupTableAccount, PublicKey, Transaction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { config } from "./config.ts";
import { withConnection } from "./rpcpool.ts";
import { buildClaimPassIx, buildRegisterItemIx, buildRegisterSingleIx, passOf, sigBytes } from "./program.ts";
import { assetUri } from "./metadata.ts";
import type { CollectionRow, ItemRow, ReservationRow } from "./db.ts";

export type CoSigned = { transaction: string; lastValidBlockHeight: number };

// The table only ever grows, so one read per process is enough.
let lookupTable: AddressLookupTableAccount | null = null;
async function loadLookupTable(): Promise<AddressLookupTableAccount> {
  if (!lookupTable) {
    const got = await withConnection((c) => c.getAddressLookupTable(config.lookupTable!, { commitment: "confirmed" }));
    if (!got.value) throw new Error(`lookup table ${config.lookupTable!.toBase58()} not found on chain`);
    lookupTable = got.value;
  }
  return lookupTable;
}

async function finish(ix: Awaited<ReturnType<typeof buildRegisterItemIx>>, feePayer: PublicKey): Promise<CoSigned> {
  const { blockhash, lastValidBlockHeight } = await withConnection((c) => c.getLatestBlockhash("confirmed"));
  if (config.lookupTable) {
    const message = new TransactionMessage({ payerKey: feePayer, recentBlockhash: blockhash, instructions: [ix] })
      .compileToV0Message([await loadLookupTable()]);
    const v0 = new VersionedTransaction(message);
    v0.sign([config.registrar]);
    return { transaction: Buffer.from(v0.serialize()).toString("base64"), lastValidBlockHeight };
  }
  const tx = new Transaction().add(ix);
  tx.feePayer = feePayer;
  tx.recentBlockhash = blockhash;
  tx.partialSign(config.registrar);
  return {
    transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    lastValidBlockHeight,
  };
}

export async function coSignRegisterItem(
  c: CollectionRow,
  item: ItemRow,
  r: ReservationRow,
  inscriptionSig: string,
  metaSig: string,
  asset: string,
  gate?: { pass?: PublicKey | null; holderNft?: PublicKey | null; holderToken?: PublicKey | null }
): Promise<CoSigned> {
  const ix = await buildRegisterItemIx(
    { collection: new PublicKey(c.core_collection), treasury: new PublicKey(c.treasury), currencyMint: c.currency_mint },
    {
      phaseId: r.phase_id,
      price: r.price_lamports,
      index: item.item_index,
      contentHash: Buffer.from(item.image_sha256, "hex"),
      inscriptionSig: sigBytes(inscriptionSig),
      metaSig: sigBytes(metaSig),
      name: item.name,
      uri: assetUri(metaSig),
      minter: new PublicKey(r.burner),
      owner: new PublicKey(r.wallet),
      asset: new PublicKey(asset),
      pass: gate?.pass ?? null,
      holderNft: gate?.holderNft ?? null,
      holderToken: gate?.holderToken ?? null,
    }
  );
  return finish(ix, new PublicKey(r.burner));
}

export async function buildClaimPassTx(a: {
  registry: PublicKey;
  phaseId: number;
  wallet: PublicKey;
  payer: PublicKey;
  proof: number[][];
}): Promise<CoSigned & { pass: string }> {
  const ix = await buildClaimPassIx(a);
  const { blockhash, lastValidBlockHeight } = await withConnection((c) => c.getLatestBlockhash("confirmed"));
  const tx = new Transaction().add(ix);
  tx.feePayer = a.payer;
  tx.recentBlockhash = blockhash;
  return {
    transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    lastValidBlockHeight,
    pass: passOf(a.registry, a.phaseId, a.wallet).toBase58(),
  };
}

export async function coSignRegisterSingle(c: CollectionRow, a: { wallet: string; burner: string; inscriptionSig: string; metaSig: string; name: string; asset: string }): Promise<CoSigned> {
  const ix = await buildRegisterSingleIx(
    { collection: new PublicKey(c.core_collection), treasury: new PublicKey(c.treasury), currencyMint: c.currency_mint },
    {
      inscriptionSig: sigBytes(a.inscriptionSig),
      metaSig: sigBytes(a.metaSig),
      name: a.name,
      uri: assetUri(a.metaSig),
      minter: new PublicKey(a.burner),
      owner: new PublicKey(a.wallet),
      asset: new PublicKey(a.asset),
    }
  );
  return finish(ix, new PublicKey(a.burner));
}
