//! Single-owner, single-pair Blend V2 position on Stellar testnet.
//! No delegated auth or arbitrary calls. Only this contract can act as "from".
#![no_std]
use guard_core::{normalize_price, value_e7_ceil, value_e7_floor};
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, symbol_short, token, vec,
    Address, Env, Map, Symbol, TryFromVal, Val, Vec,
};

#[contracttype]
#[derive(Clone)]
pub enum Asset {
    Other(Symbol),
    Stellar(Address),
}
#[contracttype]
#[derive(Clone)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}
#[contractclient(name = "Feed")]
pub trait Oracle {
    fn decimals(e: Env) -> u32;
    fn lastprice(e: Env, asset: Asset) -> Option<PriceData>;
}

#[contracttype]
#[derive(Clone)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}
#[contracttype]
#[derive(Clone)]
pub struct Positions {
    pub collateral: Map<u32, i128>,
    pub liabilities: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}
#[contractclient(name = "Pool")]
pub trait Blend {
    fn submit(
        e: Env,
        from: Address,
        spender: Address,
        to: Address,
        requests: Vec<Request>,
    ) -> Positions;
    fn get_positions(e: Env, address: Address) -> Positions;
    fn get_reserve(e: Env, asset: Address) -> Map<Symbol, Val>;
}
#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub owner: Address,
    pub pool: Address,
    pub feed: Address,
    pub xlm: Address,
    pub usdc: Address,
    pub anchor: i128,
    pub expires: u64,
}
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    Invalid = 1,
    Missing = 5,
    Stale = 8,
    Future = 9,
    Thin = 10,
    Movement = 12,
    Ltv = 15,
    Expired = 108,
}
#[contracttype]
#[derive(Clone)]
pub struct Quote {
    pub price: i128,
    pub timestamp: u64,
    pub liquidity: i128,
    pub code: u32,
}

#[contract]
pub struct Vault;
fn config(e: &Env) -> Config {
    e.storage()
        .instance()
        .get(&symbol_short!("config"))
        .unwrap()
}
fn quote(e: &Env, c: &Config, ticker: Symbol, anchor: i128, max_age: u64, min_cash: i128) -> Quote {
    let feed = Feed::new(e, &c.feed);
    let mut q = Quote {
        price: 0,
        timestamp: 0,
        liquidity: 0,
        code: Error::Missing as u32,
    };
    let Some(data) = feed.lastprice(&Asset::Other(ticker.clone())) else {
        return q;
    };
    let decimals = feed.decimals();
    let Ok(price) = normalize_price(data.price, decimals) else {
        return q;
    };
    let debt = ticker == symbol_short!("USDC");
    // Round USD debt quotes upward when the feed provides more than seven digits.
    q.price = if debt && decimals > 7 && data.price % 10i128.pow(decimals - 7) != 0 {
        price + 1
    } else {
        price
    };
    q.timestamp = data.timestamp;
    let asset = if debt { &c.usdc } else { &c.xlm };
    q.liquidity = token::Client::new(e, asset).balance(&c.pool);
    let now = e.ledger().timestamp();
    q.code = if ticker != symbol_short!("XLM") && !debt {
        5
    } else if q.timestamp > now {
        9
    } else if q.timestamp == 0 || now - q.timestamp > max_age {
        8
    } else if q.liquidity < min_cash {
        10
    } else if anchor <= 0 || (q.price - anchor).abs() * 10000 > anchor * 1500 {
        12
    } else {
        0
    };
    q
}
fn rate(e: &Env, p: &Pool, asset: &Address, key: Symbol, index: u32) -> i128 {
    let r = p.get_reserve(asset);
    let cfg =
        Map::<Symbol, Val>::try_from_val(e, &r.get(symbol_short!("config")).unwrap()).unwrap();
    assert_eq!(
        u32::try_from_val(e, &cfg.get(symbol_short!("index")).unwrap()).unwrap(),
        index
    );
    assert_eq!(
        u32::try_from_val(e, &cfg.get(symbol_short!("decimals")).unwrap()).unwrap(),
        7
    );
    let data =
        Map::<Symbol, i128>::try_from_val(e, &r.get(symbol_short!("data")).unwrap()).unwrap();
    let v = data.get(key).unwrap();
    assert!(v > 0);
    v
}
fn validate(q: &Quote) -> Result<(), Error> {
    match q.code {
        0 => Ok(()),
        8 => Err(Error::Stale),
        9 => Err(Error::Future),
        10 => Err(Error::Thin),
        12 => Err(Error::Movement),
        _ => Err(Error::Missing),
    }
}
const SCALE: i128 = 1_000_000_000_000;
const DAY: u64 = 86_400;
fn valid_window(e: &Env, expires: u64) -> bool {
    let now = e.ledger().timestamp();
    expires > now && expires - now <= DAY
}

