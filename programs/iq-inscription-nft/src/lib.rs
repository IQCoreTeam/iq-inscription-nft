// iq-inscription-nft: the only door into an IQ inscription NFT collection.
//
// A fork of bible-registrar generalized from "one Bible verse" to "one creator
// item". What the program enforces on-chain:
//   - an item index is usable at most once per collection (a minted bitmap in
//     the registry: one bit per index, set by register_item, refused if set)
//   - an inscription is usable at most once anywhere (InscriptionRecord PDA init)
//   - only the registrar may admit an asset into a collection (co-signature)
//   - the collection authority is a PDA, so no key exists to forge membership
//   - the price (minus the deposit paid at reservation) goes to the creator and
//     the platform fee, a program constant, goes to the platform treasury
//   - who may mint, when, how many and at what price: every collection has a
//     Phases account, and register_item enforces the chosen phase
//
// What it deliberately does not enforce: that the inscription behind
// inscription_sig holds the bytes recorded in the collection manifest. A program
// cannot read another transaction, so that is the registrar's job before it
// co-signs; the manifest hash stays committed here so anyone can re-verify.
use anchor_lang::prelude::*;
use anchor_lang::system_program;
use mpl_core::instructions::{
    CreateV2CpiBuilder, UpdateCollectionPluginV1CpiBuilder, UpdateCollectionV1CpiBuilder,
    UpdateV2CpiBuilder,
};
use mpl_core::types::{
    Attribute, Attributes, Creator, Plugin, PluginAuthorityPair, Royalties, RuleSet,
    UpdateAuthority,
};
use solana_sha256_hasher::hashv;
use anchor_spl::token_interface::{
    transfer_checked, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("FCGhsCf5sMM7Z5APta1hi76WGTvrfMJnBr4QSR3w13Fu");

const REGISTRY_SEED: &[u8] = b"registry";
const INSCRIPTION_SEED: &[u8] = b"inscription";
const COLLECTION_AUTH_SEED: &[u8] = b"collection-auth";
const PHASES_SEED: &[u8] = b"phases";
const PASS_SEED: &[u8] = b"pass";
const MAX_PHASES: usize = 8;
// The part of a SOL price paid to the creator at reservation, before the item
// is inscribed. A rule, not a setting: deposit = min(cap, phase price). The
// backend asks for the same amount, so a finished mint costs exactly the price.
const DEPOSIT_CAP_LAMPORTS: u64 = 14_000_000;
const TOKEN_METADATA_ID: Pubkey = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const MAX_NAME_BYTES: usize = 80;
const MAX_URI_BYTES: usize = 160;
const STD: &str = "iqnft-0.1";
// Byte offset where `frozen` ends in a Registry account (8 disc + fixed fields +
// 1 frozen byte). migrate_registry_v2 inserts the 32-byte currency field here.
const CURRENCY_CUT: usize = 291;

// Platform fee on every paid mint, charged to the minter on top of the price so a
// creator cannot dodge it through the deposit split. Constants, not registry
// fields: the creator signs initialize_registry and must not be able to zero it.
const PLATFORM_FEE_BPS: u64 = 500;
const PLATFORM_TREASURY: Pubkey = pubkey!("EWNSTD8tikwqHMcRNuuNbZrnYJUiJdKq9UXLXSEU4wZ1");

#[program]
pub mod iq_inscription_nft {
    use super::*;

    // One registry per Core collection. The signer (the creator's burner in the
    // wizard) only pays; `admin` is passed explicitly so the creator's wallet,
    // not the burner, holds the phase / treasury / frozen / royalties controls.
    // price_lamports is the price of the first phase, read once by init_phases.
    #[allow(clippy::too_many_arguments)]
    pub fn initialize_registry(
        ctx: Context<InitializeRegistry>,
        max_supply: u32,
        manifest_hash: [u8; 32],
        manifest_sig: [u8; 64],
        shuffle_commit: [u8; 32],
        registrar: Pubkey,
        admin: Pubkey,
        price_lamports: u64,
        treasury: Pubkey,
        // The mint the mint price is paid in. Pubkey::default() means native SOL
        // (the existing path). Any other mint routes the price through a
        // Token-2022 transfer to the treasury and platform token accounts.
        currency: Pubkey,
    ) -> Result<()> {
        // The collection must already be under our PDA, otherwise the whole
        // "no key exists to forge membership" property is a lie.
        require_keys_eq!(
            collection_update_authority(&ctx.accounts.collection)?,
            ctx.accounts.collection_auth.key(),
            ErrorCode::CollectionNotUnderProgramAuthority
        );

        let registry = &mut ctx.accounts.registry;
        registry.bump = ctx.bumps.registry;
        registry.collection_auth_bump = ctx.bumps.collection_auth;
        registry.collection = ctx.accounts.collection.key();
        registry.registrar = registrar;
        registry.admin = admin;
        registry.treasury = treasury;
        registry.max_supply = max_supply;
        registry.minted = 0;
        registry.price_lamports = price_lamports;
        registry.deposit_lamports = 0;
        registry.manifest_hash = manifest_hash;
        registry.manifest_sig = manifest_sig;
        registry.shuffle_commit = shuffle_commit;
        registry.frozen = false;
        registry.currency = currency;
        registry.minted_bitmap = vec![0u8; Registry::bitmap_len(max_supply)];
        Ok(())
    }

    // Collection item: flip the index's bit + global inscription record + Core asset.
    // The minter account is the fee payer (the user's burner); the asset goes to
    // `owner` (the user's wallet).
    // The phase decides the price and who may mint. expected_price is the price
    // the minter reserved at: a price edited in between fails here instead of
    // charging a different amount.
    #[allow(clippy::too_many_arguments)]
    pub fn register_item(
        ctx: Context<RegisterItem>,
        phase_id: u8,
        expected_price: u64,
        index: u32,
        content_hash: [u8; 32],
        inscription_sig: [u8; 64],
        meta_sig: [u8; 64],
        name: String,
        uri: String,
    ) -> Result<()> {
        let registry = &ctx.accounts.registry;
        require!(!registry.frozen, ErrorCode::Frozen);
        require_keys_eq!(
            ctx.accounts.registrar.key(),
            registry.registrar,
            ErrorCode::UnauthorizedRegistrar
        );
        require!(
            index >= 1 && index <= registry.max_supply,
            ErrorCode::IndexOutOfRange
        );
        require!(name.len() <= MAX_NAME_BYTES, ErrorCode::NameTooLong);
        require!(uri.len() <= MAX_URI_BYTES, ErrorCode::UriTooLong);
        let currency = registry.currency;
        let treasury_pk = registry.treasury;
        let collection = registry.collection;

        let now = Clock::get()?.unix_timestamp;
        let phase = ctx.accounts.phases.phase_mut(phase_id)?;
        require!(phase.is_active(now), ErrorCode::PhaseNotActive);
        require!(
            phase.max_mints == 0 || phase.minted < phase.max_mints,
            ErrorCode::PhaseSoldOut
        );
        require!(phase.price == expected_price, ErrorCode::PriceChanged);
        let price = phase.price;
        phase.minted = phase.minted.checked_add(1).unwrap();
        let needs_pass = phase.needs_pass();
        let per_wallet = phase.per_wallet;
        match ctx.accounts.pass.as_mut() {
            Some(pass) => {
                require!(per_wallet == 0 || pass.mints < per_wallet, ErrorCode::WalletLimitReached);
                pass.mints = pass.mints.checked_add(1).unwrap();
            }
            None => require!(!needs_pass, ErrorCode::PassMissing),
        }

        // The "one token per number" mark. The runtime cannot know whether #57
        // exists, so the registry remembers: bit set means sold.
        let (byte, mask) = Registry::bit(index);
        let registry = &mut ctx.accounts.registry;
        require!(registry.minted_bitmap[byte] & mask == 0, ErrorCode::IndexAlreadyMinted);
        registry.minted_bitmap[byte] |= mask;
        registry.minted = registry.minted.checked_add(1).unwrap();

        let record = &mut ctx.accounts.inscription_record;
        record.bump = ctx.bumps.inscription_record;
        record.asset = ctx.accounts.asset.key();
        record.collection = collection;
        record.index = index;
        record.content_hash = content_hash;
        record.meta_sig = meta_sig;

        // Platform fee is on the full price, charged to the minter on top.
        // Skip payment account checks when price == 0 so free phases need no
        // treasury or token accounts.
        if price > 0 {
            let fee = platform_fee(price);
            if currency == Pubkey::default() {
                // SOL: the deposit was pre-paid to the creator at reservation
                // (off-chain), so only the remainder of the price moves here.
                let due = price - price.min(DEPOSIT_CAP_LAMPORTS);
                pay_sol(
                    &ctx.accounts.system_program,
                    &ctx.accounts.minter,
                    ctx.accounts.treasury.as_ref().ok_or(ErrorCode::TreasuryAccountsMissing)?,
                    ctx.accounts.platform_treasury.as_ref().ok_or(ErrorCode::TreasuryAccountsMissing)?,
                    due,
                    fee,
                )?;
            } else {
                // SPL: the deposit stays in SOL (paid at reservation), so the full
                // price moves in the collection's chosen token.
                pay_spl(
                    ctx.accounts.token_program.as_ref().ok_or(ErrorCode::CurrencyAccountsMissing)?,
                    ctx.accounts.currency_mint.as_ref().ok_or(ErrorCode::CurrencyAccountsMissing)?,
                    &ctx.accounts.minter,
                    ctx.accounts.minter_token.as_ref().ok_or(ErrorCode::CurrencyAccountsMissing)?,
                    ctx.accounts.treasury_token.as_ref().ok_or(ErrorCode::CurrencyAccountsMissing)?,
                    ctx.accounts.platform_token.as_ref().ok_or(ErrorCode::CurrencyAccountsMissing)?,
                    currency,
                    treasury_pk,
                    price,
                    fee,
                )?;
            }
        }

        // On-chain identity, derived from args so it costs no transaction bytes:
        // index as decimal, sigs as lowercase hex (base58 is an expensive bignum
        // loop on-chain, hex is a table lookup).
        let attribute_list = vec![
            Attribute { key: "index".to_string(), value: index.to_string() },
            Attribute { key: "inscription".to_string(), value: hex_lower(&inscription_sig) },
            Attribute { key: "metadata".to_string(), value: hex_lower(&meta_sig) },
            Attribute { key: "std".to_string(), value: STD.to_string() },
        ];
        create_asset(
            &ctx.accounts.mpl_core_program,
            &ctx.accounts.asset,
            &ctx.accounts.collection,
            &ctx.accounts.collection_auth,
            &ctx.accounts.minter,
            &ctx.accounts.owner,
            &ctx.accounts.system_program,
            ctx.accounts.registry.key(),
            ctx.accounts.registry.collection_auth_bump,
            name,
            uri,
            attribute_list,
        )
    }

    // Single NFT from the user's own inscription into a registry that has no item
    // manifest (max_supply 0). No slot, no deposit; the inscription record alone
    // keeps "one NFT per inscription".
    pub fn register_single(
        ctx: Context<RegisterSingle>,
        inscription_sig: [u8; 64],
        meta_sig: [u8; 64],
        name: String,
        uri: String,
    ) -> Result<()> {
        let registry = &ctx.accounts.registry;
        require!(!registry.frozen, ErrorCode::Frozen);
        require_keys_eq!(
            ctx.accounts.registrar.key(),
            registry.registrar,
            ErrorCode::UnauthorizedRegistrar
        );
        require!(registry.max_supply == 0, ErrorCode::NotASingleRegistry);
        require!(name.len() <= MAX_NAME_BYTES, ErrorCode::NameTooLong);
        require!(uri.len() <= MAX_URI_BYTES, ErrorCode::UriTooLong);

        let record = &mut ctx.accounts.inscription_record;
        record.bump = ctx.bumps.inscription_record;
        record.asset = ctx.accounts.asset.key();
        record.collection = registry.collection;
        record.index = 0;
        record.content_hash = [0u8; 32];
        record.meta_sig = meta_sig;

        let price = registry.price_lamports;
        let currency = registry.currency;
        let treasury_pk = registry.treasury;
        // No deposit on a single, so the full price moves here.
        if price > 0 {
            let fee = platform_fee(price);
            if currency == Pubkey::default() {
                pay_sol(
                    &ctx.accounts.system_program,
                    &ctx.accounts.minter,
                    &ctx.accounts.treasury,
                    &ctx.accounts.platform_treasury,
                    price,
                    fee,
                )?;
            } else {
                pay_spl(
                    ctx.accounts.token_program.as_ref().ok_or(ErrorCode::CurrencyAccountsMissing)?,
                    ctx.accounts.currency_mint.as_ref().ok_or(ErrorCode::CurrencyAccountsMissing)?,
                    &ctx.accounts.minter,
                    ctx.accounts.minter_token.as_ref().ok_or(ErrorCode::CurrencyAccountsMissing)?,
                    ctx.accounts.treasury_token.as_ref().ok_or(ErrorCode::CurrencyAccountsMissing)?,
                    ctx.accounts.platform_token.as_ref().ok_or(ErrorCode::CurrencyAccountsMissing)?,
                    currency,
                    treasury_pk,
                    price,
                    fee,
                )?;
            }
        }

        let registry = &mut ctx.accounts.registry;
        registry.minted = registry.minted.checked_add(1).unwrap();

        let attribute_list = vec![
            Attribute { key: "inscription".to_string(), value: hex_lower(&inscription_sig) },
            Attribute { key: "metadata".to_string(), value: hex_lower(&meta_sig) },
            Attribute { key: "std".to_string(), value: STD.to_string() },
        ];
        create_asset(
            &ctx.accounts.mpl_core_program,
            &ctx.accounts.asset,
            &ctx.accounts.collection,
            &ctx.accounts.collection_auth,
            &ctx.accounts.minter,
            &ctx.accounts.owner,
            &ctx.accounts.system_program,
            ctx.accounts.registry.key(),
            ctx.accounts.registry.collection_auth_bump,
            name,
            uri,
            attribute_list,
        )
    }

    pub fn rotate_registrar(ctx: Context<AdminOnly>, new_registrar: Pubkey) -> Result<()> {
        ctx.accounts.registry.registrar = new_registrar;
        Ok(())
    }

    pub fn set_frozen(ctx: Context<AdminOnly>, frozen: bool) -> Result<()> {
        ctx.accounts.registry.frozen = frozen;
        Ok(())
    }

    pub fn set_treasury(ctx: Context<AdminOnly>, treasury: Pubkey) -> Result<()> {
        ctx.accounts.registry.treasury = treasury;
        Ok(())
    }

    // Permissionless: it only copies the registry price into one open phase, so
    // any payer may run it (the deploy transaction for a new collection, us for
    // the collections that predate phases).
    pub fn init_phases(ctx: Context<InitPhases>) -> Result<()> {
        let registry = &ctx.accounts.registry;
        require!(registry.max_supply > 0, ErrorCode::NoPhasesOnSingle);
        let phases = &mut ctx.accounts.phases;
        phases.bump = ctx.bumps.phases;
        phases.registry = registry.key();
        phases.next_id = 1;
        phases.phases = vec![Phase {
            id: 0,
            minted: 0,
            config: PhaseConfig {
                price: registry.price_lamports,
                start_at: 0,
                end_at: 0,
                max_mints: 0,
                per_wallet: 0,
                gate: Gate::Open,
            },
        }];
        Ok(())
    }

    pub fn add_phase(ctx: Context<EditPhases>, config: PhaseConfig) -> Result<()> {
        config.validate()?;
        let phases = &mut ctx.accounts.phases;
        require!(phases.phases.len() < MAX_PHASES, ErrorCode::TooManyPhases);
        let id = phases.next_id;
        phases.next_id = id.checked_add(1).ok_or(ErrorCode::TooManyPhases)?;
        phases.phases.push(Phase { id, minted: 0, config });
        Ok(())
    }

    pub fn update_phase(ctx: Context<EditPhases>, id: u8, config: PhaseConfig) -> Result<()> {
        let phase = ctx.accounts.phases.phase_mut(id)?;
        phase.config.check_update(&config)?;
        phase.config = config;
        Ok(())
    }

    pub fn remove_phase(ctx: Context<EditPhases>, id: u8) -> Result<()> {
        let phases = &mut ctx.accounts.phases;
        require!(phases.phases.len() > 1, ErrorCode::LastPhase);
        let at = phases.phases.iter().position(|p| p.id == id).ok_or(ErrorCode::UnknownPhase)?;
        phases.phases.remove(at);
        Ok(())
    }

    // Proves `wallet` may mint in a gated phase and opens its mint counter. The
    // gate is checked here, not in register_item, so the proof and the gate
    // accounts never have to fit in the mint transaction.
    pub fn claim_pass(ctx: Context<ClaimPass>, phase_id: u8, proof: Vec<[u8; 32]>) -> Result<()> {
        let phase = ctx.accounts.phases.phase(phase_id)?;
        let now = Clock::get()?.unix_timestamp;
        check_claimable(ctx.accounts.registry.frozen, &phase.config, now)?;
        let wallet = ctx.accounts.wallet.key();
        match &phase.config.gate {
            Gate::Open => {}
            Gate::Merkle { root, .. } => {
                require!(merkle_root(&wallet, &proof) == *root, ErrorCode::NotOnList);
            }
            Gate::Token { mint, min_amount } => {
                let t = ctx.accounts.gate_token.as_ref().ok_or(ErrorCode::GateAccountsMissing)?;
                require!(
                    t.owner == wallet && t.mint == *mint && t.amount >= *min_amount,
                    ErrorCode::GateNotMet
                );
            }
            Gate::Nft { collection } => {
                let a = ctx.accounts.gate_nft.as_ref().ok_or(ErrorCode::GateAccountsMissing)?;
                if *a.owner == mpl_core::ID {
                    let data = a.data.borrow();
                    let asset = parse_core_asset(&data)?;
                    require!(
                        asset.owner == wallet
                            && matches!(asset.update_authority, UpdateAuthority::Collection(c) if c == *collection),
                        ErrorCode::GateNotMet
                    );
                } else {
                    require_keys_eq!(*a.owner, TOKEN_METADATA_ID, ErrorCode::GateNotMet);
                    let t = ctx.accounts.gate_token.as_ref().ok_or(ErrorCode::GateAccountsMissing)?;
                    let data = a.data.borrow();
                    require!(
                        verify_token_metadata_nft(
                            &a.key(),
                            a.owner,
                            &data,
                            &t.mint,
                            &t.owner,
                            t.amount,
                            &wallet,
                            collection,
                        ),
                        ErrorCode::GateNotMet
                    );
                }
            }
        }
        let pass = &mut ctx.accounts.pass;
        pass.bump = ctx.bumps.pass;
        pass.mints = 0;
        Ok(())
    }

    // Secondary-sale royalties live in the collection's Royalties plugin. The
    // collection authority is our PDA, so the creator's wallet changes them here.
    pub fn set_royalties(
        ctx: Context<UpdateCollection>,
        basis_points: u16,
        creators: Vec<RoyaltyCreator>,
    ) -> Result<()> {
        let registry_key = ctx.accounts.registry.key();
        let auth_seeds: &[&[u8]] = &[
            COLLECTION_AUTH_SEED,
            registry_key.as_ref(),
            &[ctx.accounts.registry.collection_auth_bump],
        ];
        UpdateCollectionPluginV1CpiBuilder::new(&ctx.accounts.mpl_core_program)
            .collection(&ctx.accounts.collection.to_account_info())
            .authority(Some(&ctx.accounts.collection_auth.to_account_info()))
            .payer(&ctx.accounts.admin.to_account_info())
            .system_program(&ctx.accounts.system_program.to_account_info())
            .plugin(Plugin::Royalties(Royalties {
                basis_points,
                creators: creators
                    .into_iter()
                    .map(|c| Creator { address: c.address, percentage: c.percentage })
                    .collect(),
                rule_set: RuleSet::None,
            }))
            .invoke_signed(&[auth_seeds])?;
        Ok(())
    }

    // uri only, never the name or the Attributes: the identity of an asset can
    // never be edited, even by us. For gateway host moves.
    pub fn update_asset_uri(ctx: Context<UpdateAssetUri>, new_uri: String) -> Result<()> {
        require!(new_uri.len() <= MAX_URI_BYTES, ErrorCode::UriTooLong);
        let registry_key = ctx.accounts.registry.key();
        let auth_seeds: &[&[u8]] = &[
            COLLECTION_AUTH_SEED,
            registry_key.as_ref(),
            &[ctx.accounts.registry.collection_auth_bump],
        ];
        UpdateV2CpiBuilder::new(&ctx.accounts.mpl_core_program)
            .asset(&ctx.accounts.asset.to_account_info())
            .collection(Some(&ctx.accounts.collection.to_account_info()))
            .authority(Some(&ctx.accounts.collection_auth.to_account_info()))
            .payer(&ctx.accounts.admin.to_account_info())
            .system_program(&ctx.accounts.system_program.to_account_info())
            .new_uri(new_uri)
            .invoke_signed(&[auth_seeds])?;
        Ok(())
    }

    pub fn update_collection_uri(ctx: Context<UpdateCollection>, new_uri: String) -> Result<()> {
        require!(new_uri.len() <= MAX_URI_BYTES, ErrorCode::UriTooLong);
        let registry_key = ctx.accounts.registry.key();
        let auth_seeds: &[&[u8]] = &[
            COLLECTION_AUTH_SEED,
            registry_key.as_ref(),
            &[ctx.accounts.registry.collection_auth_bump],
        ];
        UpdateCollectionV1CpiBuilder::new(&ctx.accounts.mpl_core_program)
            .collection(&ctx.accounts.collection.to_account_info())
            .authority(Some(&ctx.accounts.collection_auth.to_account_info()))
            .payer(&ctx.accounts.admin.to_account_info())
            .system_program(&ctx.accounts.system_program.to_account_info())
            .new_uri(new_uri)
            .invoke_signed(&[auth_seeds])?;
        Ok(())
    }

    // One-time, permissionless migration of a pre-currency Registry to the
    // currency layout: insert currency = Pubkey::default() (native SOL) after the
    // `frozen` byte and shift the bitmap. It changes no privileged field, so any
    // payer may fund the 32-byte rent bump and run it.
    pub fn migrate_registry_v2(ctx: Context<MigrateRegistry>) -> Result<()> {
        let acc = ctx.accounts.registry.to_account_info();
        require_keys_eq!(*acc.owner, crate::ID, ErrorCode::BadRegistryLayout);
        // Build the new bytes from the old, validating the old layout as we read.
        let new_data = {
            let data = acc.try_borrow_data()?;
            require!(data.len() >= CURRENCY_CUT + 4, ErrorCode::BadRegistryLayout);
            require!(&data[0..8] == Registry::DISCRIMINATOR, ErrorCode::BadRegistryLayout);
            let max_supply = u32::from_le_bytes(data[138..142].try_into().unwrap());
            let old_total = CURRENCY_CUT + 4 + Registry::bitmap_len(max_supply);
            require!(data.len() == old_total, ErrorCode::AlreadyMigratedOrBad);
            registry_insert_currency(&data, CURRENCY_CUT)
        };

        // Keep the account rent-exempt at the larger size, fund the bump, grow,
        // then write the new bytes (bitmap copied verbatim, so the sold set lives).
        let need = Rent::get()?.minimum_balance(new_data.len());
        if need > acc.lamports() {
            let diff = need - acc.lamports();
            system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.to_account_info(),
                    system_program::Transfer {
                        from: ctx.accounts.payer.to_account_info(),
                        to: acc.clone(),
                    },
                ),
                diff,
            )?;
        }
        acc.resize(new_data.len())?;
        acc.try_borrow_mut_data()?.copy_from_slice(&new_data);
        Ok(())
    }
}

