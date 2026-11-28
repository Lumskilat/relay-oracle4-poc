# Evidence — Relay bug #4: SignedPricingOracle accepts future-dated, stale and replayable signed prices

Contracts (Relay Chain, chainId 537713, prod):
- `SignedPricingOracle`: `0xB1a79a089ad4a43EcD57DB9DCC95668c2b794dbC`
  (`SOLVER()` = `0xf70da97812CB96acDF810712Aa562db8dfA3dbEF`)
- `RelayPriceOracle`: `0x1d01f24bc185a45a02eb20e599571ab46c830b7f`
- `RelayDepositAddressManager`: `0xde325dc0eab913c27cee4c36d39e9dddca1aabf8`
- Public RPC used for all checks: `https://rpc.chain.relay.link`

## Full-history scan (method)

`PricesResolved` events (`topic0 0xa488a718c47d7d01148e87129549b92864d00288e93804e26339c3f9f8271b78`)
scanned with `eth_getLogs`, blocks **4,243,281 → 7,016,784** (2,773,504
blocks, deployment → tip), zero failed chunks. Prices are classified by
code, not assumption: the on-chain oracle always returns
`(usdPriceDecimals=18, expiration = publishTime + maxAge ≤ 300s)`, while
the signed fallback returns `(decimals 6 or 12, expiration = publishTime
+ 1800s)`. Full scan data: `../relay-oracle4-verification/REPORT.md`,
`fallback_prices.jsonl` (15,304 rows), `scan_summary.json`.

## Key numbers

| Metric | Value |
|---|---|
| Blocks scanned | 4,243,281 → 7,016,784 (full, 0 failed chunks) |
| `PricesResolved` events | 118,455 |
| Total prices | 236,910 |
| On-chain oracle prices (18, 30) | 221,606 (93.54%) |
| **Fallback signed prices (6/12, 1800)** | **15,304 (6.46%) in 7,652 tx, 7,545 blocks** |
| Fallback future-dated (`publishTime` > block time) | **15,262 (99.7%)**, max −70s |
| Fallback stale (> 300s old) | **12**, max 1,069s (17.8 min) |
| Identical price tuples used in > 1 tx | **85** (max 5 tx, max span 1,023s) |
| Sampled signatures recovered to `SOLVER()` | 24/24 |

## Concrete live cases (all used by the PoC)

### 1. Replay — same signed price accepted twice

Price: `base 0x57c3e3c2d7b40b60abbe6f4fbaa19b37dbf3ac98`,
`usdPrice=1, usdPriceDecimals=6, currencyDecimals=9`,
`publishTime=1792709414, expiration=1792711214`.
Signature (from tx 1, replays verbatim): `0xae329256…` (full bytes in
`fixtures.json` / `test/SignedPricingOraclePoC.t.sol`).

| | |
|---|---|
| First use | tx `0x75d61174dd2b0970f4d2fec65ad501ab46c66981d8c7ccb098c4cc865edf4d36`, block **5,918,170** (timestamp 1792709407 — price was 7s in the future) |
| Second use | tx `0x2b024ecbc62c1836ca0d83cf16d6689bdb79d0a0feac508a8fc8e30c9d9157f3`, block **5,918,530** (timestamp 1792710430) — **1,023s / 360 blocks later**, different orderId/nonce/salt |
| PoC replay | `resolveUsdPrices` at fork block **5,918,300** returns the price again |
| Paired price | `base 0x833589fc…`, `usdPrice=999788`, same `publishTime` — used in **4 tx** within 898s (blocks 5,918,476–5,918,792) |

Note: the two on-chain signatures for the same price content differ
(the solver re-signed the same digest). The contract cannot tell a
replayed signature from a fresh one over the same digest — and the
original signature is public in the first tx's calldata.

### 2. Future-dated — 70s in the future

| | |
|---|---|
| Tx | `0x3aaa291190952297fde0d15b21c9dfe69bb3cae21464dd4c7e71b388207b8d2b`, block **6,575,399** (timestamp 1794583143) |
| Prices | `bnb 0x8ac76a51…`: `usdPrice=999732, dec=6, publishTime=1794583213` (70s future); `base 0x833589fc…`: `usdPrice=999750, dec=6`, same `publishTime` |
| PoC | Same prices accepted at fork block 6,575,398 (73s in the future) |

4 fallback prices exceed even the 60s absolute future cap the on-chain
oracle enforces; the median future-dated fallback is −8s.

### 3. Stale — 1,069s old

| | |
|---|---|
| Tx | `0x105b19912af8c396dea9951facd98b18f21e673895d1d970f2013919566a5091`, block **5,426,778** (timestamp 1791299991) |
| Price | `bnb 0x55d39832…`: `usdPrice=999831, dec=6, publishTime=1791298922` → **age 1,069s (17.8 min)**, 731s of TTL left (1800 − 1069) |
| PoC | Same price accepted at fork block 5,426,777 (age 1,066s) |

No fallback price was ever rejected for expiry (minimum TTL at
consumption across all 15,304 prices: 731s).

### 4. Control — expiry is the only time check

Same call as case 1, at block **5,919,000** (timestamp 1792711766 >
`expiration` 1792711214) reverts `PriceExpired(0, 1792711214)`. Together
with cases 1–3 this proves the contract checks expiry and nothing else
about time.

## Fallback trigger modes (why the path is live)

The fallback fires in two modes, both verified by decoding 12 trigger
txs + `eth_call feedRoutes` + replaying `RelayPriceOracle.resolveUsdPrice`:

- **Mode A — currency has no route** (`exists=false`): e.g. elysium
  `0xb47c4c8f…`, base `0x57c3e3c2…`, solana `0x66e5188a…`. Fallback is the
  only pricing path.
- **Mode B — currency has a route but the feed reverts**: 4/4 replays
  reverted `PriceTimestampTooFarInFuture` (the precompile serves a
  `publishTime` ~14.5 days in the future), so the oracle falls back to
  signed prices.

## Scope note

`SignedPricingOracle` is part of Relay Settlement (Deposit Addresses /
Oracle), in scope. Vault contracts are out of scope and are not involved
here. No transaction was sent at any point during this research; all
evidence is read-only chain data plus local fork calls.
