# Relay Bug #4 — SignedPricingOracle Accepts Future-Dated, Stale and Replayable Signed Prices

**Severity: S3 High · Likelihood: L2 Medium · ~$15,000**
**Contract:** `SignedPricingOracle` on Relay Chain (chain ID 537713)
`0xB1a79a089ad4a43EcD57DB9DCC95668c2b794dbC`
**Solver:** `0xf70da97812CB96acDF810712Aa562db8dfA3dbEF`

> **Try it live, in your browser — no install, no wallet, no transaction:**
> https://lumskilat.github.io/relay-oracle4-poc/
>
> Pick a case, press **Run**, and the page calls the real production oracle
> on Relay Chain (public RPC, `eth_call` at a historical block) and shows
> you the price it returns. Every case below can also be run locally with
> Foundry or with plain Python.

---

## 1. The bug, in plain language

Relay lets users deposit on one chain and get paid on another. To price a
deposit, the oracle normally asks an on-chain price feed. When that feed
has no route for a currency — or when the feed itself errors — Relay
falls back to a **price signed by the solver**.

That signed price is a small message:

```
SignedPrice {
  chainId, currency,        // which token, on which chain
  usdPrice,                 // the price, e.g. 999732 (= $0.999732, 6 decimals)
  publishTime,              // when the solver says this price was true
  expiration,               // publishTime + 1800 seconds (30 minutes)
  signature                 // solver's EIP-712 signature over all of the above
}
```

The contract that checks this message,
`SignedPricingOracle._resolveSignedPrice()`, verifies only four things:

1. the `(chainId, currency)` matches the deposit,
2. the price is not zero,
3. the EIP-712 signature really comes from `SOLVER`,
4. the price has not passed its `expiration`.

**It never checks anything else about time.** In particular:

- ❌ It never checks `publishTime <= block.timestamp`.
  A price "from the future" is accepted.
- ❌ It never checks how old the price is.
  A price 1,066 seconds old is accepted, even though every on-chain
  price route caps age at 300 seconds.
- ❌ It never binds a price to one order.
  The signed message contains no `orderId`, no depositor, no nonce,
  and the contract keeps no list of used prices. The same
  price + signature can be used again and again until `expiration`.
- ❌ It never checks that the price was used only once.

And the signatures are **public**: every signed price travels in the
public calldata of a `trigger()` transaction on Relay Chain. Anyone can
copy a price and its signature from an old transaction and submit it
again. **No solver key is needed. No private data is needed.**

The correct behaviour, which the on-chain oracle already implements
(`RelayPriceOracle`), is: reject prices more than ~12 seconds in the
future (60 seconds absolute cap) and reject prices older than 300
seconds. The signed path enforces neither rule.

### Why this matters

The signed price decides how much a depositor is credited at the Hub.
If an attacker can choose *which* signed price is used — the freshest
one, the stalest one, one from before a crash, or one replayed from
another order — they can get credited at a price that no longer reflects
the market. The fallback is not a dead code path: it priced
**$2,330,368 of deposits** in the period scanned (see §3), and the
solver's prices were honest in that window, so historical loss is small
(~$999 upper bound). The risk is forward-looking: the contract *allows*
the bad price, and nothing on-chain stops it.

---

## 2. Proof: five cases you can run yourself

Each case replays the **exact** oracle call from a real production
transaction, at a historical block, against the production contract.
Nothing is simulated and no transaction is sent — only `eth_call`.

| # | Case | What happens | What it proves |
|---|---|---|---|
| 1 | **Replay** | Price from tx `0x75d6…` (block 5,918,170) is called again at block 5,918,300 — 360 blocks later, same price, same signature | A consumed signed price is accepted **again**. No one-time-use check. |
| 2 | **Future-dated** | Same price, called at block 5,918,169 — its `publishTime` is **10 s in the future** | A price from the future is accepted. |
| 3 | **Future-dated, extreme** | Prices from tx `0x3aaa…`, called at block 6,575,398 — `publishTime` is **73 s in the future** | Even 73 s in the future is accepted — past the 60 s absolute cap the on-chain oracle enforces. |
| 4 | **Stale** | Price from tx `0x105b…`, called at block 5,426,777 — the price is **1,066 s old** (17.8 min) | A price 3.5× older than the 300 s maximum is accepted. |
| 5 | **Expired (control)** | Same call as case 1, but at block 5,919,000 — after `expiration` | It **reverts** with `PriceExpired`. This is the control: expiry is the *only* time check in the contract. |

