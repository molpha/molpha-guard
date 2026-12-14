// The owner page. The server routes build every transaction and simulate it; the wallet only signs.
// Wallets are found through the Wallet Standard, which Phantom, Solflare and Backpack all speak.
const $ = (id) => document.getElementById(id);
const CHAIN = "solana:devnet";
const AGG = [150, 1000, 60, 1_000_000, 10, 0, 0, 0];
const POOL = [150, 1000, 60, 50_000, 200, 10, 0, 0];

const state = { wallet: null, account: null, policies: [], selected: null, detail: null, editing: null };

// --- Wallets -----------------------------------------------------------------------------------

const wallets = [];
const register = (...ws) => {
  for (const w of ws) {
    const solana = (w.chains ?? []).some((c) => c.startsWith("solana:"));
    if (solana && w.features?.["standard:connect"] && w.features?.["solana:signTransaction"] && !wallets.includes(w)) wallets.push(w);
  }
  drawWallets();
  return () => {};
};
window.addEventListener("wallet-standard:register-wallet", (e) => e.detail?.({ register }));
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));
setTimeout(() => { if (!wallets.length) $("noWallet").hidden = false; }, 800);

function drawWallets() {
  $("noWallet").hidden = wallets.length > 0;
  $("wallets").replaceChildren(...wallets.map((w) => {
    const b = el("button", { class: "go", type: "button" });
    if (w.icon) b.append(el("img", { src: w.icon, alt: "" }));
    b.append(`Connect ${w.name}`);
    b.onclick = () => connect(w);
    return b;
  }));
}

async function connect(w) {
  try {
    const { accounts } = await w.features["standard:connect"].connect();
    if (!accounts?.length) throw new Error("the wallet shared no account");
    state.wallet = w;
    state.account = accounts[0];
    $("connect").hidden = true;
    $("stage").hidden = false;
    $("who").hidden = false;
    $("whoKey").textContent = short(state.account.address);
    await loadPolicies();
  } catch (e) {
    say(`Could not connect: ${e.message ?? e}`, "bad");
  }
}

$("disconnect").onclick = async () => {
  await state.wallet?.features["standard:disconnect"]?.disconnect().catch(() => {});
  Object.assign(state, { wallet: null, account: null, policies: [], selected: null, detail: null });
  $("connect").hidden = false;
  $("stage").hidden = true;
  $("who").hidden = true;
};

// Build on the server, sign in the wallet, send through the server (which simulates again).
async function run(label, body) {
  say(`${label}: preparing…`);
  const built = await api("/api/tx", { ...body, owner: state.account.address });
  say(`${label}: approve it in your wallet…`);
  let signed;
  try {
    const [out] = await state.wallet.features["solana:signTransaction"].signTransaction({ account: state.account, transaction: b64decode(built.tx), chain: CHAIN });
    signed = out.signedTransaction;
  } catch (e) {
    throw new Error("the wallet did not sign" + (e?.message ? ` (${e.message})` : ""));
  }
  say(`${label}: sending to devnet…`);
  const sent = await api("/api/tx", { signed: b64encode(signed) });
  say(el("span", {}, `${label}: done. `, link(`https://explorer.solana.com/tx/${sent.signature}?cluster=devnet`, "View the transaction")), "good");
  return { ...built, ...sent };
}

// --- Policies ----------------------------------------------------------------------------------

