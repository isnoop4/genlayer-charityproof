// Run one demo campaign on a deployed CharityProof: open it, fund it from
// two throwaway donors, post a report URL, judge it, then settle the money
// the way the verdict says.
// Usage:
//   CONTRACT=0x... READ_ONLY=1 node deploy/interact.mjs                 (no key, reads only)
//   CONTRACT=0x... BURNER=1 REPORT_URL=https://... node deploy/interact.mjs
//   CONTRACT=0x... PRIVATE_KEY=0x<testnet key> REPORT_URL=https://... node deploy/interact.mjs
// CONTRACT and PRIVATE_KEY are read from the environment only. A key is
// never printed and never written anywhere by this script.
//   - The charity account is PRIVATE_KEY, or with BURNER=1 a fresh
//     throwaway account. Any account may open a campaign, so no owner key
//     is needed.
//   - The two donors are ALWAYS fresh throwaway accounts, generated in
//     memory, funded through Studio's sim_fundAccount and discarded.
// Needs genlayer-js 2.x: studionet charges protocol fees, so every write
// carries a fee estimate (unused budget is refunded at finalization).
//
// Env:
//   REPORT_URL      required for a write run: a public http(s) page with the report
//   RESUBMIT_URL    optional: posted if the first verdict is INCONCLUSIVE
//   FUNDING_SECS    default 180   length of the funding window
//   REPORT_SECS     default 1800  length of the report window (and of a resubmission window)
//   JUDGING_SECS    default 1800  length of the judging window
//   TARGET_GEN      default 3     campaign target in whole GEN
//   CAMPAIGN_ID     optional: only print this campaign in READ_ONLY mode
//   RPC_URL         default https://studio.genlayer.com/api
//   RESULTS_FILE    default live-results.json (a file name in the repo root)
//   PAYOUT_FEES     "auto" (default): use the simulated fee preset when it funds an
//                   external message to the payee, otherwise add one by hand;
//                   "explicit": always add the hand-set external allocation
//
// Payouts. withdraw() and claim_refund() make the contract send GEN to an
// account. That is an EXTERNAL message, and it is delivered only when the
// transaction's fees carry an External allocation for the payee. Contract
// state alone proves nothing, so each payout step reads the payee's and the
// contract's balance before and after and fails unless the GEN arrived.
//
// Every write is sent once. The script stops at the first transaction that
// does not execute cleanly, and it never re-sends a transaction.
// Output: live-results.json in the repo root (tx hashes and on-chain
// records only); results of earlier runs in that file are kept.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// RESULTS_FILE lets a proof run write beside, not over, the recorded results.
const OUT = path.join(ROOT, (process.env.RESULTS_FILE || "live-results.json").replace(/[^A-Za-z0-9._-]/g, ""));
const RPC_URL = process.env.RPC_URL || "https://studio.genlayer.com/api";
const CONTRACT = (process.env.CONTRACT || "").trim();
const PRIVATE_KEY = (process.env.PRIVATE_KEY || "").trim();
const READ_ONLY = process.env.READ_ONLY === "1";
const BURNER = process.env.BURNER === "1";
const REPORT_URL = (process.env.REPORT_URL || "").trim();
const RESUBMIT_URL = (process.env.RESUBMIT_URL || "").trim();
const GEN = 10n ** 18n;
const int = (name, fallback) => Number(process.env[name] || fallback);
const FUNDING_SECS = int("FUNDING_SECS", 180);
const REPORT_SECS = int("REPORT_SECS", 1800);
const JUDGING_SECS = int("JUDGING_SECS", 1800);
const TARGET_GEN = int("TARGET_GEN", 3);
const PAYOUT_FEES = (process.env.PAYOUT_FEES || "auto").trim();
const EXTERNAL_GAS_LIMIT = BigInt(int("EXTERNAL_GAS_LIMIT", 500000));   // studionet's default external gas limit