// Price to the creator's treasury, platform fee to the platform treasury. Both
// from the minter. `due` is what the minter still owes on the price; `price` is
// the full price the fee is computed on.
fn pay_sol<'info>(
    system_program: &Program<'info, System>,
    minter: &Signer<'info>,
    treasury: &UncheckedAccount<'info>,
    platform_treasury: &UncheckedAccount<'info>,
    due: u64,
    fee: u64,
) -> Result<()> {
    if due > 0 {
        system_program::transfer(
            CpiContext::new(
                system_program.to_account_info(),
                system_program::Transfer {
                    from: minter.to_account_info(),
                    to: treasury.to_account_info(),
                },
            ),
            due,
        )?;
    }
    if fee > 0 {
        system_program::transfer(
            CpiContext::new(
                system_program.to_account_info(),
                system_program::Transfer {
                    from: minter.to_account_info(),
                    to: platform_treasury.to_account_info(),
                },
            ),
            fee,
        )?;
    }
    Ok(())
}

// Same split in an SPL (or Token-2022) mint: the minter's token account pays the
// creator's and the platform's token accounts. The money must land in the
// collection's chosen mint, owned by the configured treasury and the platform
// treasury; any token account satisfying that is accepted (the client uses the
// ATA). transfer_checked verifies the decimals and routes to the token program
// the mint belongs to. NOTE: this does not yet forward transfer-hook extra
// accounts, so a mint with an active hook would fail here; the stock tokens we
// target have no active hook today. Hook forwarding is a hardening follow-up.
#[allow(clippy::too_many_arguments)]
fn pay_spl<'info>(
    token_program: &Interface<'info, TokenInterface>,
    mint: &InterfaceAccount<'info, Mint>,
    minter: &Signer<'info>,
    minter_token: &InterfaceAccount<'info, TokenAccount>,
    treasury_token: &InterfaceAccount<'info, TokenAccount>,
    platform_token: &InterfaceAccount<'info, TokenAccount>,
    currency: Pubkey,
    treasury_owner: Pubkey,
    due: u64,
    fee: u64,
) -> Result<()> {
    require_keys_eq!(mint.key(), currency, ErrorCode::WrongCurrencyMint);
    require!(minter_token.mint == mint.key(), ErrorCode::WrongCurrencyAccount);
    require!(
        treasury_token.mint == mint.key() && treasury_token.owner == treasury_owner,
        ErrorCode::WrongCurrencyAccount
    );
    require!(
        platform_token.mint == mint.key() && platform_token.owner == PLATFORM_TREASURY,
        ErrorCode::WrongCurrencyAccount
    );
    let decimals = mint.decimals;
    if due > 0 {
        transfer_checked(
            CpiContext::new(
                token_program.to_account_info(),
                TransferChecked {
                    from: minter_token.to_account_info(),
                    mint: mint.to_account_info(),
                    to: treasury_token.to_account_info(),
                    authority: minter.to_account_info(),
                },
            ),
            due,
            decimals,
        )?;
    }
    if fee > 0 {
        transfer_checked(
            CpiContext::new(
                token_program.to_account_info(),
                TransferChecked {
                    from: minter_token.to_account_info(),
                    mint: mint.to_account_info(),
                    to: platform_token.to_account_info(),
                    authority: minter.to_account_info(),
                },
            ),
            fee,
            decimals,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn create_asset<'info>(
    mpl_core_program: &UncheckedAccount<'info>,
    asset: &Signer<'info>,
    collection: &UncheckedAccount<'info>,
    collection_auth: &UncheckedAccount<'info>,
    payer: &Signer<'info>,
    owner: &UncheckedAccount<'info>,
    system_program: &Program<'info, System>,
    registry_key: Pubkey,
    collection_auth_bump: u8,
    name: String,
    uri: String,
    attribute_list: Vec<Attribute>,
) -> Result<()> {
    let auth_seeds: &[&[u8]] = &[
        COLLECTION_AUTH_SEED,
        registry_key.as_ref(),
        &[collection_auth_bump],
    ];
    CreateV2CpiBuilder::new(mpl_core_program)
        .asset(&asset.to_account_info())
        .collection(Some(&collection.to_account_info()))
        .authority(Some(&collection_auth.to_account_info()))
        .payer(&payer.to_account_info())
        .owner(Some(&owner.to_account_info()))
        .system_program(&system_program.to_account_info())
        .name(name)
        .uri(uri)
        .plugins(vec![PluginAuthorityPair {
            plugin: Plugin::Attributes(Attributes { attribute_list }),
            authority: None,
        }])
        .invoke_signed(&[auth_seeds])?;
    Ok(())
}

// Sorted-pair sha256 tree with domain bytes: leaf = H(0, wallet), node =
// H(1, min, max). Sorting means a proof needs no left/right flags.
fn merkle_root(wallet: &Pubkey, proof: &[[u8; 32]]) -> [u8; 32] {
    let mut node = hashv(&[&[0u8], wallet.as_ref()]).to_bytes();
    for sibling in proof {
        let (a, b) = if node <= *sibling { (&node, sibling) } else { (sibling, &node) };
        node = hashv(&[&[1u8], a, b]).to_bytes();
    }
    node
}

const METADATA_V1_KEY: u8 = 4;

// Compute the platform fee in u128 so large high-decimal SPL prices never
// overflow u64 multiplication before dividing by 10_000.
fn platform_fee(price: u64) -> u64 {
    ((price as u128) * (PLATFORM_FEE_BPS as u128) / 10_000) as u64
}

fn check_claimable(frozen: bool, config: &PhaseConfig, now: i64) -> Result<()> {
    require!(!frozen, ErrorCode::Frozen);
    require!(config.needs_pass(), ErrorCode::PassNotNeeded);
    require!(config.is_active(now), ErrorCode::PhaseNotActive);
    Ok(())
}

fn token_metadata_pda(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[b"metadata", TOKEN_METADATA_ID.as_ref(), mint.as_ref()],
        &TOKEN_METADATA_ID,
    )
    .0
}

#[allow(clippy::too_many_arguments)]
fn verify_token_metadata_nft(
    account_key: &Pubkey,
    account_owner: &Pubkey,
    data: &[u8],
    token_mint: &Pubkey,
    token_owner: &Pubkey,
    token_amount: u64,
    wallet: &Pubkey,
    collection: &Pubkey,
) -> bool {
    *account_owner == TOKEN_METADATA_ID
        && *account_key == token_metadata_pda(token_mint)
        && token_owner == wallet
        && token_amount >= 1
        && metadata_verified_collection(data, token_mint) == Some(*collection)
}

// The verified collection of a Token Metadata account for `mint`, read by hand
// (the layout up to `collection` is three strings and two options) so the
// program needs no mpl-token-metadata dependency. Verifies Key::MetadataV1 (4)
// and strict {0, 1} Option/bool tags so other TOKEN_METADATA_ID accounts cannot
// spoof a Metadata layout.
fn metadata_verified_collection(data: &[u8], mint: &Pubkey) -> Option<Pubkey> {
    if data.first() != Some(&METADATA_V1_KEY) || data.get(33..65)? != mint.as_ref() {
        return None;
    }
    let mut at: usize = 65;
    for _ in 0..3 {
        let len = u32::from_le_bytes(data.get(at..at.checked_add(4)?)?.try_into().ok()?) as usize;
        at = at.checked_add(4)?.checked_add(len)?;
    }
    at = at.checked_add(2)?; // seller fee
    match *data.get(at)? {
        0 => at = at.checked_add(1)?,
        1 => {
            let count = u32::from_le_bytes(
                data.get(at.checked_add(1)?..at.checked_add(5)?)?.try_into().ok()?,
            ) as usize;
            at = at.checked_add(5)?.checked_add(count.checked_mul(34)?)?;
        }
        _ => return None,
    }
    // primary_sale_happened, is_mutable
    if *data.get(at)? > 1 || *data.get(at.checked_add(1)?)? > 1 {
        return None;
    }
    at = at.checked_add(2)?;
    // edition_nonce and token_standard
    for _ in 0..2 {
        match *data.get(at)? {
            0 => at = at.checked_add(1)?,
            1 => at = at.checked_add(2)?,
            _ => return None,
        }
    }
    if *data.get(at)? != 1 || *data.get(at.checked_add(1)?)? != 1 {
        return None;
    }
    Some(Pubkey::new_from_array(
        data.get(at.checked_add(2)?..at.checked_add(34)?)?.try_into().ok()?,
    ))
}

fn parse_core_asset(data: &[u8]) -> Result<mpl_core::accounts::BaseAssetV1> {
    let asset = mpl_core::accounts::BaseAssetV1::from_bytes(data)
        .map_err(|_| error!(ErrorCode::GateNotMet))?;
    require!(asset.key == mpl_core::types::Key::AssetV1, ErrorCode::GateNotMet);
    Ok(asset)
}

fn parse_core_collection_authority(data: &[u8]) -> Result<Pubkey> {
    let parsed = mpl_core::accounts::BaseCollectionV1::from_bytes(data)
        .map_err(|_| error!(ErrorCode::CollectionNotUnderProgramAuthority))?;
    require!(
        parsed.key == mpl_core::types::Key::CollectionV1,
        ErrorCode::CollectionNotUnderProgramAuthority
    );
    Ok(parsed.update_authority)
}

fn collection_update_authority(collection: &UncheckedAccount) -> Result<Pubkey> {
    require_keys_eq!(
        *collection.owner,
        mpl_core::ID,
        ErrorCode::CollectionNotUnderProgramAuthority
    );
    let data = collection.data.borrow();
    parse_core_collection_authority(&data)
}

// Insert a zeroed 32-byte currency field (= Pubkey::default() = native SOL) at
// `cut`, keeping everything before it and the trailing vec_len + bitmap verbatim.
// Pure so the byte math (the only real migration risk) is unit-tested below.
fn registry_insert_currency(old: &[u8], cut: usize) -> Vec<u8> {
    let mut v = Vec::with_capacity(old.len() + 32);
    v.extend_from_slice(&old[..cut]);
    v.extend_from_slice(&[0u8; 32]);
    v.extend_from_slice(&old[cut..]);
    v
}

fn hex_lower(bytes: &[u8]) -> String {
    const TABLE: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(TABLE[(b >> 4) as usize] as char);
        out.push(TABLE[(b & 0x0f) as usize] as char);
    }
    out
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct RoyaltyCreator {
    pub address: Pubkey,
    pub percentage: u8,
}

#[account]
pub struct Registry {
    pub bump: u8,
    pub collection_auth_bump: u8,
    pub collection: Pubkey,
    pub registrar: Pubkey,
    pub admin: Pubkey,
    pub treasury: Pubkey,
    pub max_supply: u32,
    pub minted: u32,
    pub price_lamports: u64,
    pub deposit_lamports: u64,
    pub manifest_hash: [u8; 32],
    pub manifest_sig: [u8; 64],
    pub shuffle_commit: [u8; 32],
    pub frozen: bool,
    // Mint the price is paid in. Pubkey::default() = native SOL. Inserted here,
    // before the Vec, so migrate_registry_v2 only has to shift the trailing bitmap.
    pub currency: Pubkey,
    // One bit per item index (1-based: index i lives at bit i-1). Sized at
    // initialize_registry from max_supply; never grows. The whole sold set is
    // one account read.
    pub minted_bitmap: Vec<u8>,
}

impl Registry {
    pub const BASE_LEN: usize =
        8 + 1 + 1 + 32 + 32 + 32 + 32 + 4 + 4 + 8 + 8 + 32 + 64 + 32 + 1 + 32 + 4;
    pub fn bitmap_len(max_supply: u32) -> usize {
        (max_supply as usize + 7) / 8
    }
    pub fn space(max_supply: u32) -> usize {
        Self::BASE_LEN + Self::bitmap_len(max_supply)
    }
    pub fn bit(index: u32) -> (usize, u8) {
        let i = (index - 1) as usize;
        (i / 8, 1u8 << (i % 8))
    }
}

// One per collection. A collection with no whitelist has a single open phase,
// its public mint.
#[account]
pub struct Phases {
    pub bump: u8,
    pub registry: Pubkey,
    pub next_id: u8,
    pub phases: Vec<Phase>,
}

impl Phases {
    pub const LEN: usize = 8 + 1 + 32 + 1 + 4 + MAX_PHASES * Phase::LEN;
    fn phase(&self, id: u8) -> Result<&Phase> {
        self.phases.iter().find(|p| p.id == id).ok_or(error!(ErrorCode::UnknownPhase))
    }
    fn phase_mut(&mut self, id: u8) -> Result<&mut Phase> {
        self.phases.iter_mut().find(|p| p.id == id).ok_or(error!(ErrorCode::UnknownPhase))
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct Phase {
    // Stable: Pass addresses contain it, so removing a phase never renumbers.
    pub id: u8,
    pub minted: u32,
    pub config: PhaseConfig,
}

impl Phase {
    pub const LEN: usize = 1 + 4 + PhaseConfig::LEN;
}

impl core::ops::Deref for Phase {
    type Target = PhaseConfig;
    fn deref(&self) -> &PhaseConfig {
        &self.config
    }
}

// What the creator sets. 0 means "no limit" for end_at, max_mints, per_wallet.
#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct PhaseConfig {
    pub price: u64,
    pub start_at: i64,
    pub end_at: i64,
    pub max_mints: u32,
    pub per_wallet: u16,
    pub gate: Gate,
}

impl PhaseConfig {
    pub const LEN: usize = 8 + 8 + 8 + 4 + 2 + Gate::LEN;
    fn validate(&self) -> Result<()> {
        if let Gate::Token { min_amount, .. } = self.gate {
            require!(min_amount > 0, ErrorCode::BadGate);
        }
        Ok(())
    }
    fn needs_pass(&self) -> bool {
        self.per_wallet > 0 || !matches!(self.gate, Gate::Open)
    }
    fn is_active(&self, now: i64) -> bool {
        now >= self.start_at && (self.end_at == 0 || now <= self.end_at)
    }
    fn check_update(&self, next: &PhaseConfig) -> Result<()> {
        next.validate()?;
        require!(self.gate == next.gate, ErrorCode::GateImmutable);
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub enum Gate {
    Open,
    // list_sig: the inscription holding the wallet list, so anyone can rebuild
    // a proof without us.
    Merkle { root: [u8; 32], list_sig: [u8; 64] },
    Token { mint: Pubkey, min_amount: u64 },
    // A Metaplex Core asset of this collection, or a Token Metadata NFT whose
    // verified collection is this mint.
    Nft { collection: Pubkey },
}

impl Gate {
    pub const LEN: usize = 1 + 32 + 64;
}

// One per wallet per phase: how many that wallet minted there. For a gated
// phase it is also the record that the gate was passed.
#[account]
pub struct Pass {
    pub bump: u8,
    pub mints: u16,
}

impl Pass {
    pub const LEN: usize = 8 + 1 + 2;
}

// One per inscription, anywhere: the same C can never back two tokens. Also
// the on-chain record of what that token is (its index and hashes), so a
// collection can be enumerated from these without an indexer.
#[account]
pub struct InscriptionRecord {
    pub bump: u8,
    pub asset: Pubkey,
    pub collection: Pubkey,
    pub index: u32, // 0 for single NFTs
    pub content_hash: [u8; 32],
    pub meta_sig: [u8; 64],
}

impl InscriptionRecord {
    pub const LEN: usize = 8 + 1 + 32 + 32 + 4 + 32 + 64;
}

#[derive(Accounts)]
#[instruction(max_supply: u32)]
pub struct InitializeRegistry<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    /// CHECK: deserialized and authority-checked in the handler.
    pub collection: UncheckedAccount<'info>,

    #[account(
        init,
        payer = payer,
        space = Registry::space(max_supply),
        seeds = [REGISTRY_SEED, collection.key().as_ref()],
        bump
    )]
    pub registry: Account<'info, Registry>,

    /// CHECK: pure signer PDA, never holds data.
    #[account(seeds = [COLLECTION_AUTH_SEED, registry.key().as_ref()], bump)]
    pub collection_auth: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(phase_id: u8, expected_price: u64, index: u32, content_hash: [u8; 32], inscription_sig: [u8; 64])]
pub struct RegisterItem<'info> {
    #[account(mut)]
    pub minter: Signer<'info>,

    /// CHECK: receives the asset. The registrar co-signature binds it to the reservation.
    pub owner: UncheckedAccount<'info>,

    pub registrar: Signer<'info>,

    #[account(
        mut,
        seeds = [REGISTRY_SEED, registry.collection.as_ref()],
        bump = registry.bump
    )]
    pub registry: Account<'info, Registry>,

    #[account(mut, seeds = [PHASES_SEED, registry.key().as_ref()], bump = phases.bump)]
    pub phases: Box<Account<'info, Phases>>,

    // Present when the phase is gated or limits mints per wallet.
    #[account(
        mut,
        seeds = [PASS_SEED, registry.key().as_ref(), &[phase_id], owner.key().as_ref()],
        bump = pass.bump
    )]
    pub pass: Option<Account<'info, Pass>>,

    #[account(
        init,
        payer = minter,
        space = InscriptionRecord::LEN,
        seeds = [INSCRIPTION_SEED, &inscription_sig[..32], &inscription_sig[32..]],
        bump
    )]
    pub inscription_record: Account<'info, InscriptionRecord>,

    /// CHECK: pinned to the registry's collection; mpl-core validates the rest.
    #[account(mut, address = registry.collection)]
    pub collection: UncheckedAccount<'info>,

    /// CHECK: pure signer PDA.
    #[account(
        seeds = [COLLECTION_AUTH_SEED, registry.key().as_ref()],
        bump = registry.collection_auth_bump
    )]
    pub collection_auth: UncheckedAccount<'info>,

    // SOL payment only: omitted on SPL and free mints to stay under the
    // 1232-byte legacy transaction limit.
    /// CHECK: receives the SOL price remainder when currency is SOL and price > 0.
    #[account(mut, address = registry.treasury @ ErrorCode::WrongTreasury)]
    pub treasury: Option<UncheckedAccount<'info>>,

    /// CHECK: receives the SOL platform fee when currency is SOL and price > 0.
    #[account(mut, address = PLATFORM_TREASURY @ ErrorCode::WrongPlatformTreasury)]
    pub platform_treasury: Option<UncheckedAccount<'info>>,

    #[account(mut)]
    pub asset: Signer<'info>,

    /// CHECK: pinned to the mpl-core program id.
    #[account(address = mpl_core::ID)]
    pub mpl_core_program: UncheckedAccount<'info>,

    // Optional SPL payment accounts: present only when the registry's currency is
    // not SOL. A SOL collection passes these as None. The handler checks the mint
    // matches registry.currency and that the token accounts belong to the right
    // owners, so unused/forged accounts cannot be slipped in.
    pub currency_mint: Option<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub minter_token: Option<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub treasury_token: Option<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub platform_token: Option<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(inscription_sig: [u8; 64])]
