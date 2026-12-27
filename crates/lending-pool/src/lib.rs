//! Minimal single-collateral, single-debt-asset lending pool.
//!
//! The pool deliberately contains **no price logic and no risk checks**. It is
//! the "unprotected" execution layer. Every risk-sensitive entry point
//! (`borrow`, `withdraw_collateral`, `liquidate`) requires authorization from
//! the configured `guard` address:
//!
//! * In a protected deployment the guard is the Oracle firewall contract, so
//!   risk operations can only happen when the firewall has approved them.
//! * In the unprotected baseline deployment the guard is the operator account,
//!   which calls the pool directly with no valuation checks (the "before" side
//!   of the benchmark and the incident replay).
//!
//! The pool still enforces basic accounting safety on its own: positive
//! amounts, asset identity of a position, sufficient liquidity, no
//! over-withdrawal, no over-seizure, and checked arithmetic. The firewall
//! cannot make the pool transfer assets it does not have.

#![no_std]
#![allow(deprecated)] // env.events().publish: the SDK 30 #[contractevent] migration is noted in docs/LIMITATIONS.md

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, token,
    Address, Env,
};

const TTL_THRESHOLD: u32 = 17_280 * 7;
const TTL_EXTEND_TO: u32 = 17_280 * 60;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Position {
    pub collateral_asset: Option<Address>,
    pub collateral: i128,
    pub borrow_asset: Option<Address>,
    pub debt: i128,
}

impl Position {
    fn empty() -> Self {
        Position {
            collateral_asset: None,
            collateral: 0,
            borrow_asset: None,
            debt: 0,
        }
    }
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PoolError {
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
    InvalidReviewer = 11,
}

#[contracttype]
enum DataKey {
    Reviewer,
    Admin,
    Guard,
    Liquidity(Address),
    TotalDebt(Address),
    Position(Address),
    ProviderDeposit(Address, Address),
}

#[contract]
pub struct LendingPool;

#[contractimpl]
impl LendingPool {
    /// One-way opt-in. Verify both keys before enabling, as losing either
    /// signer prevents subsequent configuration changes.
    pub fn enable_review(env: Env, reviewer: Address) -> Result<(), PoolError> {
        let admin = Self::admin(env.clone());
        admin.require_auth();
        if admin == reviewer || Self::reviewer(env.clone()).is_some() {
            return Err(PoolError::InvalidReviewer);
        }
        reviewer.require_auth();
        env.storage().instance().set(&DataKey::Reviewer, &reviewer);
        Self::bump_instance(&env);
        env.events().publish((symbol_short!("review"),), reviewer);
        Ok(())
    }

    pub fn reviewer(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Reviewer)
    }