const TITLE = "Sumur Bersih Desa Sukamaju";
const MILESTONE = "Build 10 clean-water wells in Desa Sukamaju and publish the purchase receipts for each well.";
const DONATIONS = [GEN, GEN / 2n];          // donor 1 gives 1 GEN, donor 2 gives 0.5 GEN

const isHttpUrl = (u) => /^https?:\/\/[^\s<>"'`\\]+$/i.test(u);
if (!/^0x[0-9a-fA-F]{40}$/.test(CONTRACT)) { console.error("CONTRACT env must be a 0x address"); process.exit(2); }
if (!READ_ONLY) {
  if (!BURNER && !/^0x[0-9a-fA-F]{64}$/.test(PRIVATE_KEY)) {
    console.error("PRIVATE_KEY env must be 0x + 64 hex (a testnet-only key), or set BURNER=1 or READ_ONLY=1"); process.exit(2);
  }
  if (!isHttpUrl(REPORT_URL)) { console.error("REPORT_URL env must be a public http(s) URL"); process.exit(2); }
  if (RESUBMIT_URL && !isHttpUrl(RESUBMIT_URL)) { console.error("RESUBMIT_URL must be an http(s) URL"); process.exit(2); }
  for (const [name, v] of [["FUNDING_SECS", FUNDING_SECS], ["REPORT_SECS", REPORT_SECS], ["JUDGING_SECS", JUDGING_SECS], ["TARGET_GEN", TARGET_GEN]]) {
    if (!Number.isInteger(v) || v < 1) { console.error(`${name} must be a positive whole number`); process.exit(2); }
  }
  if (FUNDING_SECS < 120) { console.error("FUNDING_SECS below 120 leaves no time for the donations to finalize"); process.exit(2); }
}

const { createAccount, createClient, generatePrivateKey, MessageType, encodeExternalMessageFeeParams, deriveExternalMessageCallKey } = await import("genlayer-js");
const { studionet } = await import("genlayer-js/chains");
const { TransactionStatus, CalldataAddress } = await import("genlayer-js/types");

// Every Address-typed contract argument must be a CalldataAddress (20 raw
// bytes), never a plain "0x..." string: the contract receives a string as
// `str` and fails on `.as_bytes`. The only Address-typed parameter of
// CharityProof is `donor` in get_donation(campaign_id, donor).
const asAddress = (hex) => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(hex)) throw new Error("not an address: " + hex);
  return new CalldataAddress(Uint8Array.from(Buffer.from(hex.slice(2), "hex")));
};