pub struct RegisterSingle<'info> {
    #[account(mut)]
    pub minter: Signer<'info>,

    /// CHECK: receives the asset. The registrar co-signature binds it to the inscription's payer.
    pub owner: UncheckedAccount<'info>,

    pub registrar: Signer<'info>,

    #[account(
        mut,
        seeds = [REGISTRY_SEED, registry.collection.as_ref()],
        bump = registry.bump
    )]
    pub registry: Account<'info, Registry>,

    #[account(
        init,
        payer = minter,
        space = InscriptionRecord::LEN,
        seeds = [INSCRIPTION_SEED, &inscription_sig[..32], &inscription_sig[32..]],
        bump
    )]
    pub inscription_record: Account<'info, InscriptionRecord>,

    /// CHECK: pinned to the registry's collection; mpl-core validates the rest.
    #[account(mut, address = registry.collection)]
    pub collection: UncheckedAccount<'info>,

    /// CHECK: pure signer PDA.
    #[account(
        seeds = [COLLECTION_AUTH_SEED, registry.key().as_ref()],
        bump = registry.collection_auth_bump
    )]
    pub collection_auth: UncheckedAccount<'info>,

    /// CHECK: must be the configured treasury; receives the price.
    #[account(mut, address = registry.treasury @ ErrorCode::WrongTreasury)]
    pub treasury: UncheckedAccount<'info>,

    /// CHECK: the program's fee receiver; receives the platform fee.
    #[account(mut, address = PLATFORM_TREASURY @ ErrorCode::WrongPlatformTreasury)]
    pub platform_treasury: UncheckedAccount<'info>,

    #[account(mut)]
    pub asset: Signer<'info>,

    /// CHECK: pinned to the mpl-core program id.
    #[account(address = mpl_core::ID)]
    pub mpl_core_program: UncheckedAccount<'info>,

    // Optional SPL payment accounts: present only when the registry's currency is
    // not SOL. A SOL collection passes these as None. The handler checks the mint
    // matches registry.currency and that the token accounts belong to the right
    // owners, so unused/forged accounts cannot be slipped in.
    pub currency_mint: Option<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub minter_token: Option<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub treasury_token: Option<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub platform_token: Option<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [REGISTRY_SEED, registry.collection.as_ref()],
        bump = registry.bump,
        has_one = admin @ ErrorCode::UnauthorizedAdmin
    )]
    pub registry: Account<'info, Registry>,
}