**How to read the result:** in cases 1–4, `PASS` means the oracle
*accepted* the bad price — and that acceptance **is the bug**. A fixed
contract would revert all four. In case 5, `PASS` means it correctly
reverted.

Full transaction hashes, blocks, timestamps and returned prices are in
[`EVIDENCE.md`](EVIDENCE.md) and in [`docs/cases.json`](docs/cases.json)
(the exact calldata the web page sends).

---

## 3. Evidence: the fallback is live, not theoretical

Full-history scan of `PricesResolved` events on Relay Chain,
blocks **4,243,281 → 7,016,784** (deployment → tip), zero failed chunks.

| Metric | Value |
|---|---|
| `PricesResolved` events | 118,455 |
| Total prices | 236,910 |
| On-chain oracle prices | 221,606 (93.54%) |
| **Signed-fallback prices** | **15,304 (6.46%) in 7,652 tx** |
| Fallback prices that were future-dated | **15,262 (99.7%)**, worst −70 s |
| Fallback prices stale (> 300 s old) | **12**, worst 1,069 s |
| Identical price tuples used in more than 1 tx | **85** (max 5 tx, max span 1,023 s) |
| Sampled signatures recovered to `SOLVER()` | 24 / 24 |

**Fund impact (estimated, see `relay-oracle4-verification/` in the
research notes):** total deposits that passed through the fallback
**$2,330,368** (median deposit $40, max $60,000, 91% stablecoins).
Historical adverse impact ≈ **$999 upper bound, likely ~$0** — the
solver's prices were honest in the scanned window (median deviation
−0.003%). A single replay on a median $40 deposit is worth ~$0–$0.41;
on a $60,000 deposit in the most volatile hour, up to ~$7,900.
Absolute ceiling if every trigger were replayed at the maximum move:
~$35,000 (unrealistic — it assumes every replay lands at the worst
moment). The estimate assumes each fallback trigger settled at the
captured price; whether each trigger minted at the Hub is not publicly
verifiable, because settlement goes through Relay's attestation server.

**Why the fallback fires at all (both modes verified):**

- **Mode A — no route:** some currencies have no on-chain feed route
  (e.g. elysium `0xb47c4c8f…`, base `0x57c3e3c2…`). The signed price is
  the *only* pricing path.
- **Mode B — route exists but the feed reverts:** 4/4 replays reverted
  with `PriceTimestampTooFarInFuture` (the precompile serves a
  `publishTime` ~14.5 days in the future), so the oracle falls back
  to signed prices.

---

## 4. How to run it

### Option A — Web (easiest, no install)

Open https://lumskilat.github.io/relay-oracle4-poc/, pick a case,
press **Run**. The page sends one `eth_call` to the public Relay RPC
(`https://rpc.chain.relay.link`) at the historical block for that case
and shows the returned price and the verdict. Read-only, no wallet,
no transaction, no secret.

To run the web page locally instead:

```bash
git clone https://github.com/Lumskilat/relay-oracle4-poc.git
cd relay-oracle4-poc/docs
python3 -m http.server 8000
# open http://localhost:8000
```

(Opening `docs/index.html` directly from disk also works — the page
loads `cases.json` with `fetch`, so a tiny local server is the reliable
way.)

### Option B — Python (no Foundry, no installs)

Prerequisites: `python3` only. Standard library only — Keccak and
secp256k1 recovery are implemented in pure Python inside the file.

```bash
git clone https://github.com/Lumskilat/relay-oracle4-poc.git
cd relay-oracle4-poc
python3 replay_poc.py            # all 5 cases
python3 replay_poc.py replay     # one case: replay | future-dated |
                                 #   future-extreme | stale | expired
```

Expected: `ALL CASES PASSED`. Each case prints the recovered signer
for every captured price (`== SOLVER`) and the `Price[]` the production
oracle returns at the replay block. Read-only: `eth_getTransactionByHash`
+ `eth_call` only, no transaction sent.

### Option C — Foundry (primary PoC, 6 tests)