async function loadPolicies(select) {
  const d = await api(`/api/policies?owner=${state.account.address}`).catch((e) => (say(e.message, "bad"), null));
  if (!d) return;
  state.policies = d.policies;
  $("sol").textContent = `${(d.lamports / 1e9).toLocaleString(undefined, { maximumFractionDigits: 4 })} devnet SOL in this wallet`;
  $("policies").replaceChildren(...d.policies.map((p) => {
    const b = el("button", { class: "pick", type: "button", "aria-current": String(p.address === state.selected) },
      el("b", {}, `Policy #${p.id}`),
      el("small", {}, `${p.paused ? "Paused" : "Active"} · ${p.params.checks.length} check${p.params.checks.length > 1 ? "s" : ""} · ${p.swapsToday}/${p.params.maxSwapsPerDay} swaps today`),
      el("small", { class: "hash" }, short(p.address)));
    b.onclick = () => openPolicy(p.address);
    return b;
  }));
  const pick = select ?? (d.policies.some((p) => p.address === state.selected) ? state.selected : d.policies[0]?.address);
  if (pick) await openPolicy(pick);
  else { show("empty"); }
}

async function openPolicy(address) {
  state.selected = address;
  for (const b of $("policies").children) b.setAttribute("aria-current", String(b.querySelector(".hash")?.textContent === short(address)));
  show("sheet");
  $("pTitle").textContent = "Loading…";
  const d = await api(`/api/policy?address=${address}`).catch((e) => (say(e.message, "bad"), null));
  if (!d || state.selected !== address) return;
  state.detail = d;
  const p = d.policy;
  $("pTitle").replaceChildren(`Policy #${p.id}`, el("span", { class: `state ${p.paused ? "off" : "on"}` }, p.paused ? "Paused" : "Active"));
  $("pAddr").textContent = p.address;
  $("pAddr").href = `https://explorer.solana.com/address/${p.address}?cluster=devnet`;
  $("pause").textContent = p.paused ? "Resume swaps" : "Pause swaps";
  $("pause").className = p.paused ? "go" : "quiet danger";
  $("pAgent").textContent = p.agent;
  $("agentForm").hidden = true;
  $("pSwaps").textContent = `${p.swapsToday} of ${p.params.maxSwapsPerDay}` + (p.open ? " (one is open right now)" : "");
  $("pSponsor").textContent = d.sponsored == null ? "unknown (the Guard API did not answer)"
    : d.sponsored.perDay ? `${d.sponsored.remaining} of ${d.sponsored.perDay} left today, paid by Molpha` : "none: each check is paid with x402 or a subscription";
  $("pVault").textContent = p.vault;

  // Balances, and the tokens the move form offers.
  const rows = d.balances.filter((b) => b.amount !== "0" || b.symbol);
  $("balances").replaceChildren(...(rows.length ? rows.map((b) => el("tr", {},
    el("td", {}, b.symbol ?? short(b.mint), el("small", {}, b.note ?? b.mint)),
    el("td", { class: "num" }, units(b.amount, b.decimals)))) : [el("tr", {}, el("td", { class: "muted" }, "Empty. Deposit what your agent may trade."), el("td"))]));
  const opts = [["SOL", "SOL"], ...Object.entries(d.known).filter(([m]) => m !== "So11111111111111111111111111111111111111112").map(([m, k]) => [m, k.symbol]), ["other", "Another token…"]];
  const keep = $("moveMint").value;
  $("moveMint").replaceChildren(...opts.map(([v, t]) => el("option", { value: v }, t)));
  if (opts.some(([v]) => v === keep)) $("moveMint").value = keep;
  $("otherMintField").hidden = $("moveMint").value !== "other";

  drawRules(p.params);
  $("swaps").replaceChildren(...(d.swaps.length ? d.swaps.map((s) => drawSwap(s, d.known)) : [el("li", {}, el("span", { class: "muted" }, "None on devnet yet. The demo runs swaps on a mainnet fork, where real pools exist."))]));
  $("mcpCmd").textContent = `claude mcp add molpha-guard \\\n  -e GUARD_POLICY=${p.address} \\\n  -- node packages/mcp/src/server.ts`;
}