#[derive(Accounts)]
pub struct InitPhases<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(seeds = [REGISTRY_SEED, registry.collection.as_ref()], bump = registry.bump)]
    pub registry: Account<'info, Registry>,

    #[account(
        init,
        payer = payer,
        space = Phases::LEN,
        seeds = [PHASES_SEED, registry.key().as_ref()],
        bump
    )]
    pub phases: Box<Account<'info, Phases>>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct EditPhases<'info> {
    pub admin: Signer<'info>,

    #[account(
        seeds = [REGISTRY_SEED, registry.collection.as_ref()],
        bump = registry.bump,
        has_one = admin @ ErrorCode::UnauthorizedAdmin
    )]
    pub registry: Account<'info, Registry>,

    #[account(mut, seeds = [PHASES_SEED, registry.key().as_ref()], bump = phases.bump)]
    pub phases: Box<Account<'info, Phases>>,
}

#[derive(Accounts)]
#[instruction(phase_id: u8)]
pub struct ClaimPass<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    /// CHECK: the wallet the pass is for; it will receive the asset. No
    /// signature needed: a pass only lets this wallet be minted to.
    pub wallet: UncheckedAccount<'info>,

    #[account(seeds = [REGISTRY_SEED, registry.collection.as_ref()], bump = registry.bump)]
    pub registry: Account<'info, Registry>,

    #[account(seeds = [PHASES_SEED, registry.key().as_ref()], bump = phases.bump)]
    pub phases: Box<Account<'info, Phases>>,

    #[account(
        init,
        payer = payer,
        space = Pass::LEN,
        seeds = [PASS_SEED, registry.key().as_ref(), &[phase_id], wallet.key().as_ref()],
        bump
    )]
    pub pass: Account<'info, Pass>,

    /// CHECK: Nft gate only. A Core asset, or the Token Metadata account of the
    /// NFT whose token account is gate_token. Owner and contents are checked in
    /// the handler.
    pub gate_nft: Option<UncheckedAccount<'info>>,

    // Token gate: the wallet's account of the gate mint. Nft gate (Token
    // Metadata): the wallet's account holding the NFT.
    pub gate_token: Option<InterfaceAccount<'info, TokenAccount>>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateAssetUri<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        seeds = [REGISTRY_SEED, registry.collection.as_ref()],
        bump = registry.bump,
        has_one = admin @ ErrorCode::UnauthorizedAdmin
    )]
    pub registry: Account<'info, Registry>,

    /// CHECK: must be an asset this registry created (its inscription record points at it).
    #[account(mut, address = inscription_record.asset @ ErrorCode::WrongAsset)]
    pub asset: UncheckedAccount<'info>,

    #[account(constraint = inscription_record.collection == registry.collection @ ErrorCode::WrongAsset)]
    pub inscription_record: Account<'info, InscriptionRecord>,

    /// CHECK: pinned to the registry's collection.
    #[account(mut, address = registry.collection)]
    pub collection: UncheckedAccount<'info>,

    /// CHECK: pure signer PDA.
    #[account(
        seeds = [COLLECTION_AUTH_SEED, registry.key().as_ref()],
        bump = registry.collection_auth_bump
    )]
    pub collection_auth: UncheckedAccount<'info>,

    /// CHECK: pinned to the mpl-core program id.
    #[account(address = mpl_core::ID)]
    pub mpl_core_program: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateCollection<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        seeds = [REGISTRY_SEED, registry.collection.as_ref()],
        bump = registry.bump,
        has_one = admin @ ErrorCode::UnauthorizedAdmin
    )]
    pub registry: Account<'info, Registry>,

    /// CHECK: pinned to the registry's collection.
    #[account(mut, address = registry.collection)]
    pub collection: UncheckedAccount<'info>,

    /// CHECK: pure signer PDA.
    #[account(
        seeds = [COLLECTION_AUTH_SEED, registry.key().as_ref()],
        bump = registry.collection_auth_bump
    )]
    pub collection_auth: UncheckedAccount<'info>,

    /// CHECK: pinned to the mpl-core program id.
    #[account(address = mpl_core::ID)]
    pub mpl_core_program: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct MigrateRegistry<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    /// CHECK: a Registry account owned by this program; the layout and
    /// already-migrated guard are checked in the handler.
    #[account(mut)]
    pub registry: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

