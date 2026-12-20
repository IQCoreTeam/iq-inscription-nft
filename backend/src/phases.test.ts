import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Test env must be set before importing modules that initialize config/db.
const tmp = mkdtempSync(join(tmpdir(), "iq-nft-phases-test-"));
const regPath = join(tmp, "reg.json");
writeFileSync(regPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
process.env.DB_PATH = join(tmp, "test.sqlite");
process.env.REGISTRAR_KEYPAIR = regPath;
process.env.CLUSTER = "devnet";

const {
  parseWalletList,
  buildMerkleTree,
  verifyMerkleProof,
  fetchVerifiedMerkleTree,
  metadataVerifiedCollection,
  coreAssetMatchesCollection,
  evaluatePhase,
  pickActivePhase,
} = await import("./phases.ts");

const {
  buildAddPhaseIx,
  buildClaimPassIx,
  buildRegisterItemIx,
  buildRemovePhaseIx,
  buildUpdatePhaseIx,
  passOf,
  registryOf,
} = await import("./program.ts");
const { db, nowSec } = await import("./db.ts");

function buildTokenMetadataBytes(opts: {
  key?: number;
  mint: PublicKey;
  collection?: PublicKey;
  verified?: boolean;
  withCreators?: boolean;
}): Uint8Array {
  const parts: Buffer[] = [];
  const pushStr = (s: string) => {
    const b = Buffer.from(s, "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32LE(b.length, 0);
    parts.push(len, b);
  };
  parts.push(Buffer.from([opts.key ?? 4])); // MetadataV1
  parts.push(Keypair.generate().publicKey.toBuffer()); // update_authority
  parts.push(opts.mint.toBuffer()); // mint
  pushStr("Test NFT");
  pushStr("TNFT");
  pushStr("https://gateway.iqlabs.dev/nft/abc");
  parts.push(Buffer.from([0xf4, 0x01])); // seller_fee_basis_points = 500
  if (opts.withCreators) {
    parts.push(Buffer.from([1])); // Some(creators)
    const count = Buffer.alloc(4);
    count.writeUInt32LE(1, 0);
    parts.push(count, Keypair.generate().publicKey.toBuffer(), Buffer.from([1, 100]));
  } else {
    parts.push(Buffer.from([0])); // None
  }
  parts.push(Buffer.from([1, 1])); // primary_sale_happened, is_mutable
  parts.push(Buffer.from([1, 255])); // Some(edition_nonce)
  parts.push(Buffer.from([1, 0])); // Some(token_standard = NonFungible)
  if (opts.collection) {
    parts.push(Buffer.from([1, opts.verified ? 1 : 0]), opts.collection.toBuffer());
  } else {
    parts.push(Buffer.from([0]));
  }
  return Buffer.concat(parts);
}

describe("whitelist phases: Merkle tree & wallet parser", () => {
  test("parseWalletList parses text, commas, comments, JSON array, JSON object and reports invalids", () => {
    const a = Keypair.generate().publicKey.toBase58();
    const b = Keypair.generate().publicKey.toBase58();
    const text = `# comment\n${a}, ${b}\n${a}\nnot-a-pubkey`;
    const r1 = parseWalletList(text);
    expect(r1.wallets).toEqual([a, b]);
    expect(r1.invalid).toEqual(["not-a-pubkey"]);

    const r2 = parseWalletList(JSON.stringify({ wallets: [b, a, b] }));
    expect(r2.wallets).toEqual([b, a]);
    expect(r2.invalid).toEqual([]);
  });

  test("buildMerkleTree matches lib.rs sorted-pair sha256 for 1, 2, 3, 5, and 37 wallets", () => {
    for (const count of [1, 2, 3, 5, 37]) {
      const wallets = Array.from({ length: count }, () => Keypair.generate().publicKey.toBase58());
      const tree = buildMerkleTree(wallets);
      expect(tree.root.length).toBe(32);
      for (const w of wallets) {
        const proof = tree.proof(w);
        expect(proof).not.toBeNull();
        expect(verifyMerkleProof(w, proof!, tree.rootHex)).toBe(true);
      }
      const outsider = Keypair.generate().publicKey.toBase58();
      expect(tree.proof(outsider)).toBeNull();
      expect(verifyMerkleProof(outsider, tree.proof(wallets[0])!, tree.rootHex)).toBe(false);
    }
  });

  test("fetchVerifiedMerkleTree caches matching lists and rejects root mismatch", async () => {
    const wallets = Array.from({ length: 4 }, () => Keypair.generate().publicKey.toBase58());
    const tree = buildMerkleTree(wallets);
    let calls = 0;
    const loader = async () => {
      calls++;
      return wallets.join("\n");
    };
    const t1 = await fetchVerifiedMerkleTree("sigA".padEnd(88, "1"), tree.rootHex, loader);
    const t2 = await fetchVerifiedMerkleTree("sigA".padEnd(88, "1"), tree.rootHex, loader);
    expect(t1.rootHex).toBe(tree.rootHex);
    expect(t2).toBe(t1);
    expect(calls).toBe(1);

    const wrongRoot = "00".repeat(32);
    await expect(
      fetchVerifiedMerkleTree("sigB".padEnd(88, "1"), wrongRoot, async () => wallets.join("\n"))
    ).rejects.toThrow("does not match the on-chain Merkle root");
  });
});

describe("whitelist phases: NFT gate binary decoders", () => {
  test("metadataVerifiedCollection matches lib.rs for verified, unverified, wrong mint, and bad key", () => {
    const mint = Keypair.generate().publicKey;
    const col = Keypair.generate().publicKey;

    const valid = buildTokenMetadataBytes({ mint, collection: col, verified: true, withCreators: true });
    expect(metadataVerifiedCollection(valid, mint)?.toBase58()).toBe(col.toBase58());

    const unverified = buildTokenMetadataBytes({ mint, collection: col, verified: false });
    expect(metadataVerifiedCollection(unverified, mint)).toBeNull();

    const wrongMint = Keypair.generate().publicKey;
    expect(metadataVerifiedCollection(valid, wrongMint)).toBeNull();

    const badKey = buildTokenMetadataBytes({ key: 9, mint, collection: col, verified: true });
    expect(metadataVerifiedCollection(badKey, mint)).toBeNull();
  });

  test("coreAssetMatchesCollection validates AssetV1 key, owner, and Collection authority", () => {
    const owner = Keypair.generate().publicKey;
    const col = Keypair.generate().publicKey;
    const good = Buffer.concat([Buffer.from([1]), owner.toBuffer(), Buffer.from([2]), col.toBuffer()]);
    expect(coreAssetMatchesCollection(good, owner, col)).toBe(true);

    // CollectionV1 account (key=5) must not pass as an AssetV1
    const fakeCol = Buffer.from(good);
    fakeCol[0] = 5;
    expect(coreAssetMatchesCollection(fakeCol, owner, col)).toBe(false);

    // Different owner or authority fails
    expect(coreAssetMatchesCollection(good, Keypair.generate().publicKey, col)).toBe(false);
    expect(coreAssetMatchesCollection(good, owner, Keypair.generate().publicKey)).toBe(false);
  });
});

describe("whitelist phases: eligibility, selection, and Anchor ix builders", () => {
  const collectionPk = Keypair.generate().publicKey;
  const registryPk = registryOf(collectionPk);
  const creatorPk = Keypair.generate().publicKey;
  const colRow: any = {
    slug: "phase-test-col",
    core_collection: collectionPk.toBase58(),
    registry: registryPk.toBase58(),
    treasury: creatorPk.toBase58(),
    currency_mint: null,
  };

  test("evaluatePhase handles Merkle, Token, NFT, per-wallet pass caps, and pickActivePhase priority", async () => {
    const alice = Keypair.generate().publicKey;
    const bob = Keypair.generate().publicKey;
    const tokenMint = Keypair.generate().publicKey;
    const tokenAcc = Keypair.generate().publicKey;
    const gateCol = Keypair.generate().publicKey;
    const gateAsset = Keypair.generate().publicKey;
    const tree = buildMerkleTree([alice.toBase58()]);
    const now = nowSec();

    const phases: any[] = [
      { id: 0, minted: 0, price: 200_000_000, startAt: 0, endAt: 0, maxMints: 0, perWallet: 0, gate: "open", needsPass: false },
      {
        id: 1, minted: 0, price: 50_000_000, startAt: now - 60, endAt: now + 3600, maxMints: 100, perWallet: 2,
        gate: "merkle", needsPass: true, merkle: { root: tree.rootHex, listSig: "a".repeat(88) },
      },
      {
        id: 2, minted: 0, price: 100_000_000, startAt: 0, endAt: 0, maxMints: 50, perWallet: 1,
        gate: "token", needsPass: true, token: { mint: tokenMint.toBase58(), minAmount: "1000" },
      },
      {
        id: 3, minted: 0, price: 0, startAt: now + 3600, endAt: 0, maxMints: 20, perWallet: 1,
        gate: "nft", needsPass: true, nft: { collection: gateCol.toBase58() },
      },
    ];

    const deps = {
      now,
      loadMerkle: async () => tree,
      loadPass: async (_reg: PublicKey, pid: number, w: PublicKey) => ({ exists: pid === 1 && w.equals(alice), mints: 0 }),
      findToken: async (w: PublicKey) => (w.equals(bob) ? { account: tokenAcc, amount: 5000n } : null),
      findNft: async (w: PublicKey) => (w.equals(alice) ? { holderNft: gateAsset, holderToken: null } : null),
    };

    const aliceEvals = await Promise.all(phases.map((p) => evaluatePhase(colRow, p, alice.toBase58(), deps)));
    expect(aliceEvals[1].eligible).toBe(true);
    expect(aliceEvals[1].hasPass).toBe(true);
    expect(aliceEvals[2].eligible).toBe(false);
    expect(aliceEvals[3].status).toBe("upcoming");
    // Alice qualifies for Phase 1 (0.05 SOL WL) and Phase 0 (0.20 SOL public) -> picks cheapest eligible (Phase 1)
    expect(pickActivePhase(aliceEvals)?.id).toBe(1);

    const bobEvals = await Promise.all(phases.map((p) => evaluatePhase(colRow, p, bob.toBase58(), deps)));
    expect(bobEvals[1].eligible).toBe(false);
    expect(bobEvals[2].eligible).toBe(true);
    expect(bobEvals[2].holderToken).toBe(tokenAcc.toBase58());
    // Bob is not on WL (Phase 1), qualifies for Token gate (0.10 SOL) and Open (0.20 SOL) -> picks Phase 2
    expect(pickActivePhase(bobEvals)?.id).toBe(2);
  });

  test("Anchor instruction builders encode claim_pass, add_phase, update_phase, remove_phase, and gated register_item", async () => {
    const admin = Keypair.generate().publicKey;
    const payer = Keypair.generate().publicKey;
    const wallet = Keypair.generate().publicKey;
    const mint = Keypair.generate().publicKey;
    const gateCol = Keypair.generate().publicKey;
    const holderNft = Keypair.generate().publicKey;
    const holderToken = Keypair.generate().publicKey;
    const tree = buildMerkleTree([wallet.toBase58(), admin.toBase58()]);
    const sig = Buffer.alloc(64, 7);
    const sigB58 = (await import("@coral-xyz/anchor")).utils.bytes.bs58.encode(sig);

    const addMerkle = await buildAddPhaseIx(registryPk, admin, {
      price: 50_000_000, maxMints: 100, perWallet: 2, gate: "merkle", root: tree.rootHex, listSig: sigB58,
    });
    expect(addMerkle.data.subarray(0, 8).equals(createHash("sha256").update("global:add_phase").digest().subarray(0, 8))).toBe(true);

    const addToken = await buildAddPhaseIx(registryPk, admin, {
      price: 0, perWallet: 1, gate: "token", mint: mint.toBase58(), minAmount: "1000000",
    });
    expect(addToken.keys.length).toBe(3);

    const addNft = await buildAddPhaseIx(registryPk, admin, {
      price: 0, gate: "nft", collection: gateCol.toBase58(),
    });
    expect(addNft.keys.length).toBe(3);

    const upd = await buildUpdatePhaseIx(registryPk, admin, 0, { price: 100_000_000, gate: "open" });
    expect(upd.data.subarray(0, 8).equals(createHash("sha256").update("global:update_phase").digest().subarray(0, 8))).toBe(true);

    const rem = await buildRemovePhaseIx(registryPk, admin, 1);
    expect(rem.data.subarray(0, 8).equals(createHash("sha256").update("global:remove_phase").digest().subarray(0, 8))).toBe(true);

    const claim = await buildClaimPassIx({
      payer, wallet, registry: registryPk, phaseId: 1, proof: tree.proof(wallet.toBase58())!,
    });
    expect(claim.data.subarray(0, 8).equals(createHash("sha256").update("global:claim_pass").digest().subarray(0, 8))).toBe(true);
    expect(claim.keys.some((k) => k.pubkey.equals(passOf(registryPk, 1, wallet)))).toBe(true);

    const reg = await buildRegisterItemIx(
      { collection: collectionPk, treasury: creatorPk, currencyMint: null },
      {
        phaseId: 1,
        price: 50_000_000,
        index: 1,
        contentHash: new Uint8Array(32).fill(1),
        inscriptionSig: new Uint8Array(64).fill(2),
        metaSig: new Uint8Array(64).fill(3),
        name: "Test #1",
        uri: "https://gateway.iqlabs.dev/nft/x",
        minter: payer,
        owner: wallet,
        asset: Keypair.generate().publicKey,
        pass: passOf(registryPk, 1, wallet),
        holderNft,
        holderToken,
      }
    );
    expect(reg.keys.some((k) => k.pubkey.equals(passOf(registryPk, 1, wallet)))).toBe(true);
    expect(reg.keys.some((k) => k.pubkey.equals(holderNft))).toBe(true);
    expect(reg.keys.some((k) => k.pubkey.equals(holderToken))).toBe(true);
  });
});