const FAMILY = { 1: "Tokens CoinGecko lists", 2: "Long-tail tokens (pinned pool)" };
function drawRules(params) {
  const li = (a, b) => el("li", {}, el("span", {}, a), el("span", { class: "num" }, b));
  const items = [];
  for (const c of params.checks) {
    const p = c.params;
    items.push(el("li", { class: "group" }, `${FAMILY[c.family] ?? `Family ${c.family}`}, template v${c.templateVersion}`));
    items.push(li("Price tolerance", `${p[0]} bps (${(p[0] / 100).toFixed(2)}%)`), li("Largest trade", `$${p[1].toLocaleString()}`), li("Oldest price", `${p[2]} s`));
    if (c.family === 1) items.push(li("Lowest 24h volume", `$${p[3].toLocaleString()}`), li("Trade at most", `${p[4]} bps of 24h volume`));
    if (c.family === 2) items.push(li("Lowest pool reserve", `$${p[3].toLocaleString()}`), li("Trade at most", `${p[4]} bps of the reserve`), li("Fewest trades", `${p[5]} in the last hour`));
  }
  items.push(el("li", { class: "group" }, "Every swap"));
  items.push(li("Node signatures", `at least ${params.minSignatures}`), li("Verdict valid for", `${params.maxAttestationAgeS} s`), li("Clock drift allowed", `${params.maxFutureDriftS} s`), li("Swaps per day", `at most ${params.maxSwapsPerDay}`));
  $("rules").replaceChildren(...items);
}

function drawSwap(s, known) {
  const sym = (m) => known[m]?.symbol ?? short(m);
  const when = s.time ? new Date(s.time * 1000).toLocaleString() : "";
  const what = s.inMint ? `${sym(s.inMint)} → ${sym(s.outMint)}` : "Guarded swap";
  const got = s.outReceived ? `received ${s.outReceived} (min ${s.minOut})` : s.minOut ? `min out ${s.minOut}` : "";
  return el("li", {}, el("span", {}, what, " ", el("small", {}, s.failed ? "refused" : got)),
    el("small", {}, link(`https://explorer.solana.com/tx/${s.signature}?cluster=devnet`, when || "transaction")));
}

// --- Actions -----------------------------------------------------------------------------------

$("pause").onclick = () => act($("pause"), async () => {
  const paused = !state.detail.policy.paused;
  await run(paused ? "Pausing swaps" : "Resuming swaps", { action: "pause", policy: state.selected, paused });
  await loadPolicies(state.selected);
});

$("agentEdit").onclick = () => { $("agentForm").hidden = !$("agentForm").hidden; $("agentNew").focus(); };
$("agentForm").onsubmit = (e) => { e.preventDefault(); act(e.submitter, async () => {
  await run("Setting the agent", { action: "agent", policy: state.selected, agent: $("agentNew").value.trim() });
  $("agentNew").value = "";
  await loadPolicies(state.selected);
}); };

$("moveMint").onchange = () => { $("otherMintField").hidden = $("moveMint").value !== "other"; };
$("moveForm").onsubmit = (e) => { e.preventDefault(); const action = e.submitter?.dataset.act ?? "deposit"; act(e.submitter, async () => {
  const mint = $("moveMint").value === "other" ? $("otherMint").value.trim() : $("moveMint").value;
  await run(action === "deposit" ? "Depositing" : "Withdrawing", { action, policy: state.selected, mint, amount: $("moveAmount").value.trim() });
  $("moveAmount").value = "";
  await loadPolicies(state.selected);
}); };

$("newPolicy").onclick = () => openForm(null);
$("rulesEdit").onclick = () => openForm(state.detail.policy);
$("formCancel").onclick = () => (state.selected ? openPolicy(state.selected) : show(state.policies.length ? "sheet" : "empty"));
for (const f of ["agg", "pool"]) $(`${f}On`).onchange = () => toggleSet(f);

