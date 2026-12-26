//! Shared integration-test harness for the Oracle firewall workspace tests.
//!
//! Deploys the real contracts natively in the Soroban test environment:
//! oracle registry, firewall, a protected pool (guard = firewall) and an
//! unprotected baseline pool (guard = operator), plus three Stellar Asset
//! Contracts used as test collateral/debt tokens.
//!
//! Also defines two deliberately misbehaving oracle contracts used in
//! adversarial tests: `MockOracle` (configurable error / snapshot modes) and
//! `MalformedOracle` (returns the wrong XDR type).

#![allow(dead_code)]

use lending_pool::{LendingPool, LendingPoolClient};
use oracle_firewall::{AssetPolicy, OracleFirewall, OracleFirewallClient};
use oracle_registry::{
    OracleRegistry, OracleRegistryClient, RegistryError, Snapshot, SourceObservation,
};
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short,
    testutils::{Address as _, Events, Ledger as _},
    token::{self, StellarAssetClient, TokenClient},
    Address, Env, Symbol, TryFromVal, Val, Vec,
};

/// Base ledger timestamp for tests: 2026-02-22 00:20:00 UTC (unix
/// 1771719600), the timestamp of the last price observation in the public
/// YieldBlox incident trace.
pub const T0: u64 = 1_771_719_600;
/// Raw units of one whole token for 7-decimal test assets.
pub const ONE: i128 = 10_000_000;

/// XLM price from the public incident trace: $0.1609348 (e7).
pub const XLM_PRICE_E7: i128 = 1_609_348;
/// USDC price (e7).
pub const USDC_PRICE_E7: i128 = 10_000_000;
/// USTRY pre-attack price as reported (inflated source's previous quote):
/// $1.0574264 in e7 after truncating 105742642288368 from 14 decimals.
pub const USTRY_PRICE_E7: i128 = 10_574_264;
/// USTRY manipulated price from the incident trace: $106.7372830 in e7 after
/// truncating 10673728301028137 from 14 decimals.
pub const USTRY_INFLATED_E7: i128 = 1_067_372_830;

/// USTRY price observations quoted verbatim by the public incident postmortem
/// (Reflector raw values, 14 decimals), in chronological order.
pub const TRACE_USTRY_RAW_14: [i128; 4] = [
    105_742_642_288_368,    // 10574264.2288368 -> $1.0574264 (e7, truncated)
    105_742_379_403_813,    // 10574237.9403813 -> $1.0574237
    10_673_728_301_028_137, // 106737283.01028137 -> $106.7372830
    10_673_728_301_028_137,
];
/// Timestamps of the same trace observations (unix seconds).
pub const TRACE_USTRY_TS: [u64; 4] = [1_771_718_700, 1_771_719_000, 1_771_719_300, 1_771_719_600];

/// Reported market depth of the XLM and USDC sources: $100,000 (e7).
pub const DEPTH: i128 = 1_000_000_000_000;
/// Reported market depth of the thin USTRY sources: $25,000 (e7).
pub const THIN_DEPTH: i128 = 250_000_000_000;
/// Minimum depth policy floor: $10,000 (e7).
pub const MIN_DEPTH: i128 = 100_000_000_000;
/// Default per-asset pool-wide debt cap for borrow assets: $1B (e7).
pub const DEBT_CAP_E7: i128 = 10_000_000_000_000_000;

pub fn e7(tokens: i128) -> i128 {
    tokens * ONE
}

/// Policy for a collateral-only asset: 70% max LTV, 80% liquidation threshold,
/// 5% liquidation bonus, 25% circuit breaker, 3 sources, 60 s staleness,
/// 5% spread/deviation caps, 7 decimals.
pub fn collateral_policy() -> AssetPolicy {
    AssetPolicy {
        collateral_enabled: true,
        borrow_enabled: false,
        min_sources: 3,
        max_staleness_secs: 60,
        max_spread_bps: 500,
        max_deviation_bps: 500,
        min_liquidity_depth_e7: MIN_DEPTH,
        max_price_change_bps: 2_500,
        asset_decimals: 7,
        max_ltv_bps: 7_000,
        liquidation_threshold_bps: 8_000,
        liquidation_bonus_bps: 500,
        max_total_debt_e7: 0,
    }
}

/// Policy for a borrow-only asset with the given pool-wide debt cap (e7).
pub fn borrow_policy(max_total_debt_e7: i128) -> AssetPolicy {
    AssetPolicy {
        collateral_enabled: false,
        borrow_enabled: true,
        min_sources: 3,
        max_staleness_secs: 60,
        max_spread_bps: 500,
        max_deviation_bps: 500,
        min_liquidity_depth_e7: MIN_DEPTH,
        max_price_change_bps: 2_500,
        asset_decimals: 7,
        max_ltv_bps: 0,
        liquidation_threshold_bps: 0,
        liquidation_bonus_bps: 0,
        max_total_debt_e7,
    }
}