const reader = createClient({ chain: studionet, endpoint: RPC_URL });
const read = (functionName, args = []) => reader.readContract({ address: CONTRACT, functionName, args });
const readJson = async (functionName, args = []) => { const t = await read(functionName, args); return t ? JSON.parse(t) : null; };
const gen = (wei) => {
  const v = BigInt(wei);
  const frac = (v % GEN).toString().padStart(18, "0").replace(/0+$/, "");
  return (v / GEN).toString() + (frac ? "." + frac : "") + " GEN";
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let results = { contract: CONTRACT, rpc: RPC_URL, runs: [] };
try {
  const previous = JSON.parse(await readFile(OUT, "utf-8"));
  if (previous.contract === CONTRACT && Array.isArray(previous.runs)) results = previous;
} catch { /* first run */ }
const run = { startedAt: new Date().toISOString(), steps: [] };
const save = () => writeFile(OUT, JSON.stringify(results, null, 2) + "\n");

async function printCampaign(id) {
  const c = await readJson("get_campaign", [id]);
  console.log(`  campaign #${c.id} "${c.title}" [${c.phase}] ${c.phase_reason}`);
  console.log(`    charity ${c.creator}   target ${gen(c.target)}   donated ${gen(c.total_donated)} by ${c.donor_count}   refunded ${gen(c.total_refunded)}   withdrawn ${c.withdrawn}`);
  for (const r of c.reports) console.log(`    report ${r.round}: ${r.url}`);
  for (const j of c.judgements) {
    console.log(`    judgement ${j.round}: ${j.verdict} [${j.rule_codes}] scores ${JSON.stringify(j.scores)} flags ${JSON.stringify(j.flags)}`);
    console.log(`      ${j.summary}`);
  }
  const donors = await readJson("get_donors", [id]);
  for (const d of donors.donors) console.log(`    donor ${d.donor}: gave ${gen(d.donated)}, refunded ${gen(d.refunded)}, claimable ${gen(d.refundable)}`);
  return c;
}

async function printState() {
  const summary = await readJson("get_summary");
  console.log(`\nCharityProof @ ${CONTRACT}`);
  console.log(`  ${summary.campaign_count} campaigns; donated ${gen(summary.total_donated)}, released ${gen(summary.total_released)}, refunded ${gen(summary.total_refunded)}, held ${gen(summary.total_held)}`);
  console.log(`  params: ${JSON.stringify(summary.params)}`);
  const only = Number(process.env.CAMPAIGN_ID || 0);
  if (only) { await printCampaign(only); return; }
  for (const item of (await readJson("list_campaigns", [0, 10])).items.reverse()) await printCampaign(item.id);
}

await printState();
if (READ_ONLY) process.exit(0);
results.runs.push(run);

async function fundThrowaway(address) {
  const r = await fetch(RPC_URL, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sim_fundAccount", params: [address, 10 * 1e18] }) });
  const j = await r.json();
  if (j.error) { console.error("sim_fundAccount failed:", j.error.message); process.exit(1); }
}

function makeActor(label, privateKey, throwaway) {
  const account = createAccount(privateKey);
  return { label, address: account.address, throwaway, client: createClient({ chain: studionet, endpoint: RPC_URL, account }) };
}

const charity = makeActor("charity", BURNER ? generatePrivateKey() : PRIVATE_KEY, BURNER);
const donors = [makeActor("donor 1", generatePrivateKey(), true), makeActor("donor 2", generatePrivateKey(), true)];
console.log("\nCharity:", charity.address, BURNER ? "(throwaway)" : "");
for (const d of donors) console.log(`${d.label}: ${d.address} (throwaway)`);
run.charity = charity.address;
run.charityThrowaway = BURNER;
run.donors = donors.map((d) => d.address);
for (const actor of [charity, ...donors]) {
  if (actor.throwaway) { await fundThrowaway(actor.address); console.log(`  funded ${actor.label} through sim_fundAccount`); }
}

// Send one write, wait for it, and stop the whole run unless it executed
// cleanly. A transaction is never sent twice.
const big = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));
async function balanceOf(address) {
  const r = await fetch(RPC_URL, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [address, "latest"] }) });
  const j = await r.json();
  if (j.error) throw new Error("eth_getBalance failed: " + j.error.message);
  return BigInt(j.result);
}
const sameAddress = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const isExternal = (a) => Number(a.messageType) === Number(MessageType.External);
const describeAllocations = (list) => (list || []).map((a) => ({
  messageType: isExternal(a) ? "External" : "Internal", recipient: a.recipient, budget: String(a.budget ?? 0),
  callKey: a.callKey, onAcceptance: a.onAcceptance, feeParamsBytes: a.feeParams ? (String(a.feeParams).length - 2) / 2 : 0 }));