#[error_code]
pub enum ErrorCode {
    #[msg("registry is frozen")]
    Frozen,
    #[msg("signer is not the registered registrar")]
    UnauthorizedRegistrar,
    #[msg("item index is outside 1..max_supply")]
    IndexOutOfRange,
    #[msg("this item index has already been minted")]
    IndexAlreadyMinted,
    #[msg("the collection's update authority is not this program's PDA")]
    CollectionNotUnderProgramAuthority,
    #[msg("asset name exceeds 80 bytes")]
    NameTooLong,
    #[msg("uri exceeds 160 bytes")]
    UriTooLong,
    #[msg("treasury account does not match registry.treasury")]
    WrongTreasury,
    #[msg("platform treasury account does not match the program constant")]
    WrongPlatformTreasury,
    #[msg("signer is not the admin")]
    UnauthorizedAdmin,
    #[msg("asset does not match the one recorded for this inscription")]
    WrongAsset,
    #[msg("deposit cannot exceed the price")]
    DepositOverPrice,
    #[msg("register_single needs a registry with max_supply 0")]
    NotASingleRegistry,
    #[msg("SPL currency payment accounts are missing")]
    CurrencyAccountsMissing,
    #[msg("currency mint does not match registry.currency")]
    WrongCurrencyMint,
    #[msg("a currency token account has the wrong mint or owner")]
    WrongCurrencyAccount,
    #[msg("registry account is not the expected pre-currency layout")]
    BadRegistryLayout,
    #[msg("registry is already migrated or has an unexpected size")]
    AlreadyMigratedOrBad,
    #[msg("no phase with this id")]
    UnknownPhase,
    #[msg("the phase has not started or has ended")]
    PhaseNotActive,
    #[msg("the phase has no mints left")]
    PhaseSoldOut,
    #[msg("the phase price is not the price that was reserved")]
    PriceChanged,
    #[msg("this phase needs the wallet's pass account")]
    PassMissing,
    #[msg("the wallet reached its limit for this phase")]
    WalletLimitReached,
    #[msg("a collection can hold at most 8 phases")]
    TooManyPhases,
    #[msg("the last phase cannot be removed")]
    LastPhase,
    #[msg("a token gate needs a minimum amount above zero")]
    BadGate,
    #[msg("the wallet is not on this phase's list")]
    NotOnList,
    #[msg("the accounts this gate needs were not passed")]
    GateAccountsMissing,
    #[msg("the wallet does not meet this phase's gate")]
    GateNotMet,
    #[msg("single registries have no phases")]
    NoPhasesOnSingle,
    #[msg("a phase gate cannot be changed; remove and add a new phase instead")]
    GateImmutable,
    #[msg("this phase does not use a pass")]
    PassNotNeeded,
    #[msg("SOL treasury payment accounts are missing")]
    TreasuryAccountsMissing,
}

