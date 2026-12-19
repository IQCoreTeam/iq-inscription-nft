// The on-chain program surface the backend touches: PDA derivation, the
// register instruction builders, and account reads for the reconciler. Anchor
// builds instructions offline; only the account reads hit the chain, through
// the provider's primary connection. The security-critical verification read is
// the rotating pool's job (verifier.ts), not this file.

import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { publicKey as umiPk } from "@metaplex-foundation/umi";
import { fetchAssetsByCollection, fetchCollection } from "@metaplex-foundation/mpl-core";
import { config, idl, MPL_CORE } from "./config.ts";
import { isSol, tokenProgramFor, ataFor, SOL_SENTINEL } from "./currencies.ts";
import { withConnection } from "./rpcpool.ts";

const connection = new Connection(config.rpcUrls[0], "confirmed");
const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(config.registrar), {
  commitment: "confirmed",
});
export const program = new anchor.Program(idl, provider);
export const PLATFORM_TREASURY = new PublicKey("EWNSTD8tikwqHMcRNuuNbZrnYJUiJdKq9UXLXSEU4wZ1");
const bs58 = anchor.utils.bytes.bs58;
const enc = new TextEncoder();

export function registryOf(collection: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([enc.encode("registry"), collection.toBuffer()], config.programId)[0];
}
export function collectionAuthOf(registry: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([enc.encode("collection-auth"), registry.toBuffer()], config.programId)[0];
}
export function phasesOf(registry: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([enc.encode("phases"), registry.toBuffer()], config.programId)[0];
}
export function inscriptionPda(sig: Uint8Array): PublicKey {
  return PublicKey.findProgramAddressSync(
    [enc.encode("inscription"), Buffer.from(sig.slice(0, 32)), Buffer.from(sig.slice(32))],
    config.programId
  )[0];
}

export const sigBytes = (base58: string): Uint8Array => {
  const b = bs58.decode(base58);
  if (b.length !== 64) throw new Error(`signature is ${b.length} bytes, expected 64`);
  return b;
};

type Target = { collection: PublicKey; treasury: PublicKey; currencyMint?: string | null };

// The optional SPL payment accounts for register_item / register_single. For a
// SOL collection or a free mint (price === 0) every one is null; for a paid
// token mint they are the mint + the minter/treasury/platform ATAs.
function splAccounts(currencyMint: string | null | undefined, treasury: PublicKey, minter: PublicKey, price?: number) {
  if (isSol(currencyMint) || price === 0) {
    return { currencyMint: null, minterToken: null, treasuryToken: null, platformToken: null, tokenProgram: null };
  }
  const mint = new PublicKey(currencyMint as string);
  const prog = tokenProgramFor(currencyMint as string);
  return {
    currencyMint: mint,
    minterToken: ataFor(minter, mint, prog),
    treasuryToken: ataFor(treasury, mint, prog),
    platformToken: ataFor(PLATFORM_TREASURY, mint, prog),
    tokenProgram: prog,
  };
}

// The program's deposit rule (DEPOSIT_CAP_LAMPORTS in lib.rs): the part of a SOL
// price paid to the creator at reservation. The program subtracts the same
// amount at mint, so the two constants must stay equal.
const DEPOSIT_CAP_LAMPORTS = 14_000_000;
export const depositFor = (price: number, currencyMint: string | null | undefined): number =>
  isSol(currencyMint) ? Math.min(price, DEPOSIT_CAP_LAMPORTS) : 0;