function openForm(policy) {
  state.editing = policy;
  show("rulesForm");
  $("formTitle").textContent = policy ? `Rules of policy #${policy.id}` : "New policy";
  $("formNote").textContent = policy ? "Saving replaces every rule at once. Swaps already open finish under the old rules." : "Pick what your agent may trade and how strict each check is. You can change everything later.";
  $("formSubmit").textContent = policy ? "Save rules" : "Create policy";
  $("agentField").hidden = !!policy;
  if (!policy) $("agent").value = state.account.address;
  const params = policy?.params;
  for (const [f, family, defaults, n] of [["agg", 1, AGG, 5], ["pool", 2, POOL, 6]]) {
    const c = params ? params.checks.find((x) => x.family === family) : { params: defaults };
    $(`${f}On`).checked = !!c;
    for (let i = 0; i < n; i++) $(`${f}${i}`).value = String((c ?? { params: defaults }).params[i]);
    toggleSet(f);
  }
  $("minSig").value = String(params?.minSignatures ?? 3);
  $("maxAge").value = String(params?.maxAttestationAgeS ?? 45);
  $("drift").value = String(params?.maxFutureDriftS ?? 30);
  $("perDay").value = String(params?.maxSwapsPerDay ?? 10);
  window.scrollTo({ top: $("stage").offsetTop - 10, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

function toggleSet(f) {
  const on = $(`${f}On`).checked;
  $(`${f}Set`).toggleAttribute("data-off", !on);
  for (const i of $(`${f}Set`).querySelectorAll(".grid input")) i.disabled = !on;
}

$("rulesForm").onsubmit = (e) => { e.preventDefault(); act($("formSubmit"), async () => {
  const num = (id) => {
    const v = $(id).value.trim().replace(/[,_\s]/g, "");
    if (!/^\d+$/.test(v)) throw new Error(`${$(id).labels[0].textContent} must be a whole number`);
    return Number(v);
  };
  const checks = [];
  if ($("aggOn").checked) checks.push({ family: 1, params: [0, 1, 2, 3, 4].map((i) => num(`agg${i}`)).concat([0, 0, 0]) });
  if ($("poolOn").checked) checks.push({ family: 2, params: [0, 1, 2, 3, 4, 5].map((i) => num(`pool${i}`)).concat([0, 0]) });
  if (!checks.length) throw new Error("turn on at least one kind of token");
  const params = { checks, minSignatures: num("minSig"), maxAttestationAgeS: num("maxAge"), maxFutureDriftS: num("drift"), maxSwapsPerDay: num("perDay") };
  if (state.editing) {
    await run("Saving the rules", { action: "update", policy: state.editing.address, params });
    await loadPolicies(state.editing.address);
  } else {
    const out = await run("Creating the policy", { action: "create", agent: $("agent").value.trim(), params });
    await loadPolicies(out.policy);
  }
}); };

// --- Helpers -----------------------------------------------------------------------------------

async function act(button, fn) {
  if (button) button.disabled = true;
  try { await fn(); } catch (e) { say(e.message ?? String(e), "bad"); } finally { if (button) button.disabled = false; }
}

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error ?? `the page's server answered ${res.status}`);
  return d;
}

function show(id) { for (const x of ["sheet", "rulesForm", "empty"]) $(x).hidden = x !== id; }

let statusTimer;
function say(msg, kind = "") {
  clearTimeout(statusTimer);
  $("statusText").replaceChildren(msg);
  $("status").className = `status ${kind}`;
  $("status").hidden = false;
  if (kind === "good") statusTimer = setTimeout(() => { $("status").hidden = true; }, 12_000);
}
$("statusClose").onclick = () => { $("status").hidden = true; };

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids.filter((k) => k !== undefined && k !== null));
  return e;
}
function link(href, text) { return el("a", { href, target: "_blank", rel: "noopener" }, text); }
function short(a) { return a ? `${a.slice(0, 4)}…${a.slice(-4)}` : ""; }
function units(amount, decimals) {
  const s = BigInt(amount).toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals), frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return BigInt(whole).toLocaleString() + (frac ? `.${frac}` : "");
}
function b64decode(s) { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }
function b64encode(b) { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); }