// Fees for a write that makes the contract pay `payee`. Returns the fees
// and a plain description of their shape for the record.
async function payoutFees(client, est, payee) {
  const simulated = est.messageAllocations || [];
  const funded = simulated.some((a) => isExternal(a) && sameAddress(a.recipient, payee) && BigInt(a.budget ?? 0) > 0n);
  if (funded && PAYOUT_FEES !== "explicit") {
    return { form: "simulated preset", fees: { distribution: est.distribution, messageAllocations: simulated, feeValue: est.feeValue } };
  }
  // By hand: one External allocation for the payee at the root of the fee
  // tree. A plain transfer carries no calldata, so its call key is the
  // unnamed (all-zero) key. The budget covers the external gas limit at the
  // capped receipt gas price; what is not used is refunded.
  const gasLimit = EXTERNAL_GAS_LIMIT;
  const maxGasPrice = BigInt(est.distribution.receiptFeeMaxGasPrice);
  const allocation = {
    messageType: MessageType.External,
    recipient: payee,
    callKey: deriveExternalMessageCallKey(),
    budget: gasLimit * maxGasPrice,
    feeParams: encodeExternalMessageFeeParams({ gasLimit, maxGasPrice }),
  };
  const withMessage = await client.estimateTransactionFees({
    executionBudgetPerRound: est.distribution.executionBudgetPerRound,
    messageAllocations: [allocation],
  });
  return { form: "hand-set external allocation",
    fees: { distribution: withMessage.distribution, messageAllocations: [allocation], feeValue: withMessage.feeValue } };
}

async function send(actor, label, functionName, args, value = 0n, payout = null) {
  const { client } = actor;
  let est;
  let simulatedOk = true;
  try {
    est = await client.estimateTransactionFeesForWrite({ address: CONTRACT, functionName, args, value });
  } catch (e) {
    simulatedOk = false;
    console.log(`  (fee simulation unavailable for ${label}: ${String(e.message).slice(0, 100)}; using the default estimate)`);
    est = await client.estimateTransactionFees();
  }
  let fees = { distribution: est.distribution, feeValue: est.feeValue };
  if (est.messageAllocations) fees.messageAllocations = est.messageAllocations;
  let proof = null;
  if (payout) {
    const chosen = await payoutFees(client, est, payout.payee);
    fees = chosen.fees;
    proof = {
      payee: payout.payee, amount: payout.amount.toString(), feesForm: chosen.form, feeSimulationWorked: simulatedOk,
      simulatedAllocations: describeAllocations(est.messageAllocations),
      sent: { feeValue: String(fees.feeValue), totalMessageFees: String(fees.distribution.totalMessageFees),
        executionBudgetPerRound: String(fees.distribution.executionBudgetPerRound), allocations: describeAllocations(fees.messageAllocations) },
      before: { payee: (await balanceOf(payout.payee)).toString(), contract: (await balanceOf(CONTRACT)).toString() },
    };
    console.log(`    payout fees: ${chosen.form}; simulated allocations ${JSON.stringify(proof.simulatedAllocations)}`);
    console.log(`    sent allocations ${JSON.stringify(proof.sent.allocations)} totalMessageFees ${proof.sent.totalMessageFees} feeValue ${proof.sent.feeValue}`);
    console.log(`    before: payee ${gen(proof.before.payee)}, contract ${gen(proof.before.contract)}`);
  }
  const hash = await client.writeContract({ address: CONTRACT, functionName, args, value, fees });
  console.log(`  ${label}: ${hash}`);
  const step = { label, functionName, from: actor.address, value: value.toString(), tx: hash };
  if (proof) step.payout = proof;
  run.steps.push(step);
  await save();
  try {
    await client.waitForTransactionReceipt({ hash, status: TransactionStatus.FINALIZED, retries: 150, interval: 5000 });
  } catch (e) {
    console.log(`  wait problem (${String(e.message).slice(0, 100)}); reading the transaction directly`);
  }
  let t = null;
  for (let i = 0; i < 6 && !t; i++) {
    try { t = await client.getTransaction({ hash }); } catch { await sleep(5000); }
  }
  step.status = t?.statusName; step.result = t?.result_name; step.execution = t?.txExecutionResultName;
  console.log(`    status ${step.status}, result ${step.result}, execution ${step.execution}`);
  await save();
  if (step.execution !== "FINISHED_WITH_RETURN") throw new Error(`${label} did not execute cleanly (${step.execution}); stopping`);
  if (proof) await provePayout(step, proof, t, sameAddress(actor.address, proof.payee));
  return step;
}