#[cfg(test)]
mod tests {
    use super::*;

    // The migration's only real risk: the trailing bitmap (the sold set) must
    // survive the 32-byte currency insertion byte-for-byte.
    #[test]
    fn migrate_preserves_bitmap() {
        let bitmap = [0xA5u8, 0x00, 0xFF]; // ceil(20/8) = 3 bytes, a known pattern
        let mut old = vec![7u8; CURRENCY_CUT]; // disc + fields + frozen (arbitrary)
        old.extend_from_slice(&(bitmap.len() as u32).to_le_bytes());
        old.extend_from_slice(&bitmap);

        let new = registry_insert_currency(&old, CURRENCY_CUT);

        assert_eq!(new.len(), old.len() + 32);
        assert_eq!(&new[..CURRENCY_CUT], &old[..CURRENCY_CUT]); // prefix unchanged
        assert_eq!(&new[CURRENCY_CUT..CURRENCY_CUT + 32], &[0u8; 32]); // currency = SOL
        assert_eq!(
            &new[CURRENCY_CUT + 32..CURRENCY_CUT + 36],
            &(bitmap.len() as u32).to_le_bytes()
        ); // vec_len intact
        assert_eq!(&new[CURRENCY_CUT + 36..], &bitmap[..]); // bitmap byte-identical
    }

