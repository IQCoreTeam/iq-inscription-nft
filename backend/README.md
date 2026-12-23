# Backend: reserve, verify, co-sign

The off-chain half of the inscription NFT mint. One Bun process serves every collection. It hands out item numbers, builds the canonical metadata, verifies that what the minter inscribed is the item it was given, and co-signs the `register_item` transaction with the registrar key. Nothing else can admit a token into a collection. The chain enforces the rest (one token per number, one token per inscription, price, collection membership); see the program in `../programs`.

Spec: [IQCoreTeam/iq6900 issue #11](https://github.com/IQCoreTeam/iq6900/issues/11). Why the mark lives on chain and how this differs from bible-nft: [the structure comment](https://github.com/IQCoreTeam/iq6900/issues/11#issuecomment-6230857399).

## Where it sits

```mermaid
flowchart LR
  U["User browser<br/>wallet + deterministic burner"]
  S["Site iq6900.com<br/>mint page"]
  B["Backend (this)<br/>registrar key, SQLite, RPC pool"]
  P["Program iq-inscription-nft<br/>registry bitmap, inscription record, Core asset"]
  IQ["IQLabs code-in program<br/>C = image tx, M = metadata tx"]
  AR["Arweave<br/>images uploaded by the creator"]
  GW["Gateway gateway.iqlabs.dev<br/>/nft/M, /img/C.png (cache)"]
  MP["Wallets, marketplaces"]
  U --> S
  S -->|"reserve, json, mint"| B
  S -->|"inscribe C and M (SDK)"| IQ
  S -->|"send the co-signed tx"| P
  B -->|"read C and M, read the registry"| IQ
  B --> P
  U -->|"fetch image bytes"| AR
  MP -->|"uri"| GW
  GW -->|"getTransaction M, C"| IQ
```

The backend never pays for anything and never touches a user's funds. The burner (derived from one wallet signature, same as the site's inscription flow) is the fee payer for C, M and the mint; the backend only adds the registrar signature.

## Who signs what, who pays whom

Three phases. The backend only ever adds one signature (the registrar) and never holds a user key or any funds.

```mermaid
flowchart LR
  subgraph A["1. Before the mint: allocation (backend)"]
    A1["deposit lands in the creator wallet"] --> A2["backend checks the deposit and the rules"] --> A3["backend hands out item number 57"]
  end
  subgraph B["2. In the browser: the burner signs everything"]
    B1["burner inscribes the image -> C"] --> B2["burner inscribes the metadata -> M"] --> B3["browser sends C and M to the backend"]
  end
  subgraph C["3. After the mint: registration (chain)"]
    C1["backend verifies C and M, co-signs register_item"] --> C2["burner signs and sends it"] --> C3["program: bit 57 set, price to the creator wallet, fee to the platform, token to the user"]
  end
  A --> B --> C
```

```mermaid
sequenceDiagram
  actor You as You (wallet)
  participant Br as Browser (burner key, never leaves the page)
  participant Be as Backend (registrar key)
  participant Ch as Chain (program)
  participant Cr as Creator wallet
  You->>Br: sign once: derive the burner
  You->>Br: sign once: fund the burner (price + deposit + ~0.014 SOL)
  Br->>Cr: deposit (plain SOL transfer, signed by the burner)
  Br->>Be: reserve: wallet, burner, deposit tx
  Be-->>Br: item 57, image on Arweave
  Br->>Ch: inscribe the image (burner pays) -> C
  Br->>Be: canonical metadata for 57 + C
  Br->>Ch: inscribe the metadata (burner pays) -> M
  Br->>Be: mint: C, M, asset keypair
  Be->>Ch: read C and M, check them against the manifest
  Be-->>Br: register_item with the registrar signature
  Br->>Ch: add the burner and asset signatures, send
  Ch->>Cr: price minus deposit
  Ch->>Ch: platform fee to the platform treasury, bit 57 set
  Ch->>You: the token (owner = your wallet)
  Br->>You: leftover swept back
```

Proxy signing is the browser's job, exactly like the iq6900 code-in page: the burner is derived from one wallet signature in the page, the page funds it with one wallet transfer, and from then on the burner signs the deposit, both inscriptions and the mint. What the browser hands the backend is addresses, never keys: the burner's public key, the deposit transaction signature, then C and M. What the backend hands back is the registrar-signed `register_item`. The money never passes through the backend: the deposit is a transfer from the burner to the creator wallet, and the program moves the rest from the burner to the creator wallet (and the fee to the platform treasury) inside `register_item`, to the addresses recorded in the registry at deploy time.

## What a mint looks like from the backend