// A payout is proven by balances, never by contract state: the payee's
// balance must rise by the amount (less the fee the payee paid for this
// very transaction, when the payee sent it) and the contract's must fall.
async function provePayout(step, proof, t, payeeIsSender) {
  const acc = t?.data?.fee_accounting || {};
  const netFee = payeeIsSender ? BigInt(acc.paid_fee_value ?? 0) - BigInt(acc.total_refunded ?? 0) : 0n;
  proof.tx = big({
    messages: t?.messages, triggeredTransactions: t?.triggered_transactions,
    messageValueEffects: acc.message_value_effects, externalMessageEvents: acc.external_message_events,
    externalMessageFeePayouts: acc.external_message_fee_payouts, messageFeeConsumed: acc.message_fee_consumed,
    messageFeeBudget: acc.message_fee_budget, paidFeeValue: acc.paid_fee_value, totalRefunded: acc.total_refunded,
    maxMessagesPerTx: acc.policy_snapshot?.max_messages_per_tx,
  });
  proof.netFeePaidByPayee = netFee.toString();
  const amount = BigInt(proof.amount);
  let payee, contract, arrived;
  for (let i = 0; i < 10; i++) {            // the external message lands at finalization; allow it a moment
    payee = await balanceOf(proof.payee);
    contract = await balanceOf(CONTRACT);
    arrived = payee - BigInt(proof.before.payee) + netFee;
    if (BigInt(proof.before.contract) - contract === amount && arrived >= amount) break;
    await sleep(10000);
  }
  proof.after = { payee: payee.toString(), contract: contract.toString() };
  proof.payeeGained = arrived.toString();
  proof.contractLost = (BigInt(proof.before.contract) - contract).toString();
  const effects = Object.values(proof.tx.messageValueEffects || {});
  proof.skipped = effects.length ? effects.some((e) => e.skipped) : null;
  // Fee refunds settle in more than one step (the unused external-message
  // budget comes back separately), so the payee's rise is checked as a
  // range: the whole amount, less at most the fee deposit the payee paid.
  const delta = payee - BigInt(proof.before.payee);
  const deposit = payeeIsSender ? BigInt(acc.paid_fee_value ?? 0) : 0n;
  proof.payeeBalanceChange = delta.toString();
  proof.arrived = proof.skipped === false && BigInt(proof.contractLost) === amount && delta <= amount && delta >= amount - deposit;
  console.log(`    after:  payee ${gen(payee)}, contract ${gen(contract)}`);
  console.log(`    payee gained ${gen(arrived < 0n ? 0n : arrived)} (fee paid by payee ${netFee} wei), contract lost ${gen(proof.contractLost)}, message skipped: ${proof.skipped}`);
  console.log(`    PAYOUT ${proof.arrived ? "ARRIVED" : "DID NOT ARRIVE"}`);
  await save();
  if (!proof.arrived) throw new Error(`${step.label}: the contract recorded the payout but the GEN did not arrive; stopping`);
}

async function waitForPhase(id, wanted, maxSeconds) {
  const until = Date.now() + maxSeconds * 1000;
  for (;;) {
    const phase = await read("get_phase", [id]);
    if (wanted.includes(phase)) return phase;
    if (Date.now() > until) throw new Error(`campaign ${id} is still ${phase}; expected ${wanted.join(" or ")}`);
    await sleep(10000);
  }
}

// 1. The charity opens a campaign.
console.log(`\n[create] target ${TARGET_GEN} GEN, windows ${FUNDING_SECS}s / ${REPORT_SECS}s / ${JUDGING_SECS}s`);
const before = Number(await read("get_campaign_count"));
await send(charity, "create_campaign", "create_campaign",
  [TITLE, MILESTONE, BigInt(TARGET_GEN) * GEN, FUNDING_SECS, REPORT_SECS, JUDGING_SECS]);
const id = Number(await read("get_campaign_count"));
if (id !== before + 1) throw new Error("create_campaign did not take effect, or another campaign raced this one");
const created = await readJson("get_campaign", [id]);
if (created.creator.toLowerCase() !== charity.address.toLowerCase() || created.milestone !== MILESTONE) {
  throw new Error("campaign read-back does not match");
}
run.campaignId = id;
console.log(`    campaign id ${id}, funding ends ${new Date(created.funding_end * 1000).toISOString()}`);