    // A real Token Metadata account (Mad Lads #4726, first 440 bytes, mainnet):
    // the hand-written reader must find its verified collection, and nothing
    // for another mint or a cut-off account.
    #[test]
    fn reads_verified_collection_of_real_metadata() {
        let hex = "04153b9908f37c3be270a4701c9fcf2432fd5ab695081f6f304c3733eb7d07476916cc9f219cf7a3f7ce173287f7c0d4c1ebdc6435d03523ec2325667375d84941200000004d6164204c6164732023343732360000000000000000000000000000000000000a0000004d414400000000000000c800000068747470733a2f2f6d61646c6164732e73332e75732d776573742d322e616d617a6f6e6177732e636f6d2f6a736f6e2f343732362e6a736f6e0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a4010102000000435ae4604a546138c2c94932f2b9733e838b4534dcaa86c13859d58d1b8945010100153b9908f37c3be270a4701c9fcf2432fd5ab695081f6f304c3733eb7d0747690164010101fd01040101fcb31b4ff9e6687beb35cb7c5dab19d32d67a68e57624ecbc30fb3ac1c5c085e000001000109";
        let data: Vec<u8> = (0..hex.len() / 2)
            .map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
            .collect();
        let mint = pubkey!("2XzwPYjfmfL9hdVUPtrbbdv5xyPgHSPT4SwsfHebBGQY");
        assert_eq!(
            metadata_verified_collection(&data, &mint),
            Some(pubkey!("J1S9H3QjnRtBbbuD4HjPV6RpRhwuk4zKbxsnCHuTgh9w"))
        );
        assert_eq!(metadata_verified_collection(&data, &Pubkey::default()), None);
        assert_eq!(metadata_verified_collection(&data[..300], &mint), None);
        // unverified collection flag
        let mut unverified = data.clone();
        unverified[401] = 0;
        assert_eq!(metadata_verified_collection(&unverified, &mint), None);
    }

    #[test]
    fn merkle_root_matches_a_two_leaf_tree() {
        let (a, b) = (Pubkey::new_from_array([1; 32]), Pubkey::new_from_array([2; 32]));
        let la = hashv(&[&[0u8], a.as_ref()]).to_bytes();
        let lb = hashv(&[&[0u8], b.as_ref()]).to_bytes();
        let (lo, hi) = if la <= lb { (la, lb) } else { (lb, la) };
        let root = hashv(&[&[1u8], &lo, &hi]).to_bytes();
        assert_eq!(merkle_root(&a, &[lb]), root);
        assert_eq!(merkle_root(&b, &[la]), root);
        assert_ne!(merkle_root(&a, &[la]), root);
    }

    #[test]
    fn phases_account_holds_eight_full_phases() {
        let full = Phases {
            bump: 0,
            registry: Pubkey::default(),
            next_id: 8,
            phases: (0..MAX_PHASES as u8)
                .map(|id| Phase {
                    id,
                    minted: 0,
                    config: PhaseConfig {
                        price: 0,
                        start_at: 0,
                        end_at: 0,
                        max_mints: 0,
                        per_wallet: 0,
                        gate: Gate::Merkle { root: [0; 32], list_sig: [0; 64] },
                    },
                })
                .collect(),
        };
        assert_eq!(8 + full.try_to_vec().unwrap().len(), Phases::LEN);
    }

    // The insertion point must match where a fresh Registry writes currency:
    // right after `frozen`, i.e. BASE_LEN minus the currency field and vec prefix.
    #[test]
    fn cut_matches_initialize_layout() {
        assert_eq!(CURRENCY_CUT, Registry::BASE_LEN - 32 - 4);
    }

