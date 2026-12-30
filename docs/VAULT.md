# Renewable Blend vault

The recorded 27 December vault has a fixed expiry and no upgrade entry point. Its upload hash starts with `bf7ac3a7`. The original workstation binary matches that upload. A direct Cargo rebuild of the earlier source produced a different binary. The exact historical build process remains unconfirmed. Keep its receipts separate from new builds.

## Build and verify

Run from the repository root with Rust 1.100.1, Node 24 and the committed lockfiles. On PowerShell use the following commands.

```powershell
rustup target add wasm32v1-none
$env:STELLAR_CLI_VERSION='30.1.0'
cargo rustc --locked -p blend-vault --target wasm32v1-none --release --crate-type cdylib
Get-FileHash target/wasm32v1-none/release/blend_vault.wasm
Get-Content evidence/renewal/vault.sha256
cargo test --locked -p blend-vault
npm ci --prefix tools --ignore-scripts
node tools/check-testnet-review.js
```

This records the raw Cargo artifact before any CLI optimization. Changing the toolchain, feature set or postprocessing can affect the hash. The deployment tool checks both the input file and the upload result against the recorded digest. CI builds all four contracts and checks the new vault hash.

## Judge workflow

Follow [Run it yourself](../README.md#run-it-yourself) in a fresh clone with Node 24. The judge CLI verifies the bundled WASM against the release digest, deploys it with a new owner, and verifies the on-chain bytes. CI compares the bundled file to a fresh Rust build. The judge CLI uses the public Stellar testnet RPC, Horizon, Friendbot, Reflector and the Blend test pool. A testnet reset, rate limits, unavailable liquidity or an out-of-date feed can interrupt a run. No project server is involved.

The demo uses your own account and one XLM/USDC position. It does not change the operator's position, key or evidence. The first reference comes from Reflector. Its 23-hour starting window leaves room to try a renewal immediately. A renewal checks the same fixed price and may be refused. If the reference expires, try `node tools/judge.js renew` before resuming. The demo leaves the loan open and has no automatic repayment.

Each name selects a separate folder under `scratch/judge/`. The default name is `default`. Back up the owner key privately before moving or deleting the clone. Never publish it or use it on mainnet. The public transaction hashes are in `receipts.json`. If interrupted, run the same command with the same name. The CLI checks the pending hash before continuing. An unresolved transaction outside RPC history requires manual verification. Do not erase the journal to force a retry. For an independent demo choose a new name.

## Operator testnet operations

The committed journal belongs to the 30 December testnet deployment. Anyone can run `node tools/check-renewal.js --live` without signing. Only the existing operator can resume the recorded deployment. Do not replace the journal or generate a different key for that position.

The following commands submit public testnet transactions. Each uses the dedicated owner in `testnet-keys/renewal.secret` and a separate journal at `evidence/renewal/blend.json`. Keep the owner file private. Check the journal before retrying after a network interruption.

* `node tools/blend-testnet.js --deploy` creates a new test account and trustline, uploads the vault and deploys it. Existing positions stay with their original owner. The initial anchor comes from Reflector and expires one day after the feed timestamp.
* `node tools/blend-testnet.js --renew` submits an owner-authorized expiry extension and verifies the stored reference. The XLM observation must be fresh, within 15% of the original anchor and meet the pool cash threshold. Renewal never changes the price. A new expiry must advance and be at most 24 hours from the ledger time. A fresh quote can allow renewal after expiry. There is no automatic scheduler.
* `node tools/blend-testnet.js --lend` runs the lending demo through the vault. It deposits 100 test XLM, borrows 1 test USDC, withdraws 1 XLM and checks the two LTV rejections. Successful borrowing leaves outstanding debt. Recorded steps are skipped on rerun.
* `--scenarios` includes additional direct pool checks. These were outside the 30 December run.

Expiry blocks borrowing and withdrawals with remaining debt. Repayment and debt-free exit remain available subject to Blend's own checks. If the anchor is no longer suitable, repay and exit before opening a different position. The separate review firewall requires both signers for each reference renewal. Follow [the integration guide](INTEGRATION.md) and verify the reference independently.