Prerequisites: [Foundry](https://book.getfoundry.sh/getting-started/installation)
(`forge` on PATH) and internet access to the public RPC.

```bash
git clone https://github.com/Lumskilat/relay-oracle4-poc.git
cd relay-oracle4-poc
forge test -vvv
```

Expected (verified 2026-11-28):

```
Ran 6 tests for test/SignedPricingOraclePoC.t.sol:SignedPricingOraclePoC
[PASS] testControl_ExpiredPriceReverts()
[PASS] testFutureDatedExtreme_Minus70sAccepted()
[PASS] testFutureDated_PublishTimeInFutureAccepted()
[PASS] testReplay_AlreadyConsumedSignedPriceAcceptedAgain()
[PASS] testSanity_ForkedContractIsProdOracle()
[PASS] testStale_1066sOldPriceAccepted()
Suite result: ok. 6 passed; 0 failed; 0 skipped
```

**Windows:** `forge test -vvv` also works natively in PowerShell now.
Install with the official Windows `foundryup` (`foundryup_win32_amd64.exe`
from the foundryup releases into `$env:USERPROFILE\.foundry\bin`, add it
to Path, run `foundryup`), then `cd` into the folder and run the test.
WSL / Git Bash also work. `forge init` / `forge install` need Git, but
this PoC does not — `lib/forge-std` is bundled in the repo.

**GitHub Actions:** every push runs both PoCs automatically
([`.github/workflows/test.yml`](.github/workflows/test.yml)) — Foundry
`forge test -vvv` (6/6) and `python3 replay_poc.py` (5/5). Open the
**Actions** tab in the repo to see the green check and the logs.
No key or secret is needed; both PoCs only call the public read-only RPC.

---

## 5. What is in this repo

| File | What it is |
|---|---|
| [`docs/index.html`](docs/index.html) + [`docs/app.js`](docs/app.js) + [`docs/cases.json`](docs/cases.json) | **Interactive web PoC** (GitHub Pages). The exact calldata for each case, the Run button, and the PASS/FAIL verdict. |
| [`test/SignedPricingOraclePoC.t.sol`](test/SignedPricingOraclePoC.t.sol) | **Main PoC (Foundry).** 6 tests, all fork Relay Chain at historical blocks and call the prod oracle. Fully self-contained: captured prices/signatures are embedded as constants. |
| [`replay_poc.py`](replay_poc.py) | **Alternative PoC (Python, stdlib only).** Fetches the real trigger txs, verifies the signatures recover to `SOLVER`, replays the exact oracle calls via `eth_call` at different blocks. |
| [`fixtures.json`](fixtures.json) | Machine-readable source of the captured prices/signatures used by both PoCs. |
| [`EVIDENCE.md`](EVIDENCE.md) | Live-evidence table: full-history scan numbers + every tx hash. |
| [`foundry.toml`](foundry.toml), [`lib/forge-std`](lib/forge-std) | Foundry project config + test library (bundled so the PoC runs offline except for the fork RPC). |
| [`.github/workflows/test.yml`](.github/workflows/test.yml) | CI: runs Foundry + Python PoCs on every push. |

No secrets or private keys anywhere in this repo. The signatures in the
PoC are **public on-chain data** copied from trigger calldata — that is
the vulnerability.

---

## 6. Suggested fix

In `SignedPricingOracle._resolveSignedPrice()`:

1. Reject future-dated prices:
   `publishTime <= block.timestamp + small tolerance`
   (e.g. the same 12 s / 60 s caps the on-chain oracle uses).
2. Reject stale prices:
   `publishTime >= block.timestamp - maxAge` (e.g. 60 s, at most 300 s).
3. Bind each signed price to a single use: include `orderId` /
   depositor / nonce in the signed digest, or track consumed price
   digests and reject repeats.
4. Prefer the on-chain `RelayPriceOracle` path whenever a route exists.

## 7. Source code references

- Vulnerable code: `contracts/relay-chain/contracts/deposit-addresses/oracle/SignedPricingOracle.sol`
  (`_resolveSignedPrice`, ~lines 159–199) in
  `relayprotocol/relay-settlement` @ commit `e7843b6`.
- Contrast: `RelayPriceOracle` enforces
  `publishTime <= block.timestamp + providerMaxFutureSeconds`
  (12 s for this provider, 60 s absolute cap) and
  `block.timestamp <= publishTime + maxAgeSeconds` (≤ 300 s) —
  the signed path enforces neither.
- Scope: `SignedPricingOracle` is part of Relay Settlement
  (Deposit Addresses / Oracle), in scope. Vault contracts are out of
  scope and are not involved here. No transaction was sent at any point
  during this research; all evidence is read-only chain data plus
  local fork calls.