fn check_limit(
    collateral: i128,
    shares: i128,
    b_rate: i128,
    d_rate: i128,
    x: i128,
    u: i128,
) -> Result<(), Error> {
    let supply = collateral.checked_mul(b_rate).ok_or(Error::Invalid)? / SCALE;
    let debt = shares
        .checked_mul(d_rate)
        .and_then(|v| v.checked_add(SCALE - 1))
        .ok_or(Error::Invalid)?
        / SCALE;
    let cv = value_e7_floor(supply, x, 7).map_err(|_| Error::Invalid)?;
    let dv = value_e7_ceil(debt, u, 7).map_err(|_| Error::Invalid)?;
    if dv.checked_mul(5).ok_or(Error::Invalid)? > cv.checked_mul(2).ok_or(Error::Invalid)? {
        return Err(Error::Ltv);
    }
    Ok(())
}
#[contractimpl]
impl Vault {
    pub fn __constructor(e: Env, c: Config) {
        c.owner.require_auth();
        assert!(c.anchor > 0 && valid_window(&e, c.expires) && c.xlm != c.usdc);
        e.storage().instance().set(&symbol_short!("config"), &c);
    }
    pub fn reference(e: Env) -> (i128, u64) {
        let c = config(&e);
        (c.anchor, c.expires)
    }
    /// Extend the fixed anchor only. Renewal cannot ratchet the price.
    pub fn renew(e: Env, expires: u64) -> Result<(), Error> {
        let mut c = config(&e);
        c.owner.require_auth();
        if !valid_window(&e, expires) || expires <= c.expires {
            return Err(Error::Invalid);
        }
        validate(&quote(
            &e,
            &c,
            symbol_short!("XLM"),
            c.anchor,
            900,
            100_0000000,
        ))?;
        c.expires = expires;
        e.storage().instance().set(&symbol_short!("config"), &c);
        e.storage().instance().extend_ttl(17280, 172800);
        Ok(())
    }
    /// Diagnostic only. Never stores a price or authorizes a position change.
    pub fn inspect(e: Env, ticker: Symbol, anchor: i128, max_age: u64, min_cash: i128) -> Quote {
        quote(&e, &config(&e), ticker, anchor, max_age, min_cash)
    }
    pub fn execute(e: Env, action: u32, amount: i128) -> Result<Positions, Error> {
        let c = config(&e);
        c.owner.require_auth();
        if amount <= 0 || !(2..=5).contains(&action) {
            return Err(Error::Invalid);
        }
        let p = Pool::new(&e, &c.pool);
        let me = e.current_contract_address();
        let asset = if action < 4 {
            c.xlm.clone()
        } else {
            c.usdc.clone()
        };
        let req = Request {
            request_type: action,
            address: asset,
            amount,
        };
        // Soroban reverts the entire call tree if the actual post-settlement
        // position (including interest and share rounding) fails this check.
        let pos = p.submit(&me, &c.owner, &c.owner, &vec![&e, req]);
        if action == 3 || action == 4 {
            if pos.liabilities.len() > 1
                || (pos.liabilities.len() == 1 && !pos.liabilities.contains_key(3))
            {
                return Err(Error::Invalid);
            }
            let shares = pos.liabilities.get(3).unwrap_or(0);
            if shares > 0 {
                if c.expires <= e.ledger().timestamp() {
                    return Err(Error::Expired);
                }
                let x = quote(&e, &c, symbol_short!("XLM"), c.anchor, 900, 100_0000000);
                let u = quote(&e, &c, symbol_short!("USDC"), 10_000_000, 900, 100_0000000);
                validate(&x)?;
                validate(&u)?;
                check_limit(
                    pos.collateral.get(0).unwrap_or(0),
                    shares,
                    rate(&e, &p, &c.xlm, symbol_short!("b_rate"), 0),
                    rate(&e, &p, &c.usdc, symbol_short!("d_rate"), 3),
                    x.price,
                    u.price,
                )?;
            }
        }
        e.storage().instance().extend_ttl(17280, 172800);
        Ok(pos)
    }
}

#[cfg(test)]
mod tests;
