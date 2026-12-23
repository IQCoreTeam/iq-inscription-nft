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
export function passOf(registry: PublicKey, phaseId: number, wallet: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [enc.encode("pass"), registry.toBuffer(), Buffer.from([phaseId]), wallet.toBuffer()],
    config.programId
  )[0];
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
// SOL collection every one is null (the program takes the system-transfer path);
// for a token collection they are the mint + the minter/treasury/platform ATAs.
function splAccounts(currencyMint: string | null | undefined, treasury: PublicKey, minter: PublicKey) {
  if (isSol(currencyMint)) {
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
  holderNft?: PublicKey | null;
  holderToken?: PublicKey | null;
}): Promise<TransactionInstruction> {
  const registry = registryOf(t.collection);
  const solPaid = a.price > 0 && isSol(t.currencyMint);
  return program.methods
    .registerItem(a.phaseId, new anchor.BN(a.price), a.index, Array.from(a.contentHash), Array.from(a.inscriptionSig), Array.from(a.metaSig), a.name, a.uri)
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
      // The SOL payees only when SOL moves; the token accounts only when tokens do.
      treasury: solPaid ? t.treasury : null,
      platformTreasury: solPaid ? PLATFORM_TREASURY : null,
      asset: a.asset,
      mplCoreProgram: MPL_CORE,
      systemProgram: SystemProgram.programId,
      ...splAccounts(a.price > 0 ? t.currencyMint : null, t.treasury, a.minter),
      holderNft: a.holderNft ?? null,
      holderToken: a.holderToken ?? null,
    })
    .instruction();
}

export function buildInitPhasesIx(registry: PublicKey, payer: PublicKey): Promise<TransactionInstruction> {
  return program.methods
    .initPhases()
    .accountsStrict({ payer, registry, phases: phasesOf(registry), systemProgram: SystemProgram.programId })
    .instruction();
}

export type PhaseConfigInput = {
  price: number;
  startAt?: number;
  endAt?: number;
  maxMints?: number;
  perWallet?: number;
  gate: "open" | "merkle" | "token" | "nft";
  root?: string; // 64-char hex for merkle
  listSig?: string; // base58 64-byte sig for merkle
  mint?: string; // base58 pubkey for token gate
  minAmount?: string | number; // raw integer u64 for token gate
  collection?: string; // base58 pubkey for nft gate
};

export function toAnchorPhaseConfig(input: PhaseConfigInput) {
  let gate: any;
  if (input.gate === "open") {
    gate = { open: {} };
  } else if (input.gate === "merkle") {
    if (!input.root || !/^[0-9a-fA-F]{64}$/.test(input.root)) throw new Error("merkle phase requires a 32-byte hex root");
    if (!input.listSig) throw new Error("merkle phase requires a base58 listSig");
    gate = { merkle: { root: Array.from(Buffer.from(input.root, "hex")), listSig: Array.from(sigBytes(input.listSig)) } };
  } else if (input.gate === "token") {
    if (!input.mint) throw new Error("token phase requires a mint pubkey");
    const min = new anchor.BN(String(input.minAmount ?? "0"));
    if (min.lten(0)) throw new Error("token phase requires minAmount > 0");
    gate = { token: { mint: new PublicKey(input.mint), minAmount: min } };
  } else if (input.gate === "nft") {
    if (!input.collection) throw new Error("nft phase requires a collection pubkey");
    gate = { nft: { collection: new PublicKey(input.collection) } };
  } else {
    throw new Error(`unknown gate ${String((input as any).gate)}`);
  }
  return {
    price: new anchor.BN(Math.max(0, Math.floor(Number(input.price) || 0))),
    startAt: new anchor.BN(Math.floor(Number(input.startAt) || 0)),
    endAt: new anchor.BN(Math.floor(Number(input.endAt) || 0)),
    maxMints: Math.max(0, Math.floor(Number(input.maxMints) || 0)),
    perWallet: Math.max(0, Math.floor(Number(input.perWallet) || 0)),
    gate,
  };
}

export function buildAddPhaseIx(registry: PublicKey, admin: PublicKey, input: PhaseConfigInput): Promise<TransactionInstruction> {
  return program.methods
    .addPhase(toAnchorPhaseConfig(input))
    .accountsStrict({ admin, registry, phases: phasesOf(registry) })
    .instruction();
}

export function buildUpdatePhaseIx(registry: PublicKey, admin: PublicKey, id: number, input: PhaseConfigInput): Promise<TransactionInstruction> {
  return program.methods
    .updatePhase(id, toAnchorPhaseConfig(input))
    .accountsStrict({ admin, registry, phases: phasesOf(registry) })
    .instruction();
}

