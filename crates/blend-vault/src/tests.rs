use super::*;
use soroban_sdk::testutils::{Address as _, Ledger};

const USD: i128 = 10_000_000;

#[contract]
struct MockFeed;
#[contractimpl]
impl MockFeed {
    pub fn decimals() -> u32 {
        7
    }
    pub fn lastprice(e: Env, _asset: Asset) -> Option<PriceData> {
        Some(PriceData {
            price: USD,
            timestamp: e.ledger().timestamp(),
        })
    }
}

#[contract]
struct MockPool;
#[contractimpl]
impl MockPool {
    pub fn submit(
        e: Env,
        _from: Address,
        _spender: Address,
        _to: Address,
        requests: Vec<Request>,
    ) -> Positions {
        let mut liabilities = Map::new(&e);
        let action = requests.get(0).unwrap().request_type;
        if action == 4 || action == 2 {
            liabilities.set(3, USD);
        }
        Positions {
            liabilities,
            collateral: Map::new(&e),
            supply: Map::new(&e),
        }
    }
}

fn setup(anchor: i128) -> (Env, Address) {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().set_timestamp(100);
    let owner = Address::generate(&e);
    let pool = e.register(MockPool, ());
    let xlm = e
        .register_stellar_asset_contract_v2(owner.clone())
        .address();
    token::StellarAssetClient::new(&e, &xlm).mint(&pool, &(100 * USD));
    let c = Config {
        owner,
        pool,
        xlm,
        usdc: Address::generate(&e),
        feed: e.register(MockFeed, ()),
        anchor,
        expires: 200,
    };
    let id = e.register(Vault, (c,));
    (e, id)
}

#[test]
fn renewal_after_expiry_preserves_price() {
    let (e, id) = setup(USD);
    e.ledger().set_timestamp(200);
    let v = VaultClient::new(&e, &id);
    v.renew(&(200 + DAY));
    assert_eq!(v.reference(), (USD, 200 + DAY));
}

#[test]
fn renewal_requires_owner() {
    let (e, id) = setup(USD);
    e.mock_auths(&[]);
    let v = VaultClient::new(&e, &id);
    assert!(v.try_renew(&300).is_err());
    assert_eq!(v.reference(), (USD, 200));
}

#[test]
fn renewal_rejects_shortening_and_excess_duration() {
    let (e, id) = setup(USD);
    let v = VaultClient::new(&e, &id);
    for expiry in [100, 199, 200, 101 + DAY] {
        assert_eq!(v.try_renew(&expiry), Err(Ok(Error::Invalid)));
    }
}

#[test]
fn renewal_rejects_out_of_band_quote() {
    let (e, id) = setup(USD / 2);
    let v = VaultClient::new(&e, &id);
    assert_eq!(v.try_renew(&300), Err(Ok(Error::Movement)));
    assert_eq!(v.reference(), (USD / 2, 200));
}

#[test]
fn expiry_blocks_borrow_but_allows_repayment_deposit_and_debt_free_exit() {
    let (e, id) = setup(USD);
    let v = VaultClient::new(&e, &id);
    e.ledger().set_timestamp(200);
    assert!(matches!(v.try_execute(&4, &USD), Err(Ok(Error::Expired))));
    v.execute(&2, &USD);
    v.execute(&5, &USD);
    v.execute(&3, &USD);
}

#[test]
fn share_rates_round_debt_up_and_collateral_down() {
    assert_eq!(check_limit(100, 40, SCALE, SCALE, USD, USD), Ok(()));
    assert_eq!(
        check_limit(100, 40, SCALE, SCALE + 1, USD, USD),
        Err(Error::Ltv)
    );
    assert_eq!(
        check_limit(100, 40, SCALE - 1, SCALE, USD, USD),
        Err(Error::Ltv)
    );
    assert_eq!(
        check_limit(i128::MAX, 1, SCALE, SCALE, USD, USD),
        Err(Error::Invalid)
    );
}
