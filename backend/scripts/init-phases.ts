// Create the Phases account for registries that predate phases: one open phase
// at the price the registry holds. The instruction is permissionless and only
// copies the registry, so any funded keypair can pay.
//
// Preferred on the backend host (reads SQLite directly, never geo-filtered):
//   bun backend/scripts/init-phases.ts --db backend/.data/nft.sqlite \
//     --rpc https://solana-rpc.publicnode.com --payer ~/Desktop/deploy/deploy.json [--dry]
//
// Or explicit registries, or API (refuses geo-filtered /c unless --allow-filtered):
//   bun backend/scripts/init-phases.ts --registry <pubkey1,pubkey2> --rpc ... --payer ...
//   bun backend/scripts/init-phases.ts --api https://nft.iqlabs.dev --rpc ... --payer ...

import * as anchor from "@coral-xyz/anchor";
import { Database } from "bun:sqlite";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

export type PhaseTarget = { slug: string; registry: string; maxSupply: number | null };

export function loadTargetsFromDb(dbPath: string): PhaseTarget[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .query<{ slug: string; registry: string; max_supply: number }, []>(
        "SELECT slug, registry, max_supply FROM collection ORDER BY created_at ASC"
      )
      .all()
      .map((r) => ({ slug: r.slug, registry: r.registry, maxSupply: r.max_supply }));
  } finally {
    db.close();
  }
}

export async function loadTargetsFromApi(api: string, allowFiltered: boolean, fetchFn: typeof fetch = fetch): Promise<PhaseTarget[]> {
  const base = api.replace(/\/$/, "");
  const healthRes = await fetchFn(`${base}/health`);
  if (healthRes.ok) {
    const health = (await healthRes.json()) as { stocks?: boolean; country?: string };
    if (health.stocks === false && !allowFiltered) {
      throw new Error(
        `${base}/c is geo-filtered for this caller (stocks=false, country=${health.country || "none"}) and would silently skip stock-priced collections; pass --db <sqlite-path>, --registry <pubkeys>, or --allow-filtered`
      );
    }
  }
  const res = await fetchFn(`${base}/c`);
  if (!res.ok) throw new Error(`GET ${base}/c failed (${res.status})`);
  const { collections } = (await res.json()) as { collections: Array<{ slug: string; registry: string; maxSupply: number }> };
  return collections.map((c) => ({ slug: c.slug, registry: c.registry, maxSupply: c.maxSupply }));
}

export function parseRegistryTargets(raw: string): PhaseTarget[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((registry) => ({ slug: registry.slice(0, 8), registry, maxSupply: null }));
}

async function main() {
  const { values: a } = parseArgs({
    options: {
      db: { type: "string" },
      api: { type: "string" },
      registry: { type: "string" },
      rpc: { type: "string" },
      payer: { type: "string" },
      dry: { type: "boolean", default: false },
      "allow-filtered": { type: "boolean", default: false },
    },
  });
  const sources = [a.db, a.api, a.registry].filter(Boolean).length;
  if (sources !== 1 || !a.rpc || !a.payer) {
    throw new Error("pass exactly one of --db, --api, or --registry, plus --rpc and --payer");
  }

  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(a.payer.replace(/^~/, homedir()), "utf8"))));
  const connection = new Connection(a.rpc, "confirmed");
  const idl = JSON.parse(readFileSync(join(import.meta.dir, "../../target/idl/iq_inscription_nft.json"), "utf8"));
  const program = new anchor.Program(idl, new anchor.AnchorProvider(connection, new anchor.Wallet(payer), { commitment: "confirmed" }));
  const phasesOf = (registry: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from("phases"), registry.toBuffer()], program.programId)[0];

  const targets = a.db
    ? loadTargetsFromDb(a.db.replace(/^~/, homedir()))
    : a.registry
      ? parseRegistryTargets(a.registry)
      : await loadTargetsFromApi(a.api!, !!a["allow-filtered"]);

  for (const c of targets) {
    const registry = new PublicKey(c.registry);
    const regInfo = await connection.getAccountInfo(registry);
    if (!regInfo) {
      console.log(`${c.slug}: registry ${c.registry} not found on chain, skipping`);
      continue;
    }
    const maxSupply = c.maxSupply ?? regInfo.data.readUInt32LE(138);
    if (maxSupply === 0) {
      console.log(`${c.slug}: single registry, no phases`);
      continue;
    }
    const phases = phasesOf(registry);
    if (!(await connection.getAccountInfo(phases))) {
      if (a.dry) {
        console.log(`${c.slug}: would create ${phases.toBase58()}`);
        continue;
      }
      const ix = await program.methods
        .initPhases()
        .accountsStrict({ payer: payer.publicKey, registry, phases, systemProgram: SystemProgram.programId })
        .instruction();
      const sig = await sendAndConfirmTransaction(connection, new Transaction().add(ix), [payer]);
      console.log(`${c.slug}: created ${phases.toBase58()} in ${sig}`);
    }
    // Whether just created or already there: the phase must carry the registry price.
    const acc: any = await (program.account as any).phases.fetch(phases);
    const registryPrice = regInfo.data.readBigUInt64LE(146);
    const first = acc.phases[0];
    const phasePrice = BigInt(first.config.price.toString());
    const ok = acc.phases.length >= 1 && phasePrice === registryPrice;
    console.log(`${c.slug}: ${acc.phases.length} phase(s), phase ${first.id} price ${phasePrice}, registry price ${registryPrice} ${ok ? "OK" : "MISMATCH"}`);
  }
}

if (import.meta.main) {
  await main();
}
