// Program tests for iq-inscription-nft, ported from bible-nft's registrar test
// table. Runs against a localnet started by `anchor test` with mpl-core and the
// platform treasury cloned from mainnet (Anchor.toml). Plain asserts, no
// framework: each row prints one line, any throw fails the run.

import * as anchor from "@coral-xyz/anchor";
import BN from "bn.js";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { keypairIdentity, publicKey as umiPk, generateSigner } from "@metaplex-foundation/umi";
import { fromWeb3JsKeypair, toWeb3JsPublicKey } from "@metaplex-foundation/umi-web3js-adapters";
import {
  createCollection,
  createCollectionV2,
  createV2,
  fetchAssetV1,
  fetchCollection,
  fetchCollectionV1,
  ruleSet,
} from "@metaplex-foundation/mpl-core";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { burn, createMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { transferV1 } from "@metaplex-foundation/mpl-core";
import { AddressLookupTableProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------- harness ----------

// One commitment for blockhash, preflight and confirmation: with the default
// "processed" preflight a just-confirmed account can be invisible to the next call.
const env = anchor.AnchorProvider.env();
const provider = new anchor.AnchorProvider(env.connection, env.wallet, { commitment: "confirmed", preflightCommitment: "confirmed" });
anchor.setProvider(provider);
const connection = provider.connection;
const idl = JSON.parse(readFileSync(join(ROOT, "target/idl/iq_inscription_nft.json"), "utf8"));
const program = new anchor.Program(idl, provider);
const PROGRAM_ID: PublicKey = program.programId;
const MPL_CORE = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
const PLATFORM_TREASURY = new PublicKey("EWNSTD8tikwqHMcRNuuNbZrnYJUiJdKq9UXLXSEU4wZ1");
const PLATFORM_FEE_BPS = 500;
const MAX_SUPPLY = 20;
const URI = "https://gateway.iqlabs.dev/nft/" + "M".repeat(88); // 119 bytes, the real shape
const URI_MAX = "u".repeat(160);

const adminKp = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.ANCHOR_WALLET!, "utf8")))
);
const registrarKp = Keypair.generate();
const registrar2Kp = Keypair.generate();
const minterKp = Keypair.generate(); // the user's burner: fee payer
const ownerKp = Keypair.generate(); // the user's wallet: receives the asset
const attackerKp = Keypair.generate();
const treasuryPk = Keypair.generate().publicKey;

const umi = createUmi(connection.rpcEndpoint, { commitment: "confirmed" }).use(
  keypairIdentity(fromWeb3JsKeypair(adminKp))
);
const collectionSigner = generateSigner(umi);
const collectionPk = toWeb3JsPublicKey(collectionSigner.publicKey);

const registryOf = (collection: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("registry"), collection.toBuffer()], PROGRAM_ID)[0];
const authOf = (registry: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("collection-auth"), registry.toBuffer()], PROGRAM_ID)[0];
const phasesOf = (registry: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("phases"), registry.toBuffer()], PROGRAM_ID)[0];
const passOf = (registry: PublicKey, phaseId: number, wallet: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("pass"), registry.toBuffer(), Buffer.from([phaseId]), wallet.toBuffer()], PROGRAM_ID)[0];
const registryPda = registryOf(collectionPk);
const DEPOSIT_CAP = 14_000_000;
// Fetch the blockhash, simulate and confirm at one commitment, or preflight can miss the blockhash.
const CONF = { commitment: "confirmed", preflightCommitment: "confirmed" } as const;
// No SPL currency in these tables: the five optional payment accounts are absent.
const NO_CURRENCY = { currencyMint: null, minterToken: null, treasuryToken: null, platformToken: null, tokenProgram: null };
const OPEN = { open: {} };
const phaseCfg = (o: { price?: number; startAt?: number; endAt?: number; maxMints?: number; perWallet?: number; gate?: any }) => ({
  price: new BN(o.price ?? 0),
  startAt: new BN(o.startAt ?? 0),
  endAt: new BN(o.endAt ?? 0),
  maxMints: o.maxMints ?? 0,
  perWallet: o.perWallet ?? 0,
  gate: o.gate ?? OPEN,
});
const editAcc = (admin: PublicKey, registry = registryPda) => ({ admin, registry, phases: phasesOf(registry) });
// The program's allow-list tree: leaf = sha256(0, wallet), node = sha256(1, min, max).
const sha = (...parts: Buffer[]) => createHash("sha256").update(Buffer.concat(parts)).digest();
function merkle(wallets: PublicKey[]) {
  let level = wallets.map((w) => sha(Buffer.from([0]), w.toBuffer()));
  const levels = [level];
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const [a, b] = [level[i], level[i + 1] ?? level[i]].sort(Buffer.compare);
      next.push(sha(Buffer.from([1]), a, b));
    }
    levels.push((level = next));
  }
  const proof = (i: number) =>
    levels.slice(0, -1).map((l) => {
      const sib = l[i ^ 1] ?? l[i];
      i >>= 1;
      return Array.from(sib);
    });
  return { root: Array.from(level[0]), proof };
}
const collectionAuthPda = authOf(registryPda);
// The registry's minted bitmap: index i lives at bit i-1.
const bitSet = (bitmap: number[], index: number) => (bitmap[Math.floor((index - 1) / 8)] >> ((index - 1) % 8)) & 1;
const inscriptionPda = (sig: number[]) =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("inscription"), Buffer.from(sig.slice(0, 32)), Buffer.from(sig.slice(32))],
    PROGRAM_ID
  )[0];
// Deterministic fake 64-byte signatures, distinct per seed.
const sigOf = (seed: number) => Array.from({ length: 64 }, (_, i) => (seed * 7 + i) % 256);
const hashOf = (seed: number) => Array.from({ length: 32 }, (_, i) => (seed * 3 + i) % 256);
const hex = (bytes: number[]) => bytes.map((b) => b.toString(16).padStart(2, "0")).join("");

let passed = 0;
async function test(label: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`ok ${label}`);
  } catch (e) {
    console.error(`FAIL ${label}`);
    throw e;
  }
}