```mermaid
sequenceDiagram
  participant BR as Burner (browser)
  participant B as Backend
  participant CH as Chain
  BR->>CH: deposit transfer burner -> creator treasury
  BR->>B: POST /c/:slug/reserve {wallet, burner, depositSig}
  B->>CH: getParsedTransaction(depositSig): burner -> treasury >= deposit, recent, unused
  B->>B: rules: window, allowlist, per-wallet limit, open reservations
  B->>B: next index from the returned queue, else the shuffle cursor
  B->>CH: registry bitmap: if that bit is set, hold it as confirmed and take the next
  B-->>BR: {reservationId, index, name, arweaveId, imageSha256, expiresAt}
  BR->>CH: inscribe the Arweave bytes as a feed row {kind image, body, who} -> C
  BR->>B: GET /c/:slug/json/:index?c=C
  B-->>BR: canonical JSON (template + image = gateway/img/C.png + attributes.inscription = C)
  BR->>CH: inscribe that exact string -> M
  BR->>B: POST /c/:slug/mint {reservationId, inscriptionSig C, metaSig M, asset}
  B->>CH: getTransaction(C): fee payer == burner, row.who == wallet, sha256(image bytes) == manifest
  B->>CH: getTransaction(M): fee payer == burner, bytes == canonical JSON
  B->>B: reservation to awaiting_submit, build register_item, partialSign(registrar)
  B-->>BR: {transaction base64, lastValidBlockHeight}
  BR->>CH: partialSign(burner, asset), send
  CH->>CH: bit set, inscription record, price - deposit to creator, fee to platform, Core asset to wallet
  B->>CH: reaper / reconciler see the bit -> reservation confirmed, mirror row written
```

A second `POST /mint` for the same reservation is a replay: no new verification, a fresh blockhash on the same co-signed instruction. After the bit is set the same call answers `{status: "confirmed"}`.

## Reservation states

```mermaid
stateDiagram-v2
  [*] --> reserved: POST /reserve (deposit checked, index taken)
  reserved --> awaiting_submit: POST /mint verified and co-signed
  reserved --> cancelled: POST /reserve/cancel (index back to the pool, deposit kept)
  reserved --> rejected: POST /mint verification failed (index back to the pool)
  reserved --> expired: TTL passed, bit still clear (index back to the pool)
  reserved --> confirmed: bit already set on chain (held, never offered again)
  awaiting_submit --> confirmed: bit set on chain
  awaiting_submit --> expired: TTL + slack passed, bit still clear (index back to the pool)
  confirmed --> [*]
```

Only `reserved` and a dead `awaiting_submit` ever return an index to the pool. The deposit is never refunded by the backend; it went to the creator at reservation time.

## Collection admin and treasury cutover

The `transfer_admin` instruction updates the admin of one registry. The current and incoming admins both sign. The registrar, mint treasury, and resale royalty recipients are separate authorities and destinations. A cutover can change any of them as needed.

1. **Record the current settings.** Confirm the collection and registry addresses and read the current admin, registrar, treasury, mint currency, price, deposit, and royalty configuration on-chain. Verify the incoming admin and any new payout addresses with their owner. Simulate the planned instructions on a test deployment before starting the cutover.
2. **Pause new payments for the affected collection before changing its treasury.** Stop new checkout sessions from starting and prevent clients from sending deposits to the old treasury. Let outstanding reservations and already-issued mint transactions finish or expire. For a nonzero deposit, reconcile confirmed payments to the old treasury, including payments made before `/reserve` was called. Resolve any deposits for purchases that cannot complete before reopening checkout. The backend checks new deposits against `collection.treasury` and does not refund them automatically. Freezing the on-chain registry blocks minting and still leaves the hosted deposit and reservation flow to be paused separately.
3. **Confirm the on-chain switch.** In one transaction, place any `set_treasury`, `update_phase`, `set_royalties`, or `rotate_registrar` instructions before `transfer_admin` so the outgoing admin can authorize them. Keep the existing phase price and deposit when only redirecting mint proceeds. Preserve the royalty rate and other recipients unless the owner has approved changes. Verify the finalized registry and royalty plugin before applying the hosted update.
4. **Sync hosted checkout.** Update the affected collection’s stored `treasury` to the finalized on-chain value. The deposit verifier and mint co-signer both read this field. Ensure all running checkout instances see the new value and that the configured co-signer matches the on-chain registrar. Verify any displayed creator or admin address against its intended meaning. For a token-priced collection, verify the payout token account for the new treasury before accepting payments.
5. **Verify before reopening.** Exercise the affected collection’s checkout in staging and validate a post-cutover mint. Check the recipient, amount, and currency for the mint proceeds and confirm the collection’s royalty recipients and rate on-chain. If the on-chain transaction fails, retain the original hosted values. If the transaction lands and checkout fails, keep checkout paused and bring the hosted values into agreement with finalized chain state before retrying.

## What the creator deploy does (CLI now, the site wizard later)