    pub fn initialize(env: Env, admin: Address, guard: Address) -> Result<(), PoolError> {
        admin.require_auth();
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(PoolError::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Guard, &guard);
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("pool"), symbol_short!("init")),
            (admin, guard),
        );
        Ok(())
    }

    /// Admin rotates the guard (e.g. to upgrade the firewall or to pause by
    /// pointing the guard at a cold address).
    pub fn set_guard(env: Env, new_guard: Address) -> Result<(), PoolError> {
        let admin = Self::admin(env.clone());
        admin.require_auth();
        if let Some(reviewer) = Self::reviewer(env.clone()) {
            reviewer.require_auth();
        }
        env.storage().instance().set(&DataKey::Guard, &new_guard);
        Self::bump_instance(&env);
        env.events()
            .publish((symbol_short!("pool"), symbol_short!("guard")), new_guard);
        Ok(())
    }

    // ------------------------------------------------------------------
    // Liquidity providers
    // ------------------------------------------------------------------

    pub fn add_liquidity(
        env: Env,
        provider: Address,
        asset: Address,
        amount: i128,
    ) -> Result<(), PoolError> {
        provider.require_auth();
        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        token::Client::new(&env, &asset).transfer(
            &provider,
            env.current_contract_address(),
            &amount,
        );
        let liq_key = DataKey::Liquidity(asset.clone());
        let new_liq = Self::liquidity(env.clone(), asset.clone())
            .checked_add(amount)
            .ok_or(PoolError::Overflow)?;
        env.storage().persistent().set(&liq_key, &new_liq);
        Self::bump_persistent(&env, &liq_key);
        let dep_key = DataKey::ProviderDeposit(provider.clone(), asset.clone());
        let new_dep = Self::provider_deposit(env.clone(), provider.clone(), asset.clone())
            .checked_add(amount)
            .ok_or(PoolError::Overflow)?;
        env.storage().persistent().set(&dep_key, &new_dep);
        Self::bump_persistent(&env, &dep_key);
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("pool"), symbol_short!("add_liq")),
            (provider, asset, amount),
        );
        Ok(())
    }

    pub fn remove_liquidity(
        env: Env,
        provider: Address,
        asset: Address,
        amount: i128,
    ) -> Result<(), PoolError> {
        provider.require_auth();
        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        let deposit = Self::provider_deposit(env.clone(), provider.clone(), asset.clone());
        if amount > deposit {
            return Err(PoolError::InsufficientDeposit);
        }
        let liq = Self::liquidity(env.clone(), asset.clone());
        if amount > liq {
            return Err(PoolError::InsufficientLiquidity);
        }
        let dep_key = DataKey::ProviderDeposit(provider.clone(), asset.clone());
        env.storage()
            .persistent()
            .set(&dep_key, &(deposit - amount));
        Self::bump_persistent(&env, &dep_key);
        let liq_key = DataKey::Liquidity(asset.clone());
        env.storage().persistent().set(&liq_key, &(liq - amount));
        Self::bump_persistent(&env, &liq_key);
        token::Client::new(&env, &asset).transfer(
            &env.current_contract_address(),
            &provider,
            &amount,
        );
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("pool"), symbol_short!("rem_liq")),
            (provider, asset, amount),
        );
        Ok(())
    }

    // ------------------------------------------------------------------
    // Collateral
    // ------------------------------------------------------------------

    /// Anyone can add collateral to their own position. This is not a risk
    /// operation: adding collateral only makes the position safer.
    pub fn deposit_collateral(
        env: Env,
        user: Address,
        asset: Address,
        amount: i128,
    ) -> Result<(), PoolError> {
        user.require_auth();
        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        let key = DataKey::Position(user.clone());
        let mut pos = Self::position(env.clone(), user.clone());
        match &pos.collateral_asset {
            Some(a) if *a == asset => {}
            Some(_) => return Err(PoolError::PositionAssetMismatch),
            None => pos.collateral_asset = Some(asset.clone()),
        }
        pos.collateral = pos
            .collateral
            .checked_add(amount)
            .ok_or(PoolError::Overflow)?;
        token::Client::new(&env, &asset).transfer(&user, env.current_contract_address(), &amount);
        env.storage().persistent().set(&key, &pos);
        Self::bump_persistent(&env, &key);
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("pool"), symbol_short!("dep_coll")),
            (user, asset, amount),
        );
        Ok(())
    }

    /// Guard-only: the caller must be the configured guard (the firewall in a
    /// protected deployment). The firewall has already checked that the
    /// remaining position stays above the liquidation threshold.
    pub fn withdraw_collateral(
        env: Env,
        user: Address,
        asset: Address,
        amount: i128,
    ) -> Result<(), PoolError> {
        Self::require_guard(&env);
        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        let key = DataKey::Position(user.clone());
        let mut pos = Self::position(env.clone(), user.clone());
        match &pos.collateral_asset {
            Some(a) if *a == asset => {}
            _ => return Err(PoolError::PositionAssetMismatch),
        }
        if amount > pos.collateral {
            return Err(PoolError::InsufficientCollateral);
        }
        pos.collateral -= amount;
        if pos.collateral == 0 {
            pos.collateral_asset = None;
        }
        token::Client::new(&env, &asset).transfer(&env.current_contract_address(), &user, &amount);
        env.storage().persistent().set(&key, &pos);
        Self::bump_persistent(&env, &key);
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("pool"), symbol_short!("wd_coll")),
            (user, asset, amount),
        );
        Ok(())
    }

    // ------------------------------------------------------------------
    // Borrow / repay
    // ------------------------------------------------------------------

    /// Guard-only borrow. The pool checks accounting constraints only; it has
    /// no idea what the collateral is worth. That is the firewall's job.
    pub fn borrow(
        env: Env,
        user: Address,
        collateral_asset: Address,
        borrow_asset: Address,
        amount: i128,
    ) -> Result<(), PoolError> {
        Self::require_guard(&env);
        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        let pos_key = DataKey::Position(user.clone());
        let mut pos = Self::position(env.clone(), user.clone());
        match &pos.collateral_asset {
            Some(a) if *a == collateral_asset => {}
            _ => return Err(PoolError::PositionAssetMismatch),
        }
        if pos.collateral <= 0 {
            return Err(PoolError::InsufficientCollateral);
        }
        match &pos.borrow_asset {
            Some(a) if *a == borrow_asset => {}
            Some(_) => return Err(PoolError::PositionAssetMismatch),
            None => pos.borrow_asset = Some(borrow_asset.clone()),
        }
        let liq_key = DataKey::Liquidity(borrow_asset.clone());
        let liq = Self::liquidity(env.clone(), borrow_asset.clone());
        if amount > liq {
            return Err(PoolError::InsufficientLiquidity);
        }
        pos.debt = pos.debt.checked_add(amount).ok_or(PoolError::Overflow)?;
        let debt_key = DataKey::TotalDebt(borrow_asset.clone());
        let new_total_debt = Self::total_debt(env.clone(), borrow_asset.clone())
            .checked_add(amount)
            .ok_or(PoolError::Overflow)?;

        token::Client::new(&env, &borrow_asset).transfer(
            &env.current_contract_address(),
            &user,
            &amount,
        );
        env.storage().persistent().set(&liq_key, &(liq - amount));
        Self::bump_persistent(&env, &liq_key);
        env.storage().persistent().set(&debt_key, &new_total_debt);
        Self::bump_persistent(&env, &debt_key);
        env.storage().persistent().set(&pos_key, &pos);
        Self::bump_persistent(&env, &pos_key);
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("pool"), symbol_short!("borrow")),
            (user, collateral_asset, borrow_asset, amount),
        );
        Ok(())
    }

    /// Direct repayment is always allowed: it reduces debt and cannot harm the
    /// pool, so it needs no guard approval and no oracle read.
    pub fn repay(
        env: Env,
        user: Address,
        borrow_asset: Address,
        amount: i128,
    ) -> Result<i128, PoolError> {
        user.require_auth();
        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        let pos_key = DataKey::Position(user.clone());
        let mut pos = Self::position(env.clone(), user.clone());
        match &pos.borrow_asset {
            Some(a) if *a == borrow_asset && pos.debt > 0 => {}
            _ => return Err(PoolError::InsufficientDebt),
        }
        let paid = if amount < pos.debt { amount } else { pos.debt };
        pos.debt -= paid;
        if pos.debt == 0 {
            pos.borrow_asset = None;
        }
        if pos.collateral == 0 {
            pos.collateral_asset = None;
        }
        let debt_key = DataKey::TotalDebt(borrow_asset.clone());
        let new_total_debt = Self::total_debt(env.clone(), borrow_asset.clone()) - paid;
        let liq_key = DataKey::Liquidity(borrow_asset.clone());
        let new_liq = Self::liquidity(env.clone(), borrow_asset.clone())
            .checked_add(paid)
            .ok_or(PoolError::Overflow)?;
        token::Client::new(&env, &borrow_asset).transfer(
            &user,
            env.current_contract_address(),
            &paid,
        );
        env.storage().persistent().set(&debt_key, &new_total_debt);
        Self::bump_persistent(&env, &debt_key);
        env.storage().persistent().set(&liq_key, &new_liq);
        Self::bump_persistent(&env, &liq_key);
        env.storage().persistent().set(&pos_key, &pos);
        Self::bump_persistent(&env, &pos_key);
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("pool"), symbol_short!("repay")),
            (user, borrow_asset, paid),
        );
        Ok(paid)
    }

    // ------------------------------------------------------------------
    // Liquidation
    // ------------------------------------------------------------------

    /// Guard-only liquidation. The firewall has already checked oracle health,
    /// that the position is below its liquidation threshold, and computed the
    /// seize amount. The pool independently enforces the accounting limits.
    /// `liquidator` authorizes the repayment transfer out of their account.
    pub fn liquidate(
        env: Env,
        liquidator: Address,
        user: Address,
        repay_asset: Address,
        repay_amount: i128,
        collateral_asset: Address,
        seize_amount: i128,
    ) -> Result<(), PoolError> {
        Self::require_guard(&env);
        liquidator.require_auth();
        if repay_amount <= 0 || seize_amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        let pos_key = DataKey::Position(user.clone());
        let mut pos = Self::position(env.clone(), user.clone());
        match &pos.borrow_asset {
            Some(a) if *a == repay_asset && pos.debt > 0 => {}
            _ => return Err(PoolError::PositionAssetMismatch),
        }
        match &pos.collateral_asset {
            Some(a) if *a == collateral_asset => {}
            _ => return Err(PoolError::PositionAssetMismatch),
        }
        if repay_amount > pos.debt {
            return Err(PoolError::InsufficientDebt);
        }
        if seize_amount > pos.collateral {
            return Err(PoolError::SeizeTooLarge);
        }

        pos.debt -= repay_amount;
        if pos.debt == 0 {
            pos.borrow_asset = None;
        }
        pos.collateral -= seize_amount;
        if pos.collateral == 0 {
            pos.collateral_asset = None;
        }

        let debt_key = DataKey::TotalDebt(repay_asset.clone());
        let new_total_debt = Self::total_debt(env.clone(), repay_asset.clone()) - repay_amount;
        let liq_key = DataKey::Liquidity(repay_asset.clone());
        let new_liq = Self::liquidity(env.clone(), repay_asset.clone())
            .checked_add(repay_amount)
            .ok_or(PoolError::Overflow)?;

        token::Client::new(&env, &repay_asset).transfer(
            &liquidator,
            env.current_contract_address(),
            &repay_amount,
        );
        token::Client::new(&env, &collateral_asset).transfer(
            &env.current_contract_address(),
            &liquidator,
            &seize_amount,
        );

        env.storage().persistent().set(&debt_key, &new_total_debt);
        Self::bump_persistent(&env, &debt_key);
        env.storage().persistent().set(&liq_key, &new_liq);
        Self::bump_persistent(&env, &liq_key);
        env.storage().persistent().set(&pos_key, &pos);
        Self::bump_persistent(&env, &pos_key);
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("pool"), symbol_short!("liquidate")),
            (
                liquidator,
                user,
                repay_asset,
                repay_amount,
                collateral_asset,
                seize_amount,
            ),
        );
        Ok(())
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    pub fn admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(&env, PoolError::NotInitialized))
    }

    pub fn guard(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Guard)
            .unwrap_or_else(|| panic_with_error!(&env, PoolError::NotInitialized))
    }

    pub fn position(env: Env, user: Address) -> Position {
        env.storage()
            .persistent()
            .get(&DataKey::Position(user))
            .unwrap_or_else(Position::empty)
    }

    pub fn liquidity(env: Env, asset: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Liquidity(asset))
            .unwrap_or(0)
    }

    pub fn total_debt(env: Env, asset: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::TotalDebt(asset))
            .unwrap_or(0)
    }

    pub fn provider_deposit(env: Env, provider: Address, asset: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::ProviderDeposit(provider, asset))
            .unwrap_or(0)
    }

    /// Live token balance held by the pool (for accounting invariant checks).
    pub fn pool_balance(env: Env, asset: Address) -> i128 {
        token::Client::new(&env, &asset).balance(&env.current_contract_address())
    }

    fn require_guard(env: &Env) {
        let guard: Address = env
            .storage()
            .instance()
            .get(&DataKey::Guard)
            .unwrap_or_else(|| panic_with_error!(env, PoolError::NotInitialized));
        guard.require_auth();
    }

    fn bump_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn bump_persistent(env: &Env, key: &DataKey) {
        env.storage()
            .persistent()
            .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}