export function buildRegisterItemIx(t: Target, a: {
  phaseId: number;
  price: number; // the price reserved at; the program refuses a different one
  index: number;
  contentHash: Uint8Array; // 32
  inscriptionSig: Uint8Array; // 64
  metaSig: Uint8Array; // 64
  name: string;
  uri: string;
  minter: PublicKey;
  owner: PublicKey;
  asset: PublicKey;
  pass?: PublicKey | null;
}): Promise<TransactionInstruction> {
  const registry = registryOf(t.collection);
  // SOL treasury accounts are omitted on SPL and free mints so SPL + Pass
  // register_item transactions stay under the 1232-byte legacy tx limit.
  const needSol = a.price > 0 && isSol(t.currencyMint);
  return program.methods
    .registerItem(a.phaseId, new anchor.BN(String(a.price)), a.index, Array.from(a.contentHash), Array.from(a.inscriptionSig), Array.from(a.metaSig), a.name, a.uri)
    .accountsStrict({
      minter: a.minter,
      owner: a.owner,
      registrar: config.registrar.publicKey,
      registry,
      phases: phasesOf(registry),
      pass: a.pass ?? null,
      inscriptionRecord: inscriptionPda(a.inscriptionSig),
      collection: t.collection,
      collectionAuth: collectionAuthOf(registry),
      treasury: needSol ? t.treasury : null,
      platformTreasury: needSol ? PLATFORM_TREASURY : null,
      asset: a.asset,
      mplCoreProgram: MPL_CORE,
      systemProgram: SystemProgram.programId,
      ...splAccounts(t.currencyMint, t.treasury, a.minter, a.price),
    })
    .instruction();
}

export function buildInitPhasesIx(registry: PublicKey, payer: PublicKey): Promise<TransactionInstruction> {
  return program.methods
    .initPhases()
    .accountsStrict({ payer, registry, phases: phasesOf(registry), systemProgram: SystemProgram.programId })
    .instruction();
}

export function buildRegisterSingleIx(t: Target, a: {
  inscriptionSig: Uint8Array;
  metaSig: Uint8Array;
  name: string;
  uri: string;
  minter: PublicKey;
  owner: PublicKey;
  asset: PublicKey;
}): Promise<TransactionInstruction> {
  const registry = registryOf(t.collection);
  return program.methods
    .registerSingle(Array.from(a.inscriptionSig), Array.from(a.metaSig), a.name, a.uri)
    .accountsStrict({
      minter: a.minter,
      owner: a.owner,
      registrar: config.registrar.publicKey,
      registry,
      inscriptionRecord: inscriptionPda(a.inscriptionSig),
      collection: t.collection,
      collectionAuth: collectionAuthOf(registry),
      treasury: t.treasury,
      platformTreasury: PLATFORM_TREASURY,
      asset: a.asset,
      mplCoreProgram: MPL_CORE,
      systemProgram: SystemProgram.programId,
      ...splAccounts(t.currencyMint, t.treasury, a.minter),
    })
    .instruction();
}

export type OnChainSlot = {
  index: number;
  owner: string;
  asset: string;
  inscriptionSig: string; // base58
  metaSig: string; // base58
  registeredAt: number;
};

export type OnChainRegistry = {
  minted: number;
  maxSupply: number;
  priceLamports: number;
  depositLamports: number;
  frozen: boolean;
  treasury: string;
  registrar: string;
  admin: string;
  currency: string; // "SOL" or the mint base58
  bitmap: Uint8Array; // one bit per index, index i at bit i-1
};

// Raw, layout-tolerant decode. The Anchor coder is pinned to the current IDL and
// would throw on a pre-currency (unmigrated) registry; the fixed fields sit at
// the same offsets in both layouts, and the currency field (if present) is
// detected by the account size. So the backend reads old and new registries
// alike, which is what lets it deploy before the program upgrade + migration.
const FROZEN_END = 291; // 8 disc + fixed fields + 1 frozen byte
export async function fetchRegistry(registry: PublicKey): Promise<OnChainRegistry> {
  const info = await connection.getAccountInfo(registry, "confirmed");
  if (!info) throw new Error(`registry ${registry.toBase58()} not found on chain`);
  const d = info.data;
  const pk = (o: number) => new PublicKey(d.subarray(o, o + 32)).toBase58();
  const maxSupply = d.readUInt32LE(138);
  const oldTotal = FROZEN_END + 4 + Math.ceil(maxSupply / 8);
  const newLayout = d.length === oldTotal + 32;
  if (!newLayout && d.length !== oldTotal) {
    throw new Error(`registry ${registry.toBase58()} unexpected size ${d.length}`);
  }
  const currency = newLayout ? pk(FROZEN_END) : SOL_SENTINEL;
  const vecOff = newLayout ? FROZEN_END + 32 : FROZEN_END;
  const vecLen = d.readUInt32LE(vecOff);
  return {
    minted: d.readUInt32LE(142),
    maxSupply,
    priceLamports: Number(d.readBigUInt64LE(146)),
    depositLamports: Number(d.readBigUInt64LE(154)),
    frozen: d[290] === 1,
    treasury: pk(106),
    registrar: pk(42),
    admin: pk(74),
    currency: currency === SOL_SENTINEL ? "SOL" : currency,
    bitmap: Uint8Array.from(d.subarray(vecOff + 4, vecOff + 4 + vecLen)),
  };
}