```mermaid
flowchart LR
  F["folder: 1.png + optional 1.json"] --> H["sha256 image, sha256 template"]
  H --> AR["Arweave upload per image"]
  AR --> MAN["manifest {index: image_sha256, meta_sha256, arweave_id, name}"]
  MAN --> I1["inscribe manifest -> M_manifest"]
  I1 --> I2["inscribe collection.json -> M_col"]
  I2 --> TX["ONE tx: createCollection (authority = program PDA, Royalties) + initialize_registry (max_supply, hashes, shuffle commit, registrar, admin, price, deposit)"]
  TX --> DB["SQLite: collection row (seed, cursor) + item rows (templates)"]
  DB --> FEED["feed row kind = collection (site list)"]
```

The collection and its registry are created in one transaction so nobody can initialize a registry for a fresh collection in between (`initialize_registry` is permissionless by design).

## HTTP API

| Route | Input | What it checks | Output |
|---|---|---|---|
| `GET /health` | | | cluster, program id |
| `GET /c` | | | every collection's public view |
| `GET /c/:slug` | | | public view + minted indices |
| `GET /c/:slug/items?offset&limit` | | | index, name, arweaveId, mime, minted (max 200 per page) |
| `POST /c/:slug/reserve` | `wallet`, `burner`, `depositSig` | pubkeys, rate limit per IP, window, allowlist, per-wallet limit, open reservations, deposit tx (burner -> treasury, amount, age, unused), registry bitmap | `reservationId`, `index`, `name`, `arweaveId`, `imageSha256`, `imageMime`, `expiresAt` |
| `POST /c/:slug/reserve/touch` | `reservationId` | state is `reserved` | new `expiresAt` |
| `POST /c/:slug/reserve/cancel` | `reservationId` | state is `reserved` | released |
| `GET /c/:slug/json/:index?c=C` | | index exists, C is a signature | the canonical metadata JSON, byte for byte what to inscribe |
| `POST /c/:slug/mint` | `reservationId`, `inscriptionSig`, `metaSig`, `asset` | reservation live and not expired; C: fee payer, `who`, image hash; M: fee payer, exact bytes | `transaction` (base64, registrar-signed), `lastValidBlockHeight`, `index`; or `replay: true`; or `status: confirmed` |
| `POST /single/mint` | `wallet`, `burner`, `inscriptionSig`, `metaSig`, `asset`, `name` | C: fee payer, `who`; M: fee payer, JSON, `attributes.inscription` = C | co-signed `register_single` tx |
| `GET /c/:slug/verify/:index` | | re-reads C and M from chain | manifest hash vs inscribed hash, metadata match, `matches` |
| `GET /c/:slug/recent` | | | latest mints from the mirror |
| `GET /stats` | | | reservation counts, RPC pool, last reconcile |

Errors are `{error, reason?}` with 400 (bad input, verification failed), 403 (rules), 404, 409 (sold out, expired, deposit reuse), 429 (limits).

A `503 verification unavailable, retry` from `/mint` or `/single/mint` is not a verdict: the chain could not be read (a public RPC rate-limiting the chunk walk, a transaction not visible yet). The reservation stays; the client re-arms it with `/reserve/touch` and tries again. Only a real mismatch returns 400 and releases the index.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 8787 | HTTP port |
| `CLUSTER` | devnet | label only (`devnet` / `mainnet`) |
| `DB_PATH` | backend/.data/nft.sqlite | the SQLite file. Holds the shuffle seeds and item templates: back it up, never commit it |
| `REGISTRAR_KEYPAIR` | backend/.registrar.json | the co-signer key. Never the fee payer. 0600, never in git. Rotatable on chain with `rotate_registrar` |
| `RPC_URLS` | https://api.devnet.solana.com | comma separated, primary first; endpoints we control (a hostile RPC could feed a doctored transaction to the verifier) |
| `GATEWAY_BASE` | https://gateway.iqlabs.dev | where the asset uri and the metadata image point |
| `SITE_BASE` | https://iq6900.com | collection external_url |
| `SINGLE_SLUG` | iq6900-inscriptions | the max_supply 0 registry that `/single/mint` uses |
| `RESERVATION_TTL_SECONDS` | 600 | hold length; the site re-arms it before inscribing |
| `REAPER_SLACK_SECONDS` | 60 | grace past TTL before the reaper acts |
| `DEPOSIT_MAX_AGE_SECONDS` | 900 | a deposit transfer older than this is refused |
| `RECONCILE_MS` / `REAPER_MS` | 300000 / 60000 | job cadence |
| `MAX_OPEN_RESERVATIONS_PER_WALLET` | 3 | |
| `RESERVE_PER_IP_PER_MINUTE` | 10 | |
| `CORS_ORIGIN` | * | the site origin in production |
| `STOCK_ENABLED` | false | master switch for stock-token currencies (mint and trade). SOL is never gated |
| `STOCK_BLOCKED_COUNTRIES` | US,CU,IR,KP,SY | ISO alpha-2 list that never sees stock currencies. Read from Cloudflare's `CF-IPCountry`; on mainnet a request with no country is refused, so stocks stay off until the host is proxied through Cloudflare and the reverse proxy drops that header from any other peer |
| `ARWEAVE_KEYPAIR` | | SOL keypair that pays Irys uploads (deploy-collection only) |
| `IRYS_DEVNET` | true | Irys devnet node |
| `ARWEAVE_GATEWAY` | https://gateway.irys.xyz | where `arweave_id` resolves (devnet: https://devnet.irys.xyz) |