pub struct Setup {
    pub env: Env,
    pub admin: Address,
    /// Guard of the unprotected baseline pool.
    pub operator: Address,
    pub user: Address,
    pub lp: Address,
    pub attacker: Address,
    pub liquidator: Address,
    pub publisher: [Address; 3],
    pub registry: Address,
    pub firewall: Address,
    /// Protected pool: its guard is the firewall contract.
    pub pool: Address,
    /// Unprotected baseline pool: its guard is `operator`.
    pub baseline: Address,
    pub xlm: Address,
    pub usdc: Address,
    pub ustry: Address,
}

impl Setup {
    pub fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|l| {
            l.timestamp = T0;
            l.sequence_number = 1_000;
        });

        let admin = Address::generate(&env);
        let operator = Address::generate(&env);
        let user = Address::generate(&env);
        let lp = Address::generate(&env);
        let attacker = Address::generate(&env);
        let liquidator = Address::generate(&env);
        let publisher = [
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
        ];

        // Contracts
        let registry = env.register(OracleRegistry, ());
        let firewall = env.register(OracleFirewall, ());
        let pool = env.register(LendingPool, ());
        let baseline = env.register(LendingPool, ());

        let reg = OracleRegistryClient::new(&env, &registry);
        reg.initialize(&admin);
        for (i, p) in publisher.iter().enumerate() {
            reg.register_source(&((i + 1) as u32), p);
        }

        let fw = OracleFirewallClient::new(&env, &firewall);
        fw.initialize(&admin, &registry);

        LendingPoolClient::new(&env, &pool).initialize(&admin, &firewall);
        LendingPoolClient::new(&env, &baseline).initialize(&admin, &operator);

        // Test assets: three SACs with the standard 7 decimals.
        let xlm = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let usdc = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let ustry = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();

        let st = Setup {
            env,
            admin,
            operator,
            user,
            lp,
            attacker,
            liquidator,
            publisher,
            registry,
            firewall,
            pool,
            baseline,
            xlm,
            usdc,
            ustry,
        };

        // Policies
        st.fw().set_policy(&st.xlm, &collateral_policy());
        st.fw().set_policy(&st.ustry, &collateral_policy());
        st.fw().set_policy(&st.usdc, &borrow_policy(DEBT_CAP_E7));

        // Funding
        st.mint(&st.usdc, &st.lp, e7(10_000_000));
        st.mint(&st.xlm, &st.lp, e7(5_000_000));
        st.mint(&st.ustry, &st.lp, e7(1_000_000));
        st.mint(&st.xlm, &st.user, e7(10_000));
        st.mint(&st.usdc, &st.user, e7(10_000));
        st.mint(&st.xlm, &st.attacker, e7(100));
        st.mint(&st.ustry, &st.attacker, e7(100_000));
        st.mint(&st.usdc, &st.liquidator, e7(1_000_000));

        // Seed both pools with deep borrow-side liquidity.
        st.pool().add_liquidity(&st.lp, &st.usdc, &e7(2_000_000));
        st.pool().add_liquidity(&st.lp, &st.xlm, &e7(2_000_000));
        st.base().add_liquidity(&st.lp, &st.usdc, &e7(2_000_000));
        st.base().add_liquidity(&st.lp, &st.xlm, &e7(2_000_000));

        st
    }

    pub fn fw(&self) -> OracleFirewallClient<'_> {
        OracleFirewallClient::new(&self.env, &self.firewall)
    }
    pub fn reg(&self) -> OracleRegistryClient<'_> {
        OracleRegistryClient::new(&self.env, &self.registry)
    }
    pub fn pool(&self) -> LendingPoolClient<'_> {
        LendingPoolClient::new(&self.env, &self.pool)
    }
    pub fn base(&self) -> LendingPoolClient<'_> {
        LendingPoolClient::new(&self.env, &self.baseline)
    }
    pub fn tok(&self, asset: &Address) -> TokenClient<'_> {
        token::Client::new(&self.env, asset)
    }
    pub fn bal(&self, asset: &Address, who: &Address) -> i128 {
        self.tok(asset).balance(who)
    }
    pub fn mint(&self, asset: &Address, to: &Address, amount: i128) {
        StellarAssetClient::new(&self.env, asset).mint(to, &amount);
    }
    pub fn set_time(&self, ts: u64) {
        self.env.ledger().with_mut(|l| l.timestamp = ts);
    }
    pub fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    /// Publishes one source's raw observation for `asset`.
    pub fn publish(
        &self,
        source_id: u32,
        asset: &Address,
        raw_price: i128,
        decimals: u32,
        ts: u64,
        depth: i128,
    ) {
        let p = &self.publisher[(source_id - 1) as usize];
        self.reg()
            .publish(p, &source_id, asset, &raw_price, &decimals, &ts, &depth);
    }

    /// Publishes the same raw price from all three sources.
    pub fn publish_all_raw(
        &self,
        asset: &Address,
        raw_price: i128,
        decimals: u32,
        ts: u64,
        depth: i128,
    ) {
        for s in 1..=3 {
            self.publish(s, asset, raw_price, decimals, ts, depth);
        }
    }

    /// Publishes a price expressed in whole e7 units (7-decimal raw == e7) from
    /// all three sources.
    pub fn publish_all_e7(&self, asset: &Address, price_e7: i128, ts: u64) {
        self.publish_all_raw(asset, price_e7, 7, ts, DEPTH);
    }

    /// Publishes three different quotes (e7) from the three sources.
    pub fn publish_quotes(&self, asset: &Address, prices_e7: [i128; 3], ts: u64, depth: i128) {
        for (i, price) in prices_e7.iter().enumerate() {
            self.publish((i + 1) as u32, asset, *price, 7, ts, depth);
        }
    }

    /// Publishes a e7 price using a specific decimal scale for the raw price.
    /// `price_e7` must be exactly representable at `decimals` (>= 7).
    pub fn publish_scaled(
        &self,
        source_id: u32,
        asset: &Address,
        price_e7: i128,
        decimals: u32,
        ts: u64,
    ) {
        assert!(decimals >= 7, "test helper only scales up from e7");
        let raw = price_e7 * 10i128.pow(decimals - 7);
        self.publish(source_id, asset, raw, decimals, ts, DEPTH);
    }

    /// Fresh honest prices for XLM and USDC at the current ledger time.
    pub fn publish_honest_majors(&self) {
        let t = self.now();
        self.publish_all_e7(&self.xlm, XLM_PRICE_E7, t);
        self.publish_all_e7(&self.usdc, USDC_PRICE_E7, t);
    }

    /// Mints USTRY to `who` (test helper for incident scenarios).
    pub fn fund_ustry(&self, who: &Address, whole: i128) {
        self.mint(&self.ustry, who, e7(whole));
    }
}