async function expectFail(p: Promise<unknown>, needle: string, label: string) {
  try {
    await p;
  } catch (e: any) {
    const text = `${e}${e?.logs ? "\n" + e.logs.join("\n") : ""}`;
    assert.ok(
      text.includes(needle),
      `${label}: failed for the wrong reason.\nwanted: ${needle}\ngot: ${text.slice(0, 1200)}`
    );
    return;
  }
  assert.fail(`${label}: expected failure, but it succeeded`);
}

type ItemOpts = {
  index: number;
  asset: PublicKey;
  registry?: PublicKey;
  collection?: PublicKey;
  minter?: PublicKey;
  owner?: PublicKey;
  registrar?: PublicKey;
  treasury?: PublicKey;
  platformTreasury?: PublicKey;
  name?: string;
  uri?: string;
  contentHash?: number[];
  inscriptionSig?: number[];
  metaSig?: number[];
  phaseId?: number;
  expectedPrice?: number;
  pass?: PublicKey | null;
  holderNft?: PublicKey | null;
  holderToken?: PublicKey | null;
  noSolPayees?: boolean;
};

function registerItemIx(o: ItemOpts): Promise<TransactionInstruction> {
  const registry = o.registry ?? registryPda;
  const sig = o.inscriptionSig ?? sigOf(o.index);
  return program.methods
    .registerItem(o.phaseId ?? 0, new BN(o.expectedPrice ?? 0), o.index, o.contentHash ?? hashOf(o.index), sig, o.metaSig ?? sigOf(1000 + o.index), o.name ?? `Item #${o.index}`, o.uri ?? URI)
    .accountsStrict({
      minter: o.minter ?? minterKp.publicKey,
      owner: o.owner ?? ownerKp.publicKey,
      registrar: o.registrar ?? registrarKp.publicKey,
      registry,
      phases: phasesOf(registry),
      pass: o.pass ?? null,
      inscriptionRecord: inscriptionPda(sig),
      collection: o.collection ?? collectionPk,
      collectionAuth: authOf(registry),
      treasury: o.noSolPayees ? null : o.treasury ?? treasuryPk,
      platformTreasury: o.noSolPayees ? null : o.platformTreasury ?? PLATFORM_TREASURY,
      asset: o.asset,
      mplCoreProgram: MPL_CORE,
      ...NO_CURRENCY,
      holderNft: o.holderNft ?? null,
      holderToken: o.holderToken ?? null,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

const claimPass = (phaseId: number, wallet: PublicKey, proof: number[][] = [], registry = registryPda) =>
  program.methods
    .claimPass(phaseId, proof)
    .accountsStrict({
      payer: minterKp.publicKey,
      wallet,
      registry,
      phases: phasesOf(registry),
      pass: passOf(registry, phaseId, wallet),
      systemProgram: SystemProgram.programId,
    })
    .signers([minterKp])
    .rpc(CONF);

const initPhases = (registry: PublicKey) =>
  program.methods
    .initPhases()
    .accountsStrict({ payer: adminKp.publicKey, registry, phases: phasesOf(registry), systemProgram: SystemProgram.programId })
    .rpc(CONF);

// Build, sign and send the way production will: the burner is the fee payer, the
// registrar co-signs, the asset is an ephemeral keypair. Plain legacy tx.
async function send(
  ix: TransactionInstruction,
  o: { minterKp?: Keypair; registrarKp?: Keypair; stripRegistrarSigner?: boolean; extraIxs?: TransactionInstruction[] },
  assetKp: Keypair
): Promise<{ sig: string; size: number }> {
  if (o.stripRegistrarSigner) {
    const meta = ix.keys.find((k) => k.pubkey.equals(o.registrarKp?.publicKey ?? registrarKp.publicKey));
    meta!.isSigner = false;
  }
  const payer = o.minterKp ?? minterKp;
  const tx = new Transaction().add(...(o.extraIxs ?? []), ix);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  const signers = [payer, assetKp];
  if (!o.stripRegistrarSigner) signers.push(o.registrarKp ?? registrarKp);
  tx.sign(...signers);
  const raw = tx.serialize();
  const sig = await connection.sendRawTransaction(raw, { skipPreflight: false });
  await connection.confirmTransaction(sig, "confirmed");
  return { sig, size: raw.length };
}

const sendItem = (o: ItemOpts & Parameters<typeof send>[1], assetKp: Keypair) =>
  registerItemIx({ ...o, asset: assetKp.publicKey }).then((ix) => send(ix, o, assetKp));

const lamports = (pk: PublicKey) => connection.getBalance(pk, "confirmed");

async function waitAssetUri(pubkey: PublicKey, want: string, tries = 12): Promise<string> {
  let uri = "";
  for (let i = 0; i < tries; i++) {
    uri = (await fetchAssetV1(umi, umiPk(pubkey.toBase58()))).uri;
    if (uri === want) return uri;
    await new Promise((r) => setTimeout(r, 400));
  }
  return uri;
}

function initIx(o: {
  collection: PublicKey;
  maxSupply: number;
  price?: number;
  admin?: PublicKey;
  registrar?: PublicKey;
}) {
  const registry = registryOf(o.collection);
  return program.methods
    .initializeRegistry(
      o.maxSupply,
      hashOf(99),
      sigOf(99),
      Array.from({ length: 32 }, () => 7), // shuffle commit, opaque to the program
      o.registrar ?? registrarKp.publicKey,
      o.admin ?? adminKp.publicKey,
      new BN(o.price ?? 0),
      treasuryPk,
      PublicKey.default
    )
    .accountsStrict({
      payer: adminKp.publicKey,
      collection: o.collection,
      registry,
      collectionAuth: authOf(registry),
      systemProgram: SystemProgram.programId,
    });
}

async function newCollection(name: string, withRoyalties = true) {
  const signer = generateSigner(umi);
  const pk = toWeb3JsPublicKey(signer.publicKey);
  await createCollection(umi, {
    collection: signer,
    updateAuthority: umiPk(authOf(registryOf(pk)).toBase58()),
    name,
    uri: URI,
    plugins: withRoyalties
      ? [
          {
            type: "Royalties",
            basisPoints: 500,
            creators: [{ address: umiPk(adminKp.publicKey.toBase58()), percentage: 100 }],
            ruleSet: ruleSet("None"),
          },
        ]
      : [],
  }).sendAndConfirm(umi);
  return pk;
}

// ---------- run ----------

async function main() {
  console.log(`localnet ${connection.rpcEndpoint}, program ${PROGRAM_ID.toBase58()}`);

  for (const kp of [minterKp, attackerKp, registrarKp]) {
    const sig = await connection.requestAirdrop(kp.publicKey, 10_000_000_000);
    await connection.confirmTransaction(sig, "confirmed");
  }
  if ((await lamports(adminKp.publicKey)) < 2_000_000_000) {
    const sig = await connection.requestAirdrop(adminKp.publicKey, 10_000_000_000);
    await connection.confirmTransaction(sig, "confirmed");
  }

  // -- setup: collection born under the program PDA, Royalties plugin on it --
  await createCollection(umi, {
    collection: collectionSigner,
    updateAuthority: umiPk(collectionAuthPda.toBase58()),
    name: "Pixel Monks",
    uri: URI,
    plugins: [
      {
        type: "Royalties",
        basisPoints: 500,
        creators: [{ address: umiPk(adminKp.publicKey.toBase58()), percentage: 100 }],
        ruleSet: ruleSet("None"),
      },
    ],
  }).sendAndConfirm(umi);

  await test("initialize_registry accepts a PDA-owned collection and records every field", async () => {
    await initIx({ collection: collectionPk, maxSupply: MAX_SUPPLY }).rpc();
    const reg: any = await (program.account as any).registry.fetch(registryPda);
    assert.equal(reg.maxSupply, MAX_SUPPLY);
    assert.equal(reg.minted, 0);
    assert.equal(reg.frozen, false);
    assert.equal(reg.admin.toBase58(), adminKp.publicKey.toBase58());
    assert.equal(reg.registrar.toBase58(), registrarKp.publicKey.toBase58());
    assert.deepEqual(Array.from(reg.manifestHash), hashOf(99));
    assert.deepEqual(Array.from(reg.manifestSig), sigOf(99));
  });

  await test("init_phases: anyone creates the one open phase at the registry price, once", async () => {
    await expectFail(sendItem({ index: 1, asset: PublicKey.default }, Keypair.generate()), "AccountNotInitialized", "mint before phases exist");
    await program.methods
      .initPhases()
      .accountsStrict({ payer: attackerKp.publicKey, registry: registryPda, phases: phasesOf(registryPda), systemProgram: SystemProgram.programId })
      .signers([attackerKp])
      .rpc(CONF);
    const ph: any = await (program.account as any).phases.fetch(phasesOf(registryPda));
    assert.equal(ph.phases.length, 1);
    assert.equal(ph.phases[0].id, 0);
    assert.equal(ph.phases[0].config.price.toNumber(), 0);
    assert.ok(ph.phases[0].config.gate.open, "default phase is open");
    await expectFail(initPhases(registryPda), "already in use", "init_phases twice");
  });

  await test("initialize_registry rejects a collection not under the program PDA", async () => {
    const rogue = generateSigner(umi);
    await createCollectionV2(umi, { collection: rogue, name: "Rogue", uri: URI }).sendAndConfirm(umi);
    await expectFail(
      initIx({ collection: toWeb3JsPublicKey(rogue.publicKey), maxSupply: 5 }).rpc(),
      "CollectionNotUnderProgramAuthority",
      "rogue collection"
    );
  });

  // -- happy path: price 0, owner is not the payer --
  const asset1 = Keypair.generate();
  await test("register_item: asset to owner, bit set, inscription record populated, 4 attributes, registrar pays nothing", async () => {
    const before = {
      registrar: await lamports(registrarKp.publicKey),
      minter: await lamports(minterKp.publicKey),
      treasury: await lamports(treasuryPk),
      platform: await lamports(PLATFORM_TREASURY),
    };
    await sendItem({ index: 1, asset: asset1.publicKey }, asset1);
    const after = {
      registrar: await lamports(registrarKp.publicKey),
      minter: await lamports(minterKp.publicKey),
      treasury: await lamports(treasuryPk),
      platform: await lamports(PLATFORM_TREASURY),
    };
    assert.equal(after.registrar - before.registrar, 0, "registrar must not fund mints");
    assert.equal(after.treasury - before.treasury, 0, "price 0 moves nothing");
    assert.equal(after.platform - before.platform, 0, "fee on price 0 is 0");
    assert.ok(before.minter - after.minter > 0, "the burner pays fees and rent");

    const regAfter: any = await (program.account as any).registry.fetch(registryPda);
    const bitmap = Array.from(regAfter.mintedBitmap as number[]);
    assert.equal(bitmap.length, Math.ceil(MAX_SUPPLY / 8), "bitmap sized from max_supply");
    assert.equal(bitSet(bitmap, 1), 1, "bit 1 set");
    assert.equal(bitSet(bitmap, 2), 0, "bit 2 clear");

    const rec: any = await (program.account as any).inscriptionRecord.fetch(inscriptionPda(sigOf(1)));
    assert.equal(rec.asset.toBase58(), asset1.publicKey.toBase58());
    assert.equal(rec.collection.toBase58(), collectionPk.toBase58());
    assert.equal(rec.index, 1);
    assert.deepEqual(Array.from(rec.contentHash), hashOf(1));
    assert.deepEqual(Array.from(rec.metaSig), sigOf(1001));

    const asset = await fetchAssetV1(umi, umiPk(asset1.publicKey.toBase58()));
    assert.equal(asset.owner.toString(), ownerKp.publicKey.toBase58(), "owner is the user wallet, not the burner");
    assert.equal(asset.updateAuthority.type, "Collection");
    assert.equal(asset.updateAuthority.address?.toString(), collectionPk.toBase58());
    assert.equal(asset.name, "Item #1");
    assert.equal(asset.uri, URI);
    const list = (asset as any).attributes?.attributeList ?? [];
    assert.deepEqual(
      list.map((a: any) => [a.key, a.value]),
      [
        ["index", "1"],
        ["inscription", hex(sigOf(1))],
        ["metadata", hex(sigOf(1001))],
        ["std", "iqnft-0.1"],
      ]
    );
    const reg: any = await (program.account as any).registry.fetch(registryPda);
    assert.equal(reg.minted, 1);
  });

  await test("duplicate index fails (bit already set)", async () => {
    await expectFail(sendItem({ index: 1, asset: PublicKey.default, inscriptionSig: sigOf(500) }, Keypair.generate()), "IndexAlreadyMinted", "index 1 twice");
  });

  await test("duplicate inscription fails on a fresh index (one NFT per inscription)", async () => {
    await expectFail(sendItem({ index: 2, asset: PublicKey.default, inscriptionSig: sigOf(1) }, Keypair.generate()), "already in use", "sig of item 1 again");
  });

  await test("duplicate index inside one transaction fails and rolls back", async () => {
    const a = Keypair.generate();
    const b = Keypair.generate();
    // Empty name/uri and no payees (the price is 0) so two full instructions fit one legacy tx; the point is the rollback.
    const first = await registerItemIx({ index: 2, asset: a.publicKey, name: "", uri: "", noSolPayees: true });
    const second = await registerItemIx({ index: 2, asset: b.publicKey, inscriptionSig: sigOf(501), name: "", uri: "", noSolPayees: true });
    const tx = new Transaction().add(first, second);
    tx.feePayer = minterKp.publicKey;
    tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
    tx.sign(minterKp, a, b, registrarKp);
    await expectFail(connection.sendRawTransaction(tx.serialize()), "IndexAlreadyMinted", "double in one tx");
    assert.equal(await connection.getAccountInfo(inscriptionPda(sigOf(2))), null, "first instruction rolled back");
    const reg: any = await (program.account as any).registry.fetch(registryPda);
    assert.equal(bitSet(Array.from(reg.mintedBitmap), 2), 0, "bit 2 still clear after rollback");
  });

  await test("wrong registrar signer rejected", async () => {
    await expectFail(
      sendItem({ index: 2, asset: PublicKey.default, registrar: registrar2Kp.publicKey, registrarKp: registrar2Kp }, Keypair.generate()),
      "UnauthorizedRegistrar",
      "registrar2 before rotation"
    );
  });

  await test("missing registrar signature rejected", async () => {
    await expectFail(sendItem({ index: 2, asset: PublicKey.default, stripRegistrarSigner: true }, Keypair.generate()), "AccountNotSigner", "no registrar sig");
  });

  await test("index 0 and max_supply+1 rejected", async () => {
    await expectFail(sendItem({ index: 0, asset: PublicKey.default }, Keypair.generate()), "IndexOutOfRange", "index 0");
    await expectFail(sendItem({ index: MAX_SUPPLY + 1, asset: PublicKey.default }, Keypair.generate()), "IndexOutOfRange", "index max+1");
  });

  await test("frozen registry rejects mints, unfreeze restores", async () => {
    await program.methods.setFrozen(true).accountsStrict({ admin: adminKp.publicKey, registry: registryPda }).rpc();
    await expectFail(sendItem({ index: 2, asset: PublicKey.default }, Keypair.generate()), "Frozen", "frozen mint");
    await program.methods.setFrozen(false).accountsStrict({ admin: adminKp.publicKey, registry: registryPda }).rpc();
    await sendItem({ index: 2, asset: PublicKey.default }, Keypair.generate());
  });

  await test("rotate_registrar: old key rejected, new key accepted", async () => {
    await program.methods.rotateRegistrar(registrar2Kp.publicKey).accountsStrict({ admin: adminKp.publicKey, registry: registryPda }).rpc();
    await expectFail(sendItem({ index: 4, asset: PublicKey.default }, Keypair.generate()), "UnauthorizedRegistrar", "old registrar");
    await sendItem({ index: 4, asset: PublicKey.default, registrar: registrar2Kp.publicKey, registrarKp: registrar2Kp }, Keypair.generate());
    await program.methods.rotateRegistrar(registrarKp.publicKey).accountsStrict({ admin: adminKp.publicKey, registry: registryPda }).rpc();
  });

  await test("admin instructions reject a non-admin", async () => {
    const acc = { admin: attackerKp.publicKey, registry: registryPda };
    await expectFail(program.methods.setFrozen(true).accountsStrict(acc).signers([attackerKp]).rpc(), "UnauthorizedAdmin", "attacker set_frozen");
    await expectFail(program.methods.rotateRegistrar(attackerKp.publicKey).accountsStrict(acc).signers([attackerKp]).rpc(), "UnauthorizedAdmin", "attacker rotate");
    await expectFail(program.methods.setTreasury(attackerKp.publicKey).accountsStrict(acc).signers([attackerKp]).rpc(), "UnauthorizedAdmin", "attacker set_treasury");
    await expectFail(program.methods.updatePhase(0, phaseCfg({ price: 1 })).accountsStrict(editAcc(attackerKp.publicKey)).signers([attackerKp]).rpc(), "UnauthorizedAdmin", "attacker update_phase");
    await expectFail(program.methods.addPhase(phaseCfg({})).accountsStrict(editAcc(attackerKp.publicKey)).signers([attackerKp]).rpc(), "UnauthorizedAdmin", "attacker add_phase");
    await expectFail(program.methods.removePhase(0).accountsStrict(editAcc(attackerKp.publicKey)).signers([attackerKp]).rpc(), "UnauthorizedAdmin", "attacker remove_phase");
  });

  await test("transfer_admin requires both signatures and rotates only the selected registry", async () => {
    const oldAdmin = Keypair.generate();
    const newAdmin = Keypair.generate();
    const collection = await newCollection("Admin Rotation");
    const registry = registryOf(collection);
    await initIx({ collection, maxSupply: MAX_SUPPLY, admin: oldAdmin.publicKey }).rpc();

    const registryAccount = (program.account as any).registry;
    const before = await registryAccount.fetch(registry);
    const otherBefore = await registryAccount.fetch(registryPda);
    const transfer = (admin: PublicKey) => program.methods.transferAdmin().accountsStrict({
      current: { admin, registry },
      newAdmin: newAdmin.publicKey,
    });

    // The provider is a separate fee payer so it cannot supply either signature.
    for (const [missing, signer] of [[oldAdmin, newAdmin], [newAdmin, oldAdmin]]) {
      const ix = await transfer(oldAdmin.publicKey).instruction();
      const account = ix.keys.find((key) => key.pubkey.equals(missing.publicKey));
      assert.ok(account?.isSigner);
      account.isSigner = false;
      await expectFail(
        provider.sendAndConfirm(new Transaction().add(ix), [signer]),
        "AccountNotSigner",
        `missing ${missing === oldAdmin ? "current" : "incoming"} admin signature`
      );
    }
    await expectFail(
      transfer(attackerKp.publicKey).signers([attackerKp, newAdmin]).rpc(),
      "UnauthorizedAdmin",
      "wrong admin with both signatures"
    );
    assert.deepEqual(await registryAccount.fetch(registry), before);

    await transfer(oldAdmin.publicKey).signers([oldAdmin, newAdmin]).rpc();
    assert.deepEqual(await registryAccount.fetch(registry), { ...before, admin: newAdmin.publicKey });
    assert.deepEqual(await registryAccount.fetch(registryPda), otherBefore);

    await expectFail(
      program.methods.setFrozen(true).accountsStrict({ admin: oldAdmin.publicKey, registry }).signers([oldAdmin]).rpc(),
      "UnauthorizedAdmin",
      "previous admin after transfer"
    );
    await program.methods.setFrozen(true).accountsStrict({ admin: newAdmin.publicKey, registry }).signers([newAdmin]).rpc();
    assert.equal((await registryAccount.fetch(registry)).frozen, true);
  });

  await test("no external key can create an asset into the collection", async () => {
    const umiAttacker = createUmi(connection.rpcEndpoint, { commitment: "confirmed" }).use(keypairIdentity(fromWeb3JsKeypair(attackerKp)));
    await expectFail(
      createV2(umiAttacker, { asset: generateSigner(umiAttacker), collection: { publicKey: umiPk(collectionPk.toBase58()) } as any, name: "forged", uri: URI }).sendAndConfirm(umiAttacker),
      "0x1a",
      "forged membership"
    );
  });

  await test("phase price: price minus the rule deposit to the creator, 5% of price to the platform, a changed price is refused", async () => {
    const PRICE = 50_000_000;
    const setPrice = (price: number) => program.methods.updatePhase(0, phaseCfg({ price })).accountsStrict(editAcc(adminKp.publicKey)).rpc(CONF);
    await setPrice(PRICE);

    await expectFail(sendItem({ index: 5, asset: PublicKey.default }, Keypair.generate()), "PriceChanged", "reserved at the old price");
    await expectFail(sendItem({ index: 5, asset: PublicKey.default, expectedPrice: PRICE, treasury: attackerKp.publicKey }, Keypair.generate()), "WrongTreasury", "treasury swap");
    await expectFail(sendItem({ index: 5, asset: PublicKey.default, expectedPrice: PRICE, platformTreasury: attackerKp.publicKey }, Keypair.generate()), "WrongPlatformTreasury", "platform treasury swap");

    const before = { treasury: await lamports(treasuryPk), platform: await lamports(PLATFORM_TREASURY), minter: await lamports(minterKp.publicKey) };
    await sendItem({ index: 5, asset: PublicKey.default, expectedPrice: PRICE }, Keypair.generate());
    const after = { treasury: await lamports(treasuryPk), platform: await lamports(PLATFORM_TREASURY), minter: await lamports(minterKp.publicKey) };
    const fee = (PRICE * PLATFORM_FEE_BPS) / 10_000;
    assert.equal(after.treasury - before.treasury, PRICE - DEPOSIT_CAP, "creator gets price minus the deposit");
    assert.equal(after.platform - before.platform, fee, "platform gets bps of the full price");
    assert.ok(before.minter - after.minter >= PRICE - DEPOSIT_CAP + fee, "minter paid both");

    // below the cap the whole price is the deposit: nothing is due at mint
    await setPrice(5_000_000);
    const b1 = await lamports(treasuryPk);
    await sendItem({ index: 3, asset: PublicKey.default, expectedPrice: 5_000_000 }, Keypair.generate());
    assert.equal(await lamports(treasuryPk), b1, "price under the cap was fully pre-paid");

    await expectFail(sendItem({ index: 6, asset: PublicKey.default, expectedPrice: 5_000_000, noSolPayees: true }, Keypair.generate()), "TreasuryAccountsMissing", "paid SOL mint without the payees");
    await setPrice(0);
    const b2 = await lamports(treasuryPk);
    await sendItem({ index: 6, asset: PublicKey.default, noSolPayees: true }, Keypair.generate());
    assert.equal(await lamports(treasuryPk), b2, "a free mint moves nothing and needs no payee accounts");

    await program.methods.setTreasury(attackerKp.publicKey).accountsStrict({ admin: adminKp.publicKey, registry: registryPda }).rpc(CONF);
    assert.equal(((await (program.account as any).registry.fetch(registryPda)) as any).treasury.toBase58(), attackerKp.publicKey.toBase58());
    await program.methods.setTreasury(treasuryPk).accountsStrict({ admin: adminKp.publicKey, registry: registryPda }).rpc(CONF);
  });

  await test("name over 80 bytes and uri over 160 bytes rejected", async () => {
    await expectFail(sendItem({ index: 7, asset: PublicKey.default, name: "n".repeat(81) }, Keypair.generate()), "NameTooLong", "81-byte name");
    await expectFail(sendItem({ index: 7, asset: PublicKey.default, uri: "u".repeat(161) }, Keypair.generate()), "UriTooLong", "161-byte uri");
  });

  await test("worst-case register_item (80-byte name, 160-byte uri) fits a plain legacy transaction and lands", async () => {
    const { size } = await sendItem({ index: 7, asset: PublicKey.default, name: "n".repeat(80), uri: URI_MAX }, Keypair.generate());
    console.log(`   worst-case tx size ${size} bytes`);
    assert.ok(size <= 1232, `tx is ${size} bytes`);
  });

  await test("update_asset_uri: admin only, record-bound, changes uri and never the name", async () => {
    const NEW_URI = "https://gateway2.iqlabs.dev/nft/" + "M".repeat(88);
    const acc = (admin: PublicKey, asset: PublicKey, record: PublicKey) => ({
      admin,
      registry: registryPda,
      asset,
      inscriptionRecord: record,
      collection: collectionPk,
      collectionAuth: collectionAuthPda,
      mplCoreProgram: MPL_CORE,
      systemProgram: SystemProgram.programId,
    });
    await expectFail(
      program.methods.updateAssetUri(NEW_URI).accountsStrict(acc(attackerKp.publicKey, asset1.publicKey, inscriptionPda(sigOf(1)))).signers([attackerKp]).rpc(),
      "UnauthorizedAdmin",
      "attacker update_asset_uri"
    );
    // item 2's record with item 1's asset must be rejected
    await expectFail(
      program.methods.updateAssetUri(NEW_URI).accountsStrict(acc(adminKp.publicKey, asset1.publicKey, inscriptionPda(sigOf(2)))).rpc(),
      "WrongAsset",
      "mismatched record and asset"
    );
    await program.methods.updateAssetUri(NEW_URI).accountsStrict(acc(adminKp.publicKey, asset1.publicKey, inscriptionPda(sigOf(1)))).rpc(CONF);
    assert.equal(await waitAssetUri(asset1.publicKey, NEW_URI), NEW_URI);
    const asset = await fetchAssetV1(umi, umiPk(asset1.publicKey.toBase58()));
    assert.equal(asset.name, "Item #1", "name must never change");
    assert.equal(((asset as any).attributes?.attributeList ?? []).length, 4, "attributes untouched");
  });

  const collectionAcc = (admin: PublicKey) => ({
    admin,
    registry: registryPda,
    collection: collectionPk,
    collectionAuth: collectionAuthPda,
    mplCoreProgram: MPL_CORE,
    systemProgram: SystemProgram.programId,
  });

  await test("update_collection_uri: admin only, uri changes", async () => {
    const NEW_URI = "https://gateway2.iqlabs.dev/nft/" + "C".repeat(88);
    await expectFail(program.methods.updateCollectionUri(NEW_URI).accountsStrict(collectionAcc(attackerKp.publicKey)).signers([attackerKp]).rpc(), "UnauthorizedAdmin", "attacker update_collection_uri");
    await program.methods.updateCollectionUri(NEW_URI).accountsStrict(collectionAcc(adminKp.publicKey)).rpc(CONF);
    let colUri = "";
    for (let i = 0; i < 12 && colUri !== NEW_URI; i++) {
      colUri = (await fetchCollectionV1(umi, umiPk(collectionPk.toBase58()))).uri;
      if (colUri !== NEW_URI) await new Promise((r) => setTimeout(r, 400));
    }
    assert.equal(colUri, NEW_URI);
  });

  await test("set_royalties: admin only, rewrites the Royalties plugin through the PDA", async () => {
    const creators = [{ address: ownerKp.publicKey, percentage: 100 }];
    await expectFail(program.methods.setRoyalties(750, creators).accountsStrict(collectionAcc(attackerKp.publicKey)).signers([attackerKp]).rpc(), "UnauthorizedAdmin", "attacker set_royalties");
    await program.methods.setRoyalties(750, creators).accountsStrict(collectionAcc(adminKp.publicKey)).rpc(CONF);
    let bps = 0;
    for (let i = 0; i < 12 && bps !== 750; i++) {
      bps = (await fetchCollection(umi, umiPk(collectionPk.toBase58()))).royalties?.basisPoints ?? 0;
      if (bps !== 750) await new Promise((r) => setTimeout(r, 400));
    }
    assert.equal(bps, 750);
    const col = await fetchCollection(umi, umiPk(collectionPk.toBase58()));
    assert.equal(col.royalties?.creators[0].address.toString(), ownerKp.publicKey.toBase58());
  });

  // -- phases and gates --
  const addPhase = async (o: Parameters<typeof phaseCfg>[0], registry = registryPda): Promise<number> => {
    await program.methods.addPhase(phaseCfg(o)).accountsStrict(editAcc(adminKp.publicKey, registry)).rpc(CONF);
    const ph: any = await (program.account as any).phases.fetch(phasesOf(registry));
    return ph.phases[ph.phases.length - 1].id;
  };
  const other = Keypair.generate().publicKey;
  let next = 9; // next free item index
  let sigSeed = 2000;
  const mint = (phaseId: number, o: Partial<ItemOpts> = {}) => {
    const index = o.index ?? next;
    return sendItem({ index, asset: PublicKey.default, inscriptionSig: sigOf(sigSeed++), phaseId, ...o }, Keypair.generate());
  };

  await test("merkle phase: bad proof and missing pass refused, listed wallet mints up to its limit, a pass is bound to its wallet", async () => {
    const tree = merkle([ownerKp.publicKey, other, attackerKp.publicKey]);
    const id = await addPhase({ perWallet: 1, gate: { merkle: { root: tree.root, listSig: sigOf(77) } } });
    assert.equal(id, 1);
    const pass = passOf(registryPda, id, ownerKp.publicKey);
    await expectFail(mint(id), "PassMissing", "gated mint with no pass");
    const outsider = Keypair.generate().publicKey;
    await expectFail(claimPass(id, outsider, tree.proof(0)), "NotOnList", "wallet not on the list");
    await expectFail(claimPass(id, ownerKp.publicKey, tree.proof(1)), "NotOnList", "someone else's proof");
    await claimPass(id, ownerKp.publicKey, tree.proof(0));
    await expectFail(claimPass(id, ownerKp.publicKey, tree.proof(0)), "already in use", "claim twice");
    await expectFail(mint(id, { owner: other, pass }), "ConstraintSeeds", "pass of another wallet");
    await mint(id, { pass });
    next++;
    assert.equal(((await (program.account as any).pass.fetch(pass)) as any).mints, 1);
    await expectFail(mint(id, { pass }), "WalletLimitReached", "second mint over per_wallet 1");
    const ph: any = await (program.account as any).phases.fetch(phasesOf(registryPda));
    assert.equal(ph.phases.find((p: any) => p.id === id).minted, 1);

    // The list cannot be swapped under the passes already claimed; the rest can change.
    const sameGate = { merkle: { root: tree.root, listSig: sigOf(77) } };
    await expectFail(
      program.methods.updatePhase(id, phaseCfg({ perWallet: 1, gate: { merkle: { root: merkle([other]).root, listSig: sigOf(77) } } })).accountsStrict(editAcc(adminKp.publicKey)).rpc(),
      "GateImmutable",
      "new root on an existing phase"
    );
    await expectFail(program.methods.updatePhase(id, phaseCfg({ perWallet: 1 })).accountsStrict(editAcc(adminKp.publicKey)).rpc(), "GateImmutable", "merkle to open");
    await program.methods.updatePhase(id, phaseCfg({ perWallet: 2, gate: sameGate })).accountsStrict(editAcc(adminKp.publicKey)).rpc(CONF);
    await mint(id, { pass });
    next++;
  });

  await test("open phase with a per-wallet limit counts through a pass claimed with no proof", async () => {
    const id = await addPhase({ perWallet: 2 });
    const pass = passOf(registryPda, id, ownerKp.publicKey);
    await expectFail(mint(id), "PassMissing", "limited phase with no pass");
    await claimPass(id, ownerKp.publicKey);
    await mint(id, { pass });
    next++;
    await mint(id, { pass });
    next++;
    await expectFail(mint(id, { pass }), "WalletLimitReached", "third mint over per_wallet 2");
  });

  await test("phase window and phase supply are enforced", async () => {
    const now = Math.floor(Date.now() / 1000);
    const future = await addPhase({ startAt: now + 3600 });
    await expectFail(mint(future), "PhaseNotActive", "before start");
    await program.methods.updatePhase(future, phaseCfg({ endAt: now - 3600 })).accountsStrict(editAcc(adminKp.publicKey)).rpc(CONF);
    await expectFail(mint(future), "PhaseNotActive", "after end");
    await program.methods.updatePhase(future, phaseCfg({ maxMints: 1 })).accountsStrict(editAcc(adminKp.publicKey)).rpc(CONF);
    await mint(future);
    next++;
    await expectFail(mint(future), "PhaseSoldOut", "over max_mints 1");
    await expectFail(mint(99), "UnknownPhase", "no such phase");
    await program.methods.removePhase(future).accountsStrict(editAcc(adminKp.publicKey)).rpc(CONF);
    await expectFail(mint(future), "UnknownPhase", "removed phase");
  });

  await test("token gate: checked at every mint against what the wallet holds now", async () => {
    const gateMint = await createMint(connection, minterKp, minterKp.publicKey, null, 6, undefined, CONF);
    const ata = await getOrCreateAssociatedTokenAccount(connection, minterKp, gateMint, ownerKp.publicKey, false, "confirmed", CONF);
    const otherAta = await getOrCreateAssociatedTokenAccount(connection, minterKp, gateMint, other, false, "confirmed", CONF);
    await mintTo(connection, minterKp, gateMint, ata.address, minterKp, 999, [], CONF);
    await mintTo(connection, minterKp, gateMint, otherAta.address, minterKp, 5000, [], CONF);
    await expectFail(
      program.methods.addPhase(phaseCfg({ gate: { token: { mint: gateMint, minAmount: new BN(0) } } })).accountsStrict(editAcc(adminKp.publicKey)).rpc(),
      "BadGate",
      "token gate with min 0"
    );
    const id = await addPhase({ gate: { token: { mint: gateMint, minAmount: new BN(1000) } } });
    await expectFail(claimPass(id, ownerKp.publicKey), "PassNotNeeded", "a token gate with no wallet limit has no pass");
    await expectFail(mint(id), "GateAccountsMissing", "no token account");
    await expectFail(mint(id, { holderToken: ata.address }), "GateNotMet", "999 of 1000");
    await expectFail(mint(id, { holderToken: otherAta.address }), "GateNotMet", "a whale's account, not this wallet's");
    await mintTo(connection, minterKp, gateMint, ata.address, minterKp, 1, [], CONF);
    await mint(id, { holderToken: ata.address });
    next++;
    // the wallet lets go of the tokens: the next mint is refused
    await burn(connection, minterKp, ata.address, gateMint, ownerKp, 1, [], CONF);
    await expectFail(mint(id, { holderToken: ata.address }), "GateNotMet", "sold after the first mint");
  });

  await test("nft gate (Core): checked at every mint, an asset that moved away stops counting", async () => {
    const gateCol = generateSigner(umi);
    await createCollectionV2(umi, { collection: gateCol, name: "Gate", uri: URI }).sendAndConfirm(umi);
    const strayCol = generateSigner(umi);
    await createCollectionV2(umi, { collection: strayCol, name: "Stray", uri: URI }).sendAndConfirm(umi);
    const mk = async (collection: typeof gateCol, owner: PublicKey) => {
      const a = generateSigner(umi);
      await createV2(umi, { asset: a, collection: collection.publicKey, owner: umiPk(owner.toBase58()), name: "g", uri: URI }).sendAndConfirm(umi);
      return a.publicKey;
    };
    const mine = await mk(gateCol, ownerKp.publicKey);
    const theirs = toWeb3JsPublicKey(await mk(gateCol, other));
    const stray = toWeb3JsPublicKey(await mk(strayCol, ownerKp.publicKey));
    const minePk = toWeb3JsPublicKey(mine);
    const gatePk = toWeb3JsPublicKey(gateCol.publicKey);
    const id = await addPhase({ perWallet: 5, gate: { nft: { collection: gatePk } } });
    const pass = passOf(registryPda, id, ownerKp.publicKey);
    await claimPass(id, ownerKp.publicKey); // counter only: holding is not checked here
    await expectFail(mint(id, { pass }), "GateAccountsMissing", "no nft account");
    await expectFail(mint(id, { pass, holderNft: theirs }), "GateNotMet", "an asset someone else owns");
    await expectFail(mint(id, { pass, holderNft: stray }), "GateNotMet", "an asset of another collection");
    // a collection account is not an asset, even though its bytes parse as one
    await expectFail(mint(id, { pass, holderNft: gatePk }), "GateNotMet", "the gate collection itself");
    await mint(id, { pass, holderNft: minePk });
    next++;
    // the wallet sends the asset away: its pass is still there, the gate is not met
    const umiOwner = createUmi(connection.rpcEndpoint, { commitment: "confirmed" }).use(keypairIdentity(fromWeb3JsKeypair(ownerKp)));
    const air = await connection.requestAirdrop(ownerKp.publicKey, 1_000_000_000);
    await connection.confirmTransaction(air, "confirmed");
    await transferV1(umiOwner, { asset: mine, collection: gateCol.publicKey, newOwner: umiPk(other.toBase58()) }).sendAndConfirm(umiOwner);
    await expectFail(mint(id, { pass, holderNft: minePk }), "GateNotMet", "asset transferred after the first mint");
  });

  await test("worst-case register_item with a pass and both holder accounts fits a v0 transaction through the lookup table", async () => {
    const id = await addPhase({ perWallet: 5 });
    await claimPass(id, ownerKp.publicKey);
    const pass = passOf(registryPda, id, ownerKp.publicKey);
    const slot = await connection.getSlot("finalized");
    const [createIx, table] = AddressLookupTableProgram.createLookupTable({ authority: adminKp.publicKey, payer: adminKp.publicKey, recentSlot: slot });
    const extendIx = AddressLookupTableProgram.extendLookupTable({
      lookupTable: table, authority: adminKp.publicKey, payer: adminKp.publicKey,
      addresses: [PROGRAM_ID, MPL_CORE, SystemProgram.programId, PLATFORM_TREASURY],
    });
    await provider.sendAndConfirm(new Transaction().add(createIx, extendIx), [], CONF);
    await new Promise((r) => setTimeout(r, 1500)); // a table is usable one slot after it is extended
    const lut = (await connection.getAddressLookupTable(table, { commitment: "confirmed" })).value!;
    const assetKp = Keypair.generate();
    const build = async (extra: Partial<ItemOpts>) => {
      const ix = await registerItemIx({ index: next, asset: assetKp.publicKey, inscriptionSig: sigOf(sigSeed), phaseId: id, pass, name: "n".repeat(80), uri: URI_MAX, ...extra });
      const msg = new TransactionMessage({ payerKey: minterKp.publicKey, recentBlockhash: (await connection.getLatestBlockhash("confirmed")).blockhash, instructions: [ix] }).compileToV0Message([lut]);
      const tx = new VersionedTransaction(msg);
      tx.sign([minterKp, assetKp, registrarKp]);
      return tx;
    };
    // size only: two more accounts than any real SOL mint needs (a Token Metadata NFT gate)
    const widest = (await build({ holderNft: Keypair.generate().publicKey, holderToken: Keypair.generate().publicKey })).serialize().length;
    console.log(`   worst-case v0 tx with pass + 2 holder accounts ${widest} bytes`);
    assert.ok(widest <= 1232, `tx is ${widest} bytes`);
    // and the same shape without the holder accounts really lands as v0
    const tx = await build({});
    const sig = await connection.sendRawTransaction(tx.serialize());
    await connection.confirmTransaction(sig, "confirmed");
    sigSeed++;
    next++;
  });

  await test("phase list: at most 8, never empty", async () => {
    const pk = await newCollection("Phase limits", false);
    const reg = registryOf(pk);
    await initIx({ collection: pk, maxSupply: 3, price: 123 }).rpc();
    await initPhases(reg);
    const ph: any = await (program.account as any).phases.fetch(phasesOf(reg));
    assert.equal(ph.phases[0].config.price.toNumber(), 123, "first phase takes the registry price");
    await expectFail(program.methods.removePhase(0).accountsStrict(editAcc(adminKp.publicKey, reg)).rpc(), "LastPhase", "remove the only phase");
    for (let i = 0; i < 7; i++) await addPhase({}, reg);
    await expectFail(program.methods.addPhase(phaseCfg({})).accountsStrict(editAcc(adminKp.publicKey, reg)).rpc(), "TooManyPhases", "ninth phase");
    await program.methods.removePhase(0).accountsStrict(editAcc(adminKp.publicKey, reg)).rpc(CONF);
    assert.equal(await addPhase({}, reg), 8, "ids are never reused");
  });

  // -- single NFTs: a registry with max_supply 0 --
  const singlePk = await newCollection("IQ6900 Inscriptions", false);
  const singleRegistry = registryOf(singlePk);
  await test("register_single: record only, 3 attributes, owner is the wallet; wrong registry kinds rejected", async () => {
    await initIx({ collection: singlePk, maxSupply: 0 }).rpc();
    await expectFail(initPhases(singleRegistry), "NoPhasesOnSingle", "phases on a single registry");
    const assetKp = Keypair.generate();
    const sig = sigOf(700);
    const ix = await program.methods
      .registerSingle(sig, sigOf(1700), "My inscription", URI)
      .accountsStrict({
        minter: minterKp.publicKey,
        owner: ownerKp.publicKey,
        registrar: registrarKp.publicKey,
        registry: singleRegistry,
        inscriptionRecord: inscriptionPda(sig),
        collection: singlePk,
        collectionAuth: authOf(singleRegistry),
        treasury: treasuryPk,
        platformTreasury: PLATFORM_TREASURY,
        asset: assetKp.publicKey,
        mplCoreProgram: MPL_CORE,
        ...NO_CURRENCY,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    await send(ix, {}, assetKp);
    const asset = await fetchAssetV1(umi, umiPk(assetKp.publicKey.toBase58()));
    assert.equal(asset.owner.toString(), ownerKp.publicKey.toBase58());
    assert.deepEqual(
      ((asset as any).attributes?.attributeList ?? []).map((a: any) => [a.key, a.value]),
      [
        ["inscription", hex(sig)],
        ["metadata", hex(sigOf(1700))],
        ["std", "iqnft-0.1"],
      ]
    );
    const rec: any = await (program.account as any).inscriptionRecord.fetch(inscriptionPda(sig));
    assert.equal(rec.collection.toBase58(), singlePk.toBase58());
    assert.equal(rec.index, 0, "single NFTs carry index 0");

    // the same inscription again, anywhere, is refused
    await expectFail(sendItem({ index: 8, asset: PublicKey.default, inscriptionSig: sig }, Keypair.generate()), "already in use", "single's sig as an item");

    // register_single on an item registry, register_item on a single registry
    const wrongAsset = Keypair.generate();
    const wrongKind = await program.methods
      .registerSingle(sigOf(701), sigOf(1701), "x", URI)
      .accountsStrict({
        minter: minterKp.publicKey,
        owner: ownerKp.publicKey,
        registrar: registrarKp.publicKey,
        registry: registryPda,
        inscriptionRecord: inscriptionPda(sigOf(701)),
        collection: collectionPk,
        collectionAuth: collectionAuthPda,
        treasury: treasuryPk,
        platformTreasury: PLATFORM_TREASURY,
        asset: wrongAsset.publicKey,
        mplCoreProgram: MPL_CORE,
        ...NO_CURRENCY,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    await expectFail(send(wrongKind, {}, wrongAsset), "NotASingleRegistry", "single into item registry");
    await expectFail(
      sendItem({ index: 1, asset: PublicKey.default, registry: singleRegistry, collection: singlePk, inscriptionSig: sigOf(702) }, Keypair.generate()),
      "AccountNotInitialized",
      "item into single registry"
    );
  });

  console.log(`\n${passed} tests passed`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