export type OnChainPhase = {
  id: number;
  minted: number;
  price: number;
  priceRaw?: string;
  startAt: number;
  endAt: number; // 0 = no end
  maxMints: number; // 0 = no cap
  perWallet: number; // 0 = unlimited
  gate: "open" | "merkle" | "token" | "nft";
};

const MAX_SAFE_BI = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BI = BigInt(Number.MIN_SAFE_INTEGER);
function bnToClampedInt(v: anchor.BN): number {
  const bi = BigInt(v.toString());
  if (bi > MAX_SAFE_BI) return Number.MAX_SAFE_INTEGER;
  if (bi < MIN_SAFE_BI) return Number.MIN_SAFE_INTEGER;
  return Number(bi);
}

export async function fetchPhases(registry: PublicKey): Promise<OnChainPhase[]> {
  const addr = phasesOf(registry);
  const info = await withConnection((cn) => cn.getAccountInfo(addr, "confirmed"), { retableOnNull: true });
  if (!info) throw new Error(`phases account ${addr.toBase58()} not found on chain`);
  const acc: any = program.coder.accounts.decode("phases", info.data);
  return acc.phases.map((p: any) => ({
    id: p.id,
    minted: p.minted,
    price: Number(BigInt(p.config.price.toString())),
    priceRaw: p.config.price.toString(),
    startAt: bnToClampedInt(p.config.startAt),
    endAt: bnToClampedInt(p.config.endAt),
    maxMints: p.config.maxMints,
    perWallet: p.config.perWallet,
    gate: Object.keys(p.config.gate)[0],
  }));
}

export const isMinted = (bitmap: Uint8Array, index: number): boolean =>
  ((bitmap[(index - 1) >> 3] ?? 0) >> ((index - 1) & 7) & 1) === 1;

export function mintedIndicesOf(bitmap: Uint8Array, maxSupply: number): number[] {
  const out: number[] = [];
  for (let i = 1; i <= maxSupply; i++) if (isMinted(bitmap, i)) out.push(i);
  return out;
}

// Every asset of a collection, read from Metaplex Core itself (getProgramAccounts
// on mpl-core filtered by the collection), with the index and both inscription
// sigs taken from the Attributes our program wrote. The on-chain index -> asset
// map, and what makes a wiped database a restart.
const umi = createUmi(config.rpcUrls[0], { commitment: "confirmed" });
// The creator royalty a collection carries on chain (its Core Royalties plugin),
// in basis points. Fixed at deploy, so it is read once per collection.
const royaltyCache = new Map<string, number>();
export async function royaltyBps(collection: string): Promise<number> {
  let bps = royaltyCache.get(collection);
  if (bps === undefined) {
    bps = (await fetchCollection(umi, umiPk(collection))).royalties?.basisPoints ?? 0;
    royaltyCache.set(collection, bps);
  }
  return bps;
}

export async function fetchCollectionAssets(collection: PublicKey): Promise<OnChainSlot[]> {
  const assets = await fetchAssetsByCollection(umi, umiPk(collection.toBase58()));
  const out: OnChainSlot[] = [];
  for (const a of assets) {
    const attrs = Object.fromEntries(((a as any).attributes?.attributeList ?? []).map((x: any) => [x.key, x.value]));
    if (!attrs.inscription || !attrs.metadata) continue; // not one of ours
    out.push({
      index: Number(attrs.index ?? 0),
      owner: a.owner.toString(),
      asset: a.publicKey.toString(),
      inscriptionSig: bs58.encode(Buffer.from(attrs.inscription, "hex")),
      metaSig: bs58.encode(Buffer.from(attrs.metadata, "hex")),
      registeredAt: 0,
    });
  }
  return out;
}