// ---------------------------------------------------------------------------
// Event helpers
// ---------------------------------------------------------------------------

/// Decodes the events emitted by `contract` in this test invocation into
/// `(topics, data)` pairs of Soroban values. SDK 30 returns contract events as
/// XDR records, so each `ScVal` is converted back into a `Val` here.
pub fn event_tuples_for(env: &Env, contract: &Address) -> Vec<(Vec<Val>, Val)> {
    use soroban_sdk::xdr::ContractEventBody;
    let mut out = Vec::new(env);
    let events = env.events().all().filter_by_contract(contract);
    for e in events.events() {
        let ContractEventBody::V0(v0) = &e.body;
        let mut topics = Vec::new(env);
        for t in v0.topics.iter() {
            if let Ok(v) = Val::try_from_val(env, t) {
                topics.push_back(v);
            }
        }
        let data = Val::try_from_val(env, &v0.data)
            .unwrap_or_else(|_| soroban_sdk::IntoVal::into_val(&(), env));
        out.push_back((topics, data));
    }
    out
}

/// Returns the (topic0, topic1) symbol pairs of all events emitted by `contract`.
pub fn topics_of(env: &Env, contract: &Address) -> Vec<(Symbol, Symbol)> {
    let mut out = Vec::new(env);
    for (topics, _data) in event_tuples_for(env, contract).iter() {
        if topics.len() >= 2 {
            let a = Symbol::try_from_val(env, &topics.get(0).unwrap());
            let b = Symbol::try_from_val(env, &topics.get(1).unwrap());
            if let (Ok(a), Ok(b)) = (a, b) {
                out.push_back((a, b));
            }
        }
    }
    out
}

pub fn count_topic(env: &Env, contract: &Address, a: Symbol, b: Symbol) -> u32 {
    let mut n = 0;
    for (topics, _data) in event_tuples_for(env, contract).iter() {
        if topics.len() >= 2 {
            let x = Symbol::try_from_val(env, &topics.get(0).unwrap());
            let y = Symbol::try_from_val(env, &topics.get(1).unwrap());
            if let (Ok(x), Ok(y)) = (x, y) {
                if x == a && y == b {
                    n += 1;
                }
            }
        }
    }
    n
}

