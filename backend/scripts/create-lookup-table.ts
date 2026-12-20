// Create the address lookup table the co-signed mint uses (LOOKUP_TABLE in the
// backend env), or add addresses to an existing one. It holds the accounts
// every mint repeats, so a v0 mint spends one byte on each instead of 32. Once
// per cluster; rerun with --table and --add when a new price currency is listed
// (its mint and the platform's token account for it).
//
//   bun backend/scripts/create-lookup-table.ts --rpc <url> --payer <keypair> [--add a,b]
//   bun backend/scripts/create-lookup-table.ts --rpc <url> --payer <keypair> --table <address> --add a,b

import { AddressLookupTableProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
  options: { rpc: { type: "string" }, payer: { type: "string" }, table: { type: "string" }, add: { type: "string" } },
});
if (!a.rpc || !a.payer) throw new Error("--rpc and --payer are required");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(a.payer.replace(/^~/, homedir()), "utf8"))));
const connection = new Connection(a.rpc, "confirmed");
const extra = (a.add ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((s) => new PublicKey(s));

const tx = new Transaction();
let table: PublicKey;
let addresses = extra;
if (a.table) {
  table = new PublicKey(a.table);
} else {
  const [createIx, created] = AddressLookupTableProgram.createLookupTable({
    authority: payer.publicKey, payer: payer.publicKey, recentSlot: await connection.getSlot("finalized"),
  });
  table = created;
  tx.add(createIx);
  addresses = [
    new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"), // Metaplex Core
    SystemProgram.programId,
    new PublicKey("EWNSTD8tikwqHMcRNuuNbZrnYJUiJdKq9UXLXSEU4wZ1"), // platform treasury
    new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), // SPL Token
    new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"), // Token-2022
    ...extra,
  ];
}
if (!addresses.length) throw new Error("nothing to add");
tx.add(AddressLookupTableProgram.extendLookupTable({ lookupTable: table, authority: payer.publicKey, payer: payer.publicKey, addresses }));
const sig = await sendAndConfirmTransaction(connection, tx, [payer]);
console.log(`lookup table ${table.toBase58()} (+${addresses.length} addresses) in ${sig}`);
console.log(`LOOKUP_TABLE=${table.toBase58()}`);
