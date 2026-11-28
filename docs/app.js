/* Interactive PoC — Relay bug #4
 * Read-only: one eth_call per case to the public Relay RPC, at a
 * historical block. No wallet, no transaction, no key, no secret.
 * Calldata is precomputed from the real trigger txs (see cases.json,
 * generated from replay_poc.py) so the page needs no ABI encoder.
 */
const RPC = "https://rpc.chain.relay.link";
const EXPLORER_TX = "https://explorer.chain.relay.link/tx/";
let DATA = null, selected = "replay", running = false;

const $ = (id) => document.getElementById(id);
const hexBlock = (n) => "0x" + n.toString(16);
const fmtUsd = (v, dec) => {
  const d = Number(dec);
  return "$" + (Number(v) / 10 ** d).toFixed(Math.min(6, d));
};
const fmtTime = (ts) => new Date(ts * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
const short = (h) => h ? h.slice(0, 10) + "…" + h.slice(-6) : h;
const u256 = (hex, off) => BigInt("0x" + hex.slice(off, off + 64));

async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) { const e = new Error(j.error.message || "RPC error"); e.data = j.error.data; e.code = j.error.code; throw e; }
  return j.result;
}

function decodePrices(hex) {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  const n = Number(u256(h, 64));
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = 128 + i * 320;
    out.push({
      usdPrice: u256(h, o).toString(),
      usdPriceDecimals: Number(u256(h, o + 64)),
      currencyDecimals: Number(u256(h, o + 128)),
      publishTime: Number(u256(h, o + 192)),
      expiration: Number(u256(h, o + 256)),
    });
  }
  return out;
}

function renderCases() {
  const list = $("caseList");
  list.innerHTML = "";
  DATA.cases.forEach((c) => {
    const b = document.createElement("button");
    b.className = "case" + (c.id === selected ? " sel" : "");
    b.setAttribute("role", "option");
    b.innerHTML = `<div class="t">${c.title}</div><div class="d">${c.headline}</div>
      <div class="v ${c.expect === "accept" ? "accept" : "revert"}" data-v="${c.id}">${c.expect === "accept" ? "Expect: ACCEPTED (bug)" : "Expect: REVERTS (control)"}</div>`;
    b.onclick = () => { selected = c.id; renderCases(); };
    list.appendChild(b);
  });
}

function setVerdict(text, cls) {
  const v = $("verdict"); v.textContent = text; v.className = "verdict " + cls;
}