The program id comes from `../target/idl/iq_inscription_nft.json`. Copy `.env.example` to `.env` and run with `bun --env-file=backend/.env backend/src/server.ts` from the repo root.

## Database

| Table | Rows | Source of truth? |
|---|---|---|
| `collection` | one per collection: slug, Core collection, registry, name, symbol, creator, treasury, max_supply, price, deposit, sequential, **shuffle_seed** (secret until sellout), shuffle_commit, manifest_sig, manifest_hash, meta_sig, window, limits, **cursor** | yes, only here |
| `item` | one per item: index, name, image_sha256, mime, meta_sha256, arweave_id, **template** (name, description, attributes; no image) | yes (hashes are also in the inscribed manifest) |
| `allowlist` | (slug, wallet) | yes |
| `reservation` | one per reservation with its state, C, M, asset | yes |
| `returned` | indices back in the pool, served first | yes |
| `slot` | one per minted item: index, asset, owner, C, M | no, a mirror of the chain (registry bitmap + collection assets), rebuilt by the reconciler |

## Background jobs

- **Reaper** (every `REAPER_MS`): for reservations past TTL + slack, read the registry bitmap. Bit set: confirm. Bit clear: expire and return the index to the pool.
- **Reconciler** (every `RECONCILE_MS`, and at boot): per collection, read the bitmap (the sold set), confirm live reservations for sold indices, read the collection's assets from mpl-core and rewrite the `slot` mirror, and log a divergence if bitmap, `registry.minted`, asset count and mirror disagree.

## Files

| File | Role |
|---|---|
| `src/server.ts` | routes, rate limit, job startup |
| `src/allocator.ts` | eligibility, deposit check, index assignment |
| `src/reservations.ts` | state transitions |
| `src/verifier.ts` | C and M checks against the manifest and the canonical JSON |
| `src/cosigner.ts` | registrar-signed `register_item` / `register_single` |
| `src/metadata.ts` | the canonical JSON and the uri / image URL shapes |
| `src/program.ts` | PDAs, instruction builders, registry bitmap, collection asset scan |
| `src/collections.ts` | collection and item reads, permutation cache, slot mirror upsert |
| `src/shuffle.ts` | the pre-committed shuffle (byte-identical to bible-nft) |
| `src/reaper.ts`, `src/reconciler.ts` | jobs |
| `src/rpcpool.ts` | rotating RPC endpoints |
| `src/arweave.ts` | Irys upload |
| `src/feed.ts` | the iq6900 feed table identity (collection rows, item inscriptions) |
| `src/db.ts`, `src/config.ts` | schema, env |
| `scripts/deploy-collection.ts` | stand a collection up from a folder (or `--single`) |
| `scripts/mint-e2e.ts` | the full mint against a running cluster, 12 checks |
| `scripts/rules-e2e.ts` | its own 6-item collection with a 25 s TTL: allowlist, deposit mistakes, sequential, cancel, touch, expiry through the reaper, a multi-chunk image, per-wallet limit, open-reservation cap, mint window, read routes, the single-NFT route (12 checks) |

### Shuffle the remaining mint reservations

A registry admin can switch a numbered collection from sequential to shuffled allocation once. All instances serving reservations for this database must be running the version with `POST /c/:slug/shuffle`. Run the client with the registry address you intend to update and your local admin keypair:

```sh
bun backend/scripts/shuffle-remaining.ts --slug <slug> --registry <registry-address> --admin <keypair-file>
```

The client signs a message valid for four minutes. The server verifies the finalized registry admin and the original shuffle seed commitment. This operation requires no Solana transaction. Inspect `GET /c/:slug` for `sequential: false`. Repeating the request leaves the cursor in place.

Existing mints and outstanding reservations keep their numbers. Subsequent allocations walk the original committed permutation, skipping assigned numbers. Editions returned before the switch rejoin the shuffle. Reservations released afterward follow the usual returned-item policy. When documenting a live switch, distinguish the earlier sequential assignments from the shuffled ones.
