import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair } from "@solana/web3.js";

// Real SQLite and allocator code, isolated from operator keys and databases.
const dir = mkdtempSync(join(tmpdir(), "nft-allocator-test-"));
process.env.DB_PATH = join(dir, "test.sqlite");
process.env.REGISTRAR_KEYPAIR = join(dir, "registrar.json");
writeFileSync(process.env.REGISTRAR_KEYPAIR, JSON.stringify(Array.from(Keypair.generate().secretKey)));
const { config, idl } = await import("./config.ts");
const { db, nowSec } = await import("./db.ts");
const { recordCollection } = await import("./creator.ts");
const { reserve } = await import("./allocator.ts");
const { program, phasesOf } = await import("./program.ts");
const BN = (await import("bn.js")).default;

// The Phases account of a collection with its one open phase at `price`.
async function openPhaseData(registry: Keypair["publicKey"], price: number): Promise<Buffer> {
  const config = { price: new BN(price), startAt: new BN(0), endAt: new BN(0), maxMints: 0, perWallet: 0, gate: { open: {} } };
  return program.coder.accounts.encode("phases", { bump: 255, registry, nextId: 1, phases: [{ id: 0, minted: 0, config }] });
}

function emptyRegistryData(maxSupply: number): Buffer {
  const bitmapLen = Math.ceil(maxSupply / 8);
  const buf = Buffer.alloc(291 + 4 + bitmapLen);
  Buffer.from(idl.accounts.find((a: { name: string }) => a.name === "Registry").discriminator).copy(buf);
  buf.writeUInt32LE(maxSupply, 138);
  buf.writeUInt32LE(bitmapLen, 291);
  return buf;
}

test("checkDeposit requests maxSupportedTransactionVersion 1 for v1 deposit transactions", async () => {
  const slug = "txv1-deposit-regression";
  const wallet = Keypair.generate().publicKey.toBase58();
  const burner = Keypair.generate().publicKey.toBase58();
  const treasury = Keypair.generate().publicKey;
  const registry = Keypair.generate().publicKey;
  const items = [{ index: 1, name: "Item 1", bytes: Buffer.alloc(0), mime: "image/png", template: {} }];
  recordCollection({
    spec: { slug, name: "TxV1", symbol: "TXV1", description: "", price: 100, royaltyBps: 0, sequential: true, currency: "SOL" },
    items,
    collectionPubkey: Keypair.generate().publicKey,
    registry,
    creatorPubkey: treasury,
    manifestSig: "manifest",
    metaSig: "metadata",
    staged: {
      seed: Buffer.alloc(32),
      shuffleCommit: "commit",
      manifestHash: "hash",
      manifestJson: "",
      collectionJson: "",
      itemCount: 1,
      manifestItems: [{ index: 1, name: "Item 1", image_sha256: "image", image_mime: "image/png", meta_sha256: "meta", arweave_id: "arweave" }],
    },
  });
  const row = db.query("SELECT * FROM collection WHERE slug = ?").get(slug) as any;

  const seenOpts: Array<{ maxSupportedTransactionVersion?: number; commitment?: string } | undefined> = [];
  const getParsedTxSpy = spyOn(Connection.prototype, "getParsedTransaction").mockImplementation(async (_sig, opts: any) => {
    seenOpts.push(opts);
    if ((opts?.maxSupportedTransactionVersion ?? 0) < 1) {
      throw new Error("Transaction version (1) is not supported by the requesting client");
    }
    return {
      version: 1,
      blockTime: nowSec(),
      meta: { err: null },
      transaction: {
        message: {
          instructions: [{
            program: "system",
            parsed: { type: "transfer", info: { source: burner, destination: row.treasury, lamports: 100 } },
          }],
        },
      },
    } as any;
  });
  const phasesData = await openPhaseData(registry, 100);
  const getAccountInfoSpy = spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async (address: any) => ({
    data: address.equals(phasesOf(registry)) ? phasesData : emptyRegistryData(1),
    owner: config.programId,
  }) as any);

  try {
    const held = await reserve(row, wallet, burner, "v1-deposit-sig");
    expect(held.index).toBe(1);
    expect(seenOpts).toEqual([{ maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
  } finally {
    getParsedTxSpy.mockRestore();
    getAccountInfoSpy.mockRestore();
    for (const t of ["reservation", "returned", "item", "collection"]) {
      db.run(`DELETE FROM ${t} WHERE slug = ?`, [slug]);
    }
  }
});
