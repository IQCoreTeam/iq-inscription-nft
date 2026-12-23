import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import nacl from "tweetnacl";
import { derivePermutation, shuffleMessage } from "./shuffle.ts";

const dir = mkdtempSync(join(tmpdir(), "shuffle-remaining-"));
process.env.DB_PATH = join(dir, "test.sqlite");
process.env.REGISTRAR_KEYPAIR = join(dir, "registrar.json");
writeFileSync(process.env.REGISTRAR_KEYPAIR, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
const { app } = await import("./server.ts");
const { db, nowSec } = await import("./db.ts");
const { config, idl } = await import("./config.ts");
const { phasesOf, program, registryOf } = await import("./program.ts");
const BN = (await import("bn.js")).default;
const { reserve } = await import("./allocator.ts");
const { recordCollection } = await import("./creator.ts");
const { getCollection, permutationOf } = await import("./collections.ts");
const { getReservation, markCancelled } = await import("./reservations.ts");

test("only the registry admin can shuffle; reservations straddling the switch keep every edition reachable", async () => {
  const slug = "switch-order-test", size = 6900, seed = Buffer.alloc(32, 7);
  const admin = Keypair.generate(), other = Keypair.generate(), collection = Keypair.generate().publicKey;
  const registry = registryOf(collection), commit = createHash("sha256").update(seed).digest("hex");
  const items = Array.from({ length: size }, (_, i) => ({ index: i + 1, name: "#" + (i + 1), mime: "image/webp", bytes: Buffer.alloc(0), template: {} }));
  recordCollection({
    spec: { slug, name: "Fixture", symbol: "T", description: "", price: 0, royaltyBps: 0, sequential: true, currency: "SOL" },
    items, collectionPubkey: collection, registry, creatorPubkey: other.publicKey,
    manifestSig: "manifest", metaSig: "meta",
    staged: { seed, shuffleCommit: commit, manifestHash: "hash", manifestJson: "", collectionJson: "", itemCount: size, uploadLamports: 0,
      manifestItems: items.map(i => ({ index: i.index, name: i.name, image_sha256: "image", image_mime: i.mime, meta_sha256: "meta", arweave_id: "ar" })) },
  });
  const data = Buffer.alloc(291 + 32 + 4 + Math.ceil(size / 8));
  Buffer.from(idl.accounts.find((a: { name: string }) => a.name === "Registry").discriminator).copy(data);
  collection.toBuffer().copy(data, 10);
  admin.publicKey.toBuffer().copy(data, 74);
  data.writeUInt32LE(size, 138);
  data.writeUInt32LE(2, 142);
  Buffer.from(commit, "hex").copy(data, 258);
  data.writeUInt32LE(Math.ceil(size / 8), 323);
  data[327] = 3; // #1 and #2 have minted on chain
  const account = { data, owner: config.programId, executable: false, lamports: 1, rentEpoch: 0 };
  const phasesData = await program.coder.accounts.encode("phases", {
    bump: 255, registry, nextId: 1,
    phases: [{ id: 0, minted: 0, config: { price: new BN(0), startAt: new BN(0), endAt: new BN(0), maxMints: 0, perWallet: 0, gate: { open: {} } } }],
  });
  const phasesAccount = { data: phasesData, owner: config.programId, executable: false, lamports: 1, rentEpoch: 0 };
  let hold: (() => Promise<void>) | undefined;
  const accounts = spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async (address, commitment) => {
    if (address.equals(phasesOf(registry))) return phasesAccount;
    if (commitment === "confirmed" && hold) await hold();
    return account;
  });
  const post = (key = admin, expires = nowSec() + 120, target = registry.toBase58(), claim = key.publicKey.toBase58()) => app.request("/c/" + slug + "/shuffle", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ admin: claim, expires,
      signature: Buffer.from(nacl.sign.detached(shuffleMessage(config.cluster, target, expires), key.secretKey)).toString("base64") }),
  });
  try {
    const stale = getCollection(slug)!;
    expect(permutationOf(stale)[0]).toBe(1); // prewarm sequential cache
    db.run("UPDATE collection SET cursor=5 WHERE slug=?", [slug]);
    for (const [n, state] of [[1, "confirmed"], [3, "awaiting_submit"], [4, "reserved"], [5, "cancelled"]] as const) {
      db.run("INSERT INTO reservation(id,slug,item_index,wallet,burner,state,created_at,expires_at) VALUES (?,?,?,?,?,?,1,2)", [slug + n, slug, n, "old", "old", state]);
    }
    db.run("INSERT INTO returned VALUES (?,?,1)", [slug, 5]);
    expect((await post(other)).status).toBe(403); // DB creator is not the current registry admin
    expect((await post(other, nowSec()+120, registry.toBase58(), admin.publicKey.toBase58())).status).toBe(403);
    expect((await post(admin, nowSec()-1)).status).toBe(400);
    expect((await post(admin, nowSec()+120, collection.toBase58())).status).toBe(403);
    data[258] ^= 1;
    expect((await post()).status).toBe(409);
    data[258] ^= 1;
    expect(getCollection(slug)!.cursor).toBe(5);
    let release!: () => void, entered!: () => void;
    const waiting = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    hold = () => { entered(); return gate; };
    const wallet = admin.publicKey.toBase58(), pending = reserve(stale, wallet, wallet, null);
    await waiting;
    expect((await post()).status).toBe(200);
    hold = undefined; release();
    const first = await pending;
    const order = derivePermutation(seed, size).filter(n => n > 4);
    expect(first.index).toBe(order[0]);
    const cursor = getCollection(slug)!.cursor;
    expect((await post()).status).toBe(200);
    expect(getCollection(slug)!.cursor).toBe(cursor);
    expect(getReservation(slug + 3)!.state).toBe("awaiting_submit");
    expect(getReservation(slug + 4)!.state).toBe("reserved");
    markCancelled(getReservation(slug + 4)!);
    const next = await reserve(stale, wallet, wallet, null);
    expect(next.index).toBe(4);
    const seen = [first.index];
    const confirm = db.query("UPDATE reservation SET state='confirmed' WHERE id=?");
    confirm.run(first.reservationId); confirm.run(next.reservationId);
    for (let i = 1; i < order.length; i++) {
      const r = await reserve(stale, wallet, wallet, null);
      seen.push(r.index); confirm.run(r.reservationId);
    }
    expect(seen).toEqual(order);
    await expect(reserve(stale, wallet, wallet, null)).rejects.toThrow("sold out");
    expect((await (await app.request("/c/" + slug)).json()).sequential).toBe(false);
  } finally {
    accounts.mockRestore();
    for (const t of ["reservation", "returned", "item", "collection"]) {
      db.run(`DELETE FROM ${t} WHERE slug = ?`, [slug]);
    }
  }
}, 60_000); // 6,900 reservations, each judged against the phase