async function runCase(c) {
  const body = $("resBody");
  $("resTitle").textContent = c.title + " — " + c.headline;
  $("resDesc").textContent = c.what;
  setVerdict("Running…", "idle");
  body.innerHTML = `<p class="small muted">Calling <code>eth_call</code> → oracle <code>${DATA.oracle}</code> at block <b>${c.forkBlock}</b>…</p>`;
  $("statusLine").textContent = "";
  let blockTs = c.blockTimestamp;
  try {
    const blk = await rpc("eth_getBlockByNumber", [hexBlock(c.forkBlock), false]);
    if (blk && blk.timestamp) blockTs = parseInt(blk.timestamp, 16);
  } catch (e) { /* fall back to the stored timestamp */ }
  const signed = c.signedPrices[0];
  const delta = signed.publishTime - blockTs; // >0 future, <0 age
  const deltaTxt = delta > 0 ? `publishTime is <b>${delta}s in the future</b>` : delta < 0 ? `price is <b>${-delta}s old</b> (age)` : "publishTime == block time";
  const firstUse = c.firstUseBlock ? `First used on-chain at block ${c.firstUseBlock}. ` : "";
  try {
    const out = await rpc("eth_call", [{ to: DATA.oracle, data: c.calldata }, hexBlock(c.forkBlock)]);
    const prices = decodePrices(out);
    // NOTE: decodePrices() returns usdPrice as a string (BigInt), while
    // cases.json stores it as a JSON number — compare as strings, or
    // every case falsely reports "prices differ".
    const matches = prices.length === c.signedPrices.length &&
      prices.every((p, i) => String(p.usdPrice) === String(c.signedPrices[i].usdPrice) &&
        p.publishTime === c.signedPrices[i].publishTime &&
        p.expiration === c.signedPrices[i].expiration);
    const rows = prices.map((p, i) => {
      const s = c.signedPrices[i];
      const cur = c.currencies[i] || c.currencies[0];
      return `<tr><td>${cur.chainId}<br><span class="mono">${short(cur.currency)}</span></td>
        <td>${fmtUsd(p.usdPrice, p.usdPriceDecimals)} <span class="muted">(raw ${p.usdPrice}, ${p.usdPriceDecimals} dec)</span></td>
        <td>${fmtTime(p.publishTime)}<br><span class="muted">exp ${fmtTime(p.expiration)}</span></td></tr>`;
    }).join("");
    body.innerHTML = `
      <p>${firstUse}At block <b>${c.forkBlock}</b> (timestamp ${blockTs}, ${fmtTime(blockTs)}), ${deltaTxt}.</p>
      <p><b>Oracle returned ${prices.length} price(s) — it accepted the call.</b> ${matches ? "Returned prices match the signed prices exactly." : "Returned prices differ from the signed prices — investigate before trusting this run."}</p>
      <table><tr><th>Currency</th><th>Returned price</th><th>publishTime / expiration</th></tr>${rows}</table>
      <p class="small">${c.verdict_accept}</p>
      <details><summary>Raw request / response</summary>
      <pre><code>eth_call { to: ${DATA.oracle}, data: ${c.calldata.slice(0, 66)}… (${c.calldata.length - 2} hex chars) } @ block ${hexBlock(c.forkBlock)}
→ ${out}</code></pre></details>
      <p class="small muted">Source tx: <a href="${EXPLORER_TX}${c.tx}" target="_blank" rel="noopener">${short(c.tx)} ↗</a> · Signature(s) in that tx's calldata are public — that is the bug.</p>`;
    if (c.expect === "accept") {
      setVerdict(matches ? "PASS — Bug confirmed: ACCEPTED" : "FAIL — accepted, but prices differ", matches ? "bug" : "fail");
      markCase(c.id, matches ? "● PASS — accepted (bug)" : "● FAIL");
    } else {
      setVerdict("FAIL — should have reverted, but it accepted", "fail");
      markCase(c.id, "● FAIL — accepted, expected revert");
    }
    return { id: c.id, pass: c.expect === "accept" ? matches : false };
  } catch (e) {
    const data = (e.data || "").toString().toLowerCase();
    const isPriceExpired = data.includes(DATA.priceExpiredSelector.toLowerCase()) ||
      (e.message || "").includes("PriceExpired");
    if (c.expect === "revert" && isPriceExpired) {
      body.innerHTML = `
        <p>${firstUse}At block <b>${c.forkBlock}</b> (timestamp ${blockTs}), ${deltaTxt} — and the block time is past <code>expiration</code> (${signed.expiration}).</p>
        <p><b>Oracle reverted with <code>PriceExpired</code>.</b> This is the control case: expiry is the <i>only</i> time check in the contract.</p>
        <p class="small">${c.verdict_accept}</p>
        <details><summary>Raw error</summary><pre><code>${(e.message || e).toString()}\ndata: ${e.data || "(none)"}</code></pre></details>
        <p class="small muted">Source tx: <a href="${EXPLORER_TX}${c.tx}" target="_blank" rel="noopener">${short(c.tx)} ↗</a></p>`;
      setVerdict("PASS — Control: correctly REVERTED", "good");
      markCase(c.id, "● PASS — reverted (control)");
      return { id: c.id, pass: true };
    }
    body.innerHTML = `<p><b>Call failed unexpectedly.</b> ${c.expect === "accept" ? "This case should have been accepted, so a revert / error is a FAIL for the PoC run (not proof the bug is fixed — check the RPC and retry)." : "This case should revert with PriceExpired, but the error was different."}</p>
      <pre><code>${(e.message || e).toString()}\ndata: ${e.data || "(none)"}</code></pre>
      <p class="small">The page never fakes a result. If the public RPC is down or rate-limited, retry in a minute, or run <code>python3 replay_poc.py ${c.id}</code> / <code>forge test -vvv</code> locally instead.</p>`;
    setVerdict("FAIL — unexpected error", "fail");
    markCase(c.id, "● FAIL — error");
    return { id: c.id, pass: false };
  }
}

function markCase(id, text) {
  const el = document.querySelector(`[data-v="${id}"]`);
  if (el) el.textContent = text;
}

async function runSelected() {
  if (running) return;
  running = true; $("runBtn").disabled = true; $("runAllBtn").disabled = true;
  try { await runCase(DATA.cases.find((c) => c.id === selected)); }
  finally { running = false; $("runBtn").disabled = false; $("runAllBtn").disabled = false; }
}

async function runAll() {
  if (running) return;
  running = true; $("runBtn").disabled = true; $("runAllBtn").disabled = true;
  try {
    let passed = 0;
    for (const c of DATA.cases) {
      selected = c.id; renderCases();
      const r = await runCase(c);
      if (r.pass) passed++;
      await new Promise((r2) => setTimeout(r2, 400));
    }
    $("statusLine").textContent = `Done: ${passed} / ${DATA.cases.length} cases passed. Cases 1–4 passing means the oracle accepted the bad price (the bug); case 5 passing means the expired control correctly reverted.`;
  } finally { running = false; $("runBtn").disabled = false; $("runAllBtn").disabled = false; }
}

(async function init() {
  try {
    // no-store: never serve a stale cached cases.json after an update.
    const res = await fetch("cases.json", { cache: "no-store" });
    DATA = await res.json();
    renderCases();
    $("runBtn").onclick = runSelected;
    $("runAllBtn").onclick = runAll;
  } catch (e) {
    $("resDesc").textContent = "Could not load cases.json (" + e.message + "). Serve the docs/ folder over HTTP (python3 -m http.server) or open the deployed GitHub Pages site.";
  }
})();
