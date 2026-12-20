//! Typed cross-contract clients for the oracle registry and the lending pool.
//!
//! The firewall invokes the other two contracts by address, so its WASM must
//! not link their contract code (that would export duplicate contract entry
//! points). These traits mirror the on-chain ABI: method names, argument
//! types, `#[contracttype]` field names and `#[contracterror]` code numbers.
//! The integration tests assert the mirrors stay in sync with the real
//! contracts by calling both through these clients.

use soroban_sdk::{
    contractclient, contracterror, contracttype, Address, Env, Vec,
};

// ---------------------------------------------------------------------------
// Oracle registry ABI
// ---------------------------------------------------------------------------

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

/// Mirror of `oracle_registry::RegistryError` (same numeric codes).
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum RegistryClientError {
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
}

#[allow(dead_code)]
#[contractclient(name = "OracleRegistryClient")]
pub trait OracleRegistryApi {
    fn get_snapshot(env: Env, asset: Address) -> Result<Snapshot, RegistryClientError>;
}

// ---------------------------------------------------------------------------
// Lending pool ABI
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolPosition {
    pub collateral_asset: Option<Address>,
    pub collateral: i128,
    pub borrow_asset: Option<Address>,
    pub debt: i128,
}

/// Mirror of `lending_pool::PoolError` (same numeric codes).
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PoolClientError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    InvalidAmount = 3,
    PositionAssetMismatch = 4,
    InsufficientLiquidity = 5,
    InsufficientCollateral = 6,
    InsufficientDeposit = 7,
    InsufficientDebt = 8,
    SeizeTooLarge = 9,
    Overflow = 10,
}

#[allow(dead_code)]
#[contractclient(name = "LendingPoolClient")]
pub trait LendingPoolApi {
    fn position(env: Env, user: Address) -> PoolPosition;
    fn total_debt(env: Env, asset: Address) -> i128;
    fn deposit_collateral(
        env: Env,
        user: Address,
        asset: Address,
        amount: i128,
    ) -> Result<(), PoolClientError>;
    fn withdraw_collateral(
        env: Env,
        user: Address,
        asset: Address,
        amount: i128,
    ) -> Result<(), PoolClientError>;
    fn borrow(
        env: Env,
        user: Address,
        collateral_asset: Address,
        borrow_asset: Address,
        amount: i128,
    ) -> Result<(), PoolClientError>;
    fn liquidate(
        env: Env,
        liquidator: Address,
        user: Address,
        repay_asset: Address,
        repay_amount: i128,
        collateral_asset: Address,
        seize_amount: i128,
    ) -> Result<(), PoolClientError>;
}