// 2. Two donors lock GEN. The value travels with the call.
for (let i = 0; i < donors.length; i++) {
  console.log(`\n[donate] ${donors[i].label} gives ${gen(DONATIONS[i])}`);
  const step = await send(donors[i], `donate (${donors[i].label})`, "donate", [id], DONATIONS[i]);
  const mine = await readJson("get_donation", [id, asAddress(donors[i].address)]);
  if (BigInt(mine.donated) !== DONATIONS[i]) throw new Error("donation read-back does not match");
  step.donation = mine;
  await save();
}
const expected = DONATIONS.reduce((a, b) => a + b, 0n);
if (BigInt((await readJson("get_campaign", [id])).total_donated) !== expected) throw new Error("campaign total does not match the donations");

// 3. Wait for the funding window to close, then the charity posts the report.
console.log("\n[wait] for the funding window to close");
await waitForPhase(id, ["REPORTING"], FUNDING_SECS + 120);
console.log(`\n[report] ${REPORT_URL}`);
await send(charity, "post_report (1)", "post_report", [id, REPORT_URL]);

// 4. Anyone may ask for the judgement; here donor 1 does.
async function judgeNow(round) {
  console.log(`\n[judge] round ${round}`);
  const step = await send(donors[0], `judge (${round})`, "judge", [id]);
  const all = await readJson("get_judgements", [id]);
  const j = all[all.length - 1];
  if (!j || j.round !== round) throw new Error("judgement read-back does not match");
  step.judgement = j;
  console.log(`    verdict ${j.verdict} [${j.rule_codes}]  scores ${JSON.stringify(j.scores)}`);
  console.log(`    flags ${JSON.stringify(j.flags)}  markers [${j.manipulation_markers}]`);
  for (const f of j.rule_findings) console.log(`    rule: ${f}`);
  console.log(`    summary: ${j.summary}`);
  await save();
  return j;
}
let judgement = await judgeNow(1);
if (judgement.verdict === "INCONCLUSIVE" && RESUBMIT_URL) {
  console.log(`\n[resubmit] ${RESUBMIT_URL}`);
  await send(charity, "post_report (2)", "post_report", [id, RESUBMIT_URL]);
  judgement = await judgeNow(2);
}

// 5. Settle by the phase the contract reports.
const phase = await read("get_phase", [id]);
console.log(`\n[settle] phase ${phase}`);
if (phase === "RELEASED") {
  const step = await send(charity, "withdraw", "withdraw", [id], 0n, { payee: charity.address, amount: expected });
  const after = await readJson("get_campaign", [id]);
  if (!after.withdrawn || BigInt(after.withdrawn_amount) !== expected) throw new Error("withdrawal read-back does not match");
  step.withdrawn = after.withdrawn_amount;
  console.log(`    charity withdrew ${gen(after.withdrawn_amount)}`);
} else if (phase === "REFUNDING") {
  for (let i = 0; i < donors.length; i++) {
    const step = await send(donors[i], `claim_refund (${donors[i].label})`, "claim_refund", [id], 0n, { payee: donors[i].address, amount: DONATIONS[i] });
    const mine = await readJson("get_donation", [id, asAddress(donors[i].address)]);
    if (BigInt(mine.refunded) !== DONATIONS[i]) throw new Error("refund read-back does not match");
    step.donation = mine;
    console.log(`    ${donors[i].label} got back ${gen(mine.refunded)}`);
  }
} else {
  console.log("    nothing to settle yet: the campaign waits for a resubmitted report or for a deadline.");
  console.log("    Re-run with READ_ONLY=1 later to see the phase; refunds open by themselves when a deadline passes.");
}
run.finalPhase = await read("get_phase", [id]);
await save();

await printState();
run.finishedAt = new Date().toISOString();
await save();
console.log("\nWrote live-results.json");
