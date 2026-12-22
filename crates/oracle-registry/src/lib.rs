//! Oracle Registry: a multi-source price registry for the firewall.
//!
//! This is the test fixture oracle used by the firewall and by the local and
//! testnet reproductions. It is NOT Reflector and does not read any live market.
//! Each registered source is a separate publisher address with its own id.
//! The firewall reads all sources for an asset in one `get_snapshot` call and
//! applies the aggregation rules itself (see `guard-core`).
//!
//! Failure modes modeled here:
//! * `Maintenance` - admin flips the registry into maintenance; `get_snapshot`
//!   returns `RegistryError::Maintenance`, which the firewall maps to
//!   `OracleUnavailable` (a rejection, not a silent fallback).
//! * `NoObservations` - nothing published for the requested asset.
//! * Per-source staleness / thin liquidity / conflicting values are left in the
//!   snapshot so the firewall can reject them with a specific code.

#![no_std]
#![allow(deprecated)] // env.events().publish: the SDK 30 #[contractevent] migration is noted in docs/LIMITATIONS.md

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, Address,
    Env, Vec,
};

/// Maximum number of registered sources (mirrors guard-core MAX_OBSERVATIONS).
pub const MAX_SOURCES: u32 = 16;

/// Ledger TTL bump targets: threshold ~7 days, extend to ~60 days of ledgers
/// (5 second close time -> 17,280 ledgers/day).
const TTL_THRESHOLD: u32 = 17_280 * 7;
const TTL_EXTEND_TO: u32 = 17_280 * 60;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SourceObservation {
    pub source: u32,
    pub price: i128,
    pub decimals: u32,
    pub timestamp: u64,
    pub liquidity_depth_e7: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Snapshot {
    pub asset: Address,
    pub observations: Vec<SourceObservation>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum RegistryError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    SourceAlreadyRegistered = 3,
    SourceNotRegistered = 4,
    NotPublisher = 5,
    TooManySources = 6,
    InvalidSourceId = 7,
    InvalidPrice = 8,
    InvalidDecimals = 9,
    InvalidTimestamp = 10,
    InvalidLiquidity = 11,
    Maintenance = 12,
    NoObservations = 13,
    InvalidSourceCount = 14,
    PublisherAlreadyRegistered = 15,
}

#[contracttype]
enum DataKey {
    Admin,
    SourceIds,
    Publisher(u32),
    PublisherAddress(Address),
    Maintenance,
    Observation(Address, u32),
}

#[contract]
pub struct OracleRegistry;

#[contractimpl]
impl OracleRegistry {
    pub fn initialize(env: Env, admin: Address) -> Result<(), RegistryError> {
        admin.require_auth();
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(RegistryError::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::SourceIds, &Vec::<u32>::new(&env));
        env.storage().instance().set(&DataKey::Maintenance, &false);
        Self::bump_instance(&env);
        Ok(())
    }

    /// Registers a new source id bound to one publisher address (admin only).
    pub fn register_source(
        env: Env,
        source_id: u32,
        publisher: Address,
    ) -> Result<(), RegistryError> {
        let admin: Address = Self::admin(env.clone());
        admin.require_auth();
        if source_id == 0 {
            return Err(RegistryError::InvalidSourceId);
        }
        if env.storage().instance().has(&DataKey::Publisher(source_id)) {
            return Err(RegistryError::SourceAlreadyRegistered);
        }
        if env
            .storage()
            .instance()
            .has(&DataKey::PublisherAddress(publisher.clone()))
        {
            return Err(RegistryError::PublisherAlreadyRegistered);
        }
        let mut ids: Vec<u32> = env
            .storage()
            .instance()
            .get(&DataKey::SourceIds)
            .unwrap_or_else(|| Vec::new(&env));
        if ids.len() >= MAX_SOURCES {
            return Err(RegistryError::TooManySources);
        }
        ids.push_back(source_id);
        env.storage().instance().set(&DataKey::SourceIds, &ids);
        env.storage()
            .instance()
            .set(&DataKey::Publisher(source_id), &publisher);
        env.storage()
            .instance()
            .set(&DataKey::PublisherAddress(publisher.clone()), &source_id);
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("registry"), symbol_short!("source")),
            (source_id, publisher),
        );
        Ok(())
    }

    /// Publishes an observation. `publisher` must authorize and must be the
    /// address registered for `source_id`; a publisher cannot write under
    /// another source's id.
    #[allow(clippy::too_many_arguments)]
    pub fn publish(
        env: Env,
        publisher: Address,
        source_id: u32,
        asset: Address,
        price: i128,
        decimals: u32,
        timestamp: u64,
        liquidity_depth_e7: i128,
    ) -> Result<(), RegistryError> {
        publisher.require_auth();
        let registered: Address = env
            .storage()
            .instance()
            .get(&DataKey::Publisher(source_id))
            .unwrap_or_else(|| panic_with_error!(&env, RegistryError::SourceNotRegistered));
        if registered != publisher {
            return Err(RegistryError::NotPublisher);
        }
        if price <= 0 {
            return Err(RegistryError::InvalidPrice);
        }
        if decimals > 14 {
            return Err(RegistryError::InvalidDecimals);
        }
        if timestamp == 0 {
            return Err(RegistryError::InvalidTimestamp);
        }
        if liquidity_depth_e7 < 0 {
            return Err(RegistryError::InvalidLiquidity);
        }
        let key = DataKey::Observation(asset.clone(), source_id);
        let observation = SourceObservation {
            source: source_id,
            price,
            decimals,
            timestamp,
            liquidity_depth_e7,
        };
        env.storage().persistent().set(&key, &observation);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("registry"), symbol_short!("publish")),
            (
                source_id,
                asset,
                price,
                decimals,
                timestamp,
                liquidity_depth_e7,
            ),
        );
        Ok(())
    }

    /// Returns the latest observation of every registered source for `asset`.
    /// Fails closed during maintenance and when nothing has been published.
    pub fn get_snapshot(env: Env, asset: Address) -> Result<Snapshot, RegistryError> {
        let _admin = Self::admin(env.clone());
        if Self::is_maintenance(env.clone()) {
            return Err(RegistryError::Maintenance);
        }
        let ids: Vec<u32> = env
            .storage()
            .instance()
            .get(&DataKey::SourceIds)
            .unwrap_or_else(|| Vec::new(&env));
        let mut observations = Vec::new(&env);
        for id in ids.iter() {
            if let Some(obs) = env
                .storage()
                .persistent()
                .get::<_, SourceObservation>(&DataKey::Observation(asset.clone(), id))
            {
                observations.push_back(obs);
            }
        }
        if observations.is_empty() {
            return Err(RegistryError::NoObservations);
        }
        Ok(Snapshot {
            asset,
            observations,
        })
    }

    /// Simulates a temporary oracle outage. Admin only.
    pub fn set_maintenance(env: Env, enabled: bool) -> Result<(), RegistryError> {
        let admin: Address = Self::admin(env.clone());
        admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::Maintenance, &enabled);
        Self::bump_instance(&env);
        env.events()
            .publish((symbol_short!("registry"), symbol_short!("maint")), enabled);
        Ok(())
    }

    pub fn admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(&env, RegistryError::NotInitialized))
    }

    pub fn is_maintenance(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Maintenance)
            .unwrap_or(false)
    }

    pub fn source_ids(env: Env) -> Vec<u32> {
        env.storage()
            .instance()
            .get(&DataKey::SourceIds)
            .unwrap_or_else(|| Vec::new(&env))
    }

    pub fn publisher(env: Env, source_id: u32) -> Option<Address> {
        env.storage().instance().get(&DataKey::Publisher(source_id))
    }

    pub fn last_observation(env: Env, asset: Address, source_id: u32) -> Option<SourceObservation> {
        env.storage()
            .persistent()
            .get(&DataKey::Observation(asset, source_id))
    }

    fn bump_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}