    // Build a minimal valid MetadataV1 byte layout with empty strings and no creators.
    fn minimal_metadata_v1(mint: &Pubkey, collection: &Pubkey, verified: bool) -> Vec<u8> {
        let mut d = vec![METADATA_V1_KEY];
        d.extend_from_slice(&[0u8; 32]); // update_authority
        d.extend_from_slice(mint.as_ref());
        d.extend_from_slice(&0u32.to_le_bytes()); // name ""
        d.extend_from_slice(&0u32.to_le_bytes()); // symbol ""
        d.extend_from_slice(&0u32.to_le_bytes()); // uri ""
        d.extend_from_slice(&0u16.to_le_bytes()); // seller_fee_basis_points
        d.push(0); // creators = None
        d.push(0); // primary_sale_happened = false
        d.push(1); // is_mutable = true
        d.push(0); // edition_nonce = None
        d.push(0); // token_standard = None
        d.push(1); // collection = Some
        d.push(u8::from(verified));
        d.extend_from_slice(collection.as_ref());
        d
    }

    #[test]
    fn metadata_reader_rejects_forged_key_wrong_pda_and_bad_tags() {
        let mint = Pubkey::new_from_array([11; 32]);
        let collection = Pubkey::new_from_array([22; 32]);
        let wallet = Pubkey::new_from_array([33; 32]);
        let valid = minimal_metadata_v1(&mint, &collection, true);
        let pda = token_metadata_pda(&mint);

        assert_eq!(metadata_verified_collection(&valid, &mint), Some(collection));
        assert!(verify_token_metadata_nft(
            &pda,
            &TOKEN_METADATA_ID,
            &valid,
            &mint,
            &wallet,
            1,
            &wallet,
            &collection,
        ));

        // Wrong PDA (e.g. an EditionMarkerV2 or unrelated TOKEN_METADATA_ID address) is rejected.
        let wrong_pda = Pubkey::new_from_array([44; 32]);
        assert!(!verify_token_metadata_nft(
            &wrong_pda,
            &TOKEN_METADATA_ID,
            &valid,
            &mint,
            &wallet,
            1,
            &wallet,
            &collection,
        ));

        // Forged EditionMarkerV2 (key = 13) with identical payload bytes is rejected.
        let mut edition_marker = valid.clone();
        edition_marker[0] = 13;
        assert_eq!(metadata_verified_collection(&edition_marker, &mint), None);

        // Invalid Option tag bytes (>= 2) in creators, edition_nonce, or token_standard are rejected.
        // Layout offsets: 65 + 12 (3 empty strings) + 2 (seller_fee) = 79 (creators tag),
        // 80 (primary_sale), 81 (is_mutable), 82 (edition_nonce tag), 83 (token_standard tag).
        for offset in [79usize, 80, 81, 82, 83] {
            let mut bad = valid.clone();
            bad[offset] = 2;
            assert_eq!(metadata_verified_collection(&bad, &mint), None, "offset {offset} must reject tag 2");
        }
    }

    #[test]
    fn core_parsers_require_exact_account_key() {
        let owner = Pubkey::new_from_array([1; 32]);
        let collection = Pubkey::new_from_array([2; 32]);
        let authority = Pubkey::new_from_array([3; 32]);

        let asset = mpl_core::accounts::BaseAssetV1 {
            key: mpl_core::types::Key::AssetV1,
            owner,
            update_authority: UpdateAuthority::Collection(collection),
            name: "a".to_string(),
            uri: "u".to_string(),
            seq: None,
        };
        let mut asset_bytes = borsh::to_vec(&asset).unwrap();
        assert_eq!(parse_core_asset(&asset_bytes).unwrap().owner, owner);

        // Swap the discriminator byte to Key::CollectionV1 (5) and Key::Uninitialized (0).
        asset_bytes[0] = mpl_core::types::Key::CollectionV1 as u8;
        assert_eq!(parse_core_asset(&asset_bytes).unwrap_err(), error!(ErrorCode::GateNotMet));
        asset_bytes[0] = mpl_core::types::Key::Uninitialized as u8;
        assert_eq!(parse_core_asset(&asset_bytes).unwrap_err(), error!(ErrorCode::GateNotMet));

        let col = mpl_core::accounts::BaseCollectionV1 {
            key: mpl_core::types::Key::CollectionV1,
            update_authority: authority,
            name: "c".to_string(),
            uri: "u".to_string(),
            num_minted: 0,
            current_size: 0,
        };
        let mut col_bytes = borsh::to_vec(&col).unwrap();
        assert_eq!(parse_core_collection_authority(&col_bytes).unwrap(), authority);

        // Swap the discriminator byte to Key::AssetV1 (1): must be rejected as a collection.
        col_bytes[0] = mpl_core::types::Key::AssetV1 as u8;
        assert_eq!(
            parse_core_collection_authority(&col_bytes).unwrap_err(),
            error!(ErrorCode::CollectionNotUnderProgramAuthority)
        );
    }

    #[test]
    fn platform_fee_uses_u128_without_overflow() {
        assert_eq!(platform_fee(0), 0);
        assert_eq!(platform_fee(50_000_000), 2_500_000);
        let overflow_boundary = u64::MAX / PLATFORM_FEE_BPS + 1;
        assert_eq!(
            platform_fee(overflow_boundary),
            ((overflow_boundary as u128) * (PLATFORM_FEE_BPS as u128) / 10_000) as u64
        );
        assert_eq!(
            platform_fee(u64::MAX),
            ((u64::MAX as u128) * (PLATFORM_FEE_BPS as u128) / 10_000) as u64
        );
    }

    #[test]
    fn phase_gate_immutable_and_claim_pass_guarded() {
        let open = PhaseConfig {
            price: 100,
            start_at: 100,
            end_at: 200,
            max_mints: 0,
            per_wallet: 0,
            gate: Gate::Open,
        };
        let merkle = PhaseConfig {
            gate: Gate::Merkle { root: [1; 32], list_sig: [2; 64] },
            ..open.clone()
        };
        let merkle_other = PhaseConfig {
            gate: Gate::Merkle { root: [9; 32], list_sig: [2; 64] },
            ..open.clone()
        };
        let token = PhaseConfig {
            gate: Gate::Token { mint: Pubkey::new_from_array([5; 32]), min_amount: 10 },
            ..open.clone()
        };
        let token_higher = PhaseConfig {
            gate: Gate::Token { mint: Pubkey::new_from_array([5; 32]), min_amount: 20 },
            ..open.clone()
        };

        // Updating price/window/limits while keeping the same gate is allowed.
        let mut open_updated = open.clone();
        open_updated.price = 500;
        open_updated.per_wallet = 2;
        assert!(open.check_update(&open_updated).is_ok());

        // Changing gate variant or gate parameters is forbidden.
        assert_eq!(open.check_update(&merkle).unwrap_err(), error!(ErrorCode::GateImmutable));
        assert_eq!(merkle.check_update(&merkle_other).unwrap_err(), error!(ErrorCode::GateImmutable));
        assert_eq!(token.check_update(&token_higher).unwrap_err(), error!(ErrorCode::GateImmutable));

        // Unlimited Gate::Open rejects claim_pass.
        assert_eq!(check_claimable(false, &open, 150).unwrap_err(), error!(ErrorCode::PassNotNeeded));
        // Open with per_wallet > 0 or any gated phase allows claim_pass inside window when not frozen.
        assert!(check_claimable(false, &open_updated, 150).is_ok());
        assert!(check_claimable(false, &merkle, 100).is_ok());
        assert!(check_claimable(false, &merkle, 200).is_ok());
        // Frozen registry rejects claim_pass.
        assert_eq!(check_claimable(true, &merkle, 150).unwrap_err(), error!(ErrorCode::Frozen));
        // Outside [start_at, end_at] rejects claim_pass.
        assert_eq!(check_claimable(false, &merkle, 99).unwrap_err(), error!(ErrorCode::PhaseNotActive));
        assert_eq!(check_claimable(false, &merkle, 201).unwrap_err(), error!(ErrorCode::PhaseNotActive));
        // end_at == 0 means no end time.
        let open_ended = PhaseConfig { end_at: 0, ..merkle };
        assert!(check_claimable(false, &open_ended, i64::MAX).is_ok());
    }
}