/// Rejection codes carried by `("fw", "rejected")` events, in order.
pub fn rejected_codes(env: &Env, firewall: &Address) -> Vec<u32> {
    let mut out = Vec::new(env);
    for (topics, data) in event_tuples_for(env, firewall).iter() {
        if topics.len() >= 2 {
            let x = Symbol::try_from_val(env, &topics.get(0).unwrap());
            let y = Symbol::try_from_val(env, &topics.get(1).unwrap());
            if let (Ok(x), Ok(y)) = (x, y) {
                if x == symbol_short!("fw") && y == symbol_short!("rejected") {
                    if let Ok(t) = <(Address, Address, Address, u32, u32)>::try_from_val(env, &data)
                    {
                        out.push_back(t.3);
                    }
                }
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Adversarial oracle mocks (test only)
// ---------------------------------------------------------------------------

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum UnknownOracleError {
    Unknown = 99,
}

#[contracttype]
enum MockKey {
    Mode,
    Other,
    Price,
    Decimals,
    Timestamp,
    Depth,
    Count,
}

fn obs_vec(
    env: &Env,
    count: u32,
    price: i128,
    decimals: u32,
    timestamp: u64,
    depth: i128,
) -> Vec<SourceObservation> {
    let mut v = Vec::new(env);
    let mut i = 0;
    while i < count {
        v.push_back(SourceObservation {
            source: i + 1,
            price,
            decimals,
            timestamp,
            liquidity_depth_e7: depth,
        });
        i += 1;
    }
    v
}

/// Configurable misbehaving oracle implementing the same `get_snapshot` ABI.
///
/// Modes: 0 NoObservations error, 1 Maintenance error, 2 unknown contract
/// error code 99, 3 panic/abort, 4 snapshot for a different asset, 5/6/7 a
/// snapshot with the configured (count, price, decimals, timestamp, depth),
/// 8 empty observations list, 9 repeated source, 10 zero source.
#[contract]
pub struct MockOracle;

#[contractimpl]
impl MockOracle {
    #[allow(clippy::too_many_arguments)]
    pub fn configure(
        env: Env,
        mode: u32,
        other: Address,
        price: i128,
        decimals: u32,
        timestamp: u64,
        depth: i128,
        count: u32,
    ) {
        env.storage().instance().set(&MockKey::Mode, &mode);
        env.storage().instance().set(&MockKey::Other, &other);
        env.storage().instance().set(&MockKey::Price, &price);
        env.storage().instance().set(&MockKey::Decimals, &decimals);
        env.storage()
            .instance()
            .set(&MockKey::Timestamp, &timestamp);
        env.storage().instance().set(&MockKey::Depth, &depth);
        env.storage().instance().set(&MockKey::Count, &count);
    }

    pub fn get_snapshot(env: Env, asset: Address) -> Result<Snapshot, RegistryError> {
        let mode: u32 = env.storage().instance().get(&MockKey::Mode).unwrap_or(0);
        let other: Address = env
            .storage()
            .instance()
            .get(&MockKey::Other)
            .unwrap_or_else(|| asset.clone());
        let price: i128 = env.storage().instance().get(&MockKey::Price).unwrap_or(0);
        let decimals: u32 = env
            .storage()
            .instance()
            .get(&MockKey::Decimals)
            .unwrap_or(0);
        let timestamp: u64 = env
            .storage()
            .instance()
            .get(&MockKey::Timestamp)
            .unwrap_or(0);
        let depth: i128 = env.storage().instance().get(&MockKey::Depth).unwrap_or(0);
        let count: u32 = env.storage().instance().get(&MockKey::Count).unwrap_or(0);
        match mode {
            0 => Err(RegistryError::NoObservations),
            1 => Err(RegistryError::Maintenance),
            2 => panic_with_error!(&env, UnknownOracleError::Unknown),
            3 => panic!("mock oracle aborted"),
            4 => Ok(Snapshot {
                asset: other,
                observations: obs_vec(&env, count, price, decimals, timestamp, depth),
            }),
            5..=7 => Ok(Snapshot {
                asset,
                observations: obs_vec(&env, count, price, decimals, timestamp, depth),
            }),
            9 | 10 => {
                let mut observations = obs_vec(&env, count, price, decimals, timestamp, depth);
                let mut replacement = observations.get(0).unwrap();
                if mode == 10 {
                    replacement.source = 0;
                }
                observations.set(1, replacement);
                Ok(Snapshot {
                    asset,
                    observations,
                })
            }
            8 => Ok(Snapshot {
                asset,
                observations: Vec::new(&env),
            }),
            _ => Err(RegistryError::NoObservations),
        }
    }
}

/// Oracle whose `get_snapshot` returns the wrong XDR type (u32 instead of a
/// Snapshot struct). The firewall must fail closed with InvalidOracleResponse.
#[contract]
pub struct MalformedOracle;

#[contractimpl]
impl MalformedOracle {
    pub fn get_snapshot(env: Env, _asset: Address) -> u32 {
        let _ = env;
        7
    }
}