export function buildRemovePhaseIx(registry: PublicKey, admin: PublicKey, id: number): Promise<TransactionInstruction> {
  return program.methods
    .removePhase(id)
    .accountsStrict({ admin, registry, phases: phasesOf(registry) })
    .instruction();
}

export function buildClaimPassIx(a: {
  payer: PublicKey;
  wallet: PublicKey;
  registry: PublicKey;
  phaseId: number;
  proof: number[][];
}): Promise<TransactionInstruction> {
  return program.methods
    .claimPass(a.phaseId, a.proof)
    .accountsStrict({
      payer: a.payer,
      wallet: a.wallet,
      registry: a.registry,
      phases: phasesOf(a.registry),
      pass: passOf(a.registry, a.phaseId, a.wallet),
      systemProgram: SystemProgram.programId,
    })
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
  shuffleCommit: string;
  bitmap: Uint8Array; // one bit per index, index i at bit i-1
};

// Raw, layout-tolerant decode. The Anchor coder is pinned to the current IDL and
// would throw on a pre-currency (unmigrated) registry; the fixed fields sit at
// the same offsets in both layouts, and the currency field (if present) is
// detected by the account size. So the backend reads old and new registries
// alike, which is what lets it deploy before the program upgrade + migration.
const registryDiscriminator = Buffer.from(idl.accounts.find((a: { name: string }) => a.name === "Registry").discriminator);
const FROZEN_END = 291; // 8 disc + fixed fields + 1 frozen byte
export async function fetchRegistry(registry: PublicKey, commitment: "confirmed" | "finalized" = "confirmed"): Promise<OnChainRegistry> {
  const info = await connection.getAccountInfo(registry, commitment);
  if (!info) throw new Error(`registry ${registry.toBase58()} not found on chain`);
  const d = info.data;
  if (!info.owner.equals(config.programId) || !d.subarray(0, 8).equals(registryDiscriminator)) {
    throw new Error("Invalid registry account");
  }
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
    shuffleCommit: d.subarray(258, 290).toString("hex"),
    bitmap: Uint8Array.from(d.subarray(vecOff + 4, vecOff + 4 + vecLen)),
  };
}

export type OnChainPhase = {
  id: number;
  minted: number;
  price: number;
  startAt: number;
  endAt: number; // 0 = no end
  maxMints: number; // 0 = no cap
  perWallet: number; // 0 = unlimited
  gate: "open" | "merkle" | "token" | "nft";
  needsPass: boolean;
  merkle?: { root: string; listSig: string };
  token?: { mint: string; minAmount: string };
  nft?: { collection: string };
};

export async function fetchPass(
  registry: PublicKey,
  phaseId: number,
  wallet: PublicKey
): Promise<{ exists: boolean; mints: number }> {
  const info = await withConnection((cn) => cn.getAccountInfo(passOf(registry, phaseId, wallet), "confirmed"));
  if (!info || info.data.length < 11) return { exists: false, mints: 0 };
  // Pass layout: 8 discriminator + 1 bump + 2 u16 LE mints.
  return { exists: true, mints: info.data.readUInt16LE(9) };
}

export async function fetchPhases(registry: PublicKey): Promise<OnChainPhase[]> {
  // Through the rotating pool: this read sits on the reservation path.
  const info = await withConnection((cn) => cn.getAccountInfo(phasesOf(registry), "confirmed"));
  if (!info) throw new Error(`no phases account for registry ${registry.toBase58()}`);
  const acc: any = program.coder.accounts.decode("phases", info.data);
  return acc.phases.map((p: any) => {
    const gate = Object.keys(p.config.gate)[0] as OnChainPhase["gate"];
    const body = p.config.gate[gate];
    const perWallet = Number(p.config.perWallet);
    const base: OnChainPhase = {
      id: p.id,
      minted: p.minted,
      price: p.config.price.toNumber(),
      startAt: p.config.startAt.toNumber(),
      endAt: p.config.endAt.toNumber(),
      maxMints: p.config.maxMints,
      perWallet,
      gate,
      needsPass: perWallet > 0 || gate === "merkle",
    };
    if (gate === "merkle" && body) {
      base.merkle = {
        root: Buffer.from(body.root).toString("hex"),
        listSig: bs58.encode(Uint8Array.from(body.listSig)),
      };
    } else if (gate === "token" && body) {
      base.token = {
        mint: new PublicKey(body.mint).toBase58(),
        minAmount: body.minAmount.toString(),
      };
    } else if (gate === "nft" && body) {
      base.nft = {
        collection: new PublicKey(body.collection).toBase58(),
      };
    }
    return base;
  });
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
