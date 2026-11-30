// CharityProof read-only page.
//
// Rules this file keeps:
//   - every piece of text that comes from the chain is written with
//     textContent; no markup is ever built from it
//   - a report URL becomes a link only if it parses as http(s); links get
//     rel="noopener noreferrer"
//   - while CONTRACT_ADDRESS is empty nothing is imported and no network
//     request is made
//   - it only reads: no wallet, no key, no transaction

// Set this to the deployed contract (0x + 40 hex). Empty = not deployed yet.
const CONTRACT_ADDRESS = "0xBE584578A80337Aa73090909cB5Ba9A79F3ea50a";
const RPC_URL = "https://studio.genlayer.com/api";
const EXPLORER = "https://explorer-studio.genlayer.com";
// Pinned exactly; do not use an unversioned or "latest" URL.
const SDK_URL = "https://esm.sh/genlayer-js@2.2.0";
const SDK_CHAINS_URL = "https://esm.sh/genlayer-js@2.2.0/chains";
const PAGE_SIZE = 6;

const GEN = 10n ** 18n;
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- DOM helpers
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function httpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

// A link for http(s) URLs, plain text for anything else.
function linkOrText(value) {
  const url = httpUrl(value);
  if (!url) return el("span", "mono", value);
  const a = el("a", "mono", value);
  a.href = url.href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

function isAddress(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function addressNode(value) {
  if (!isAddress(value)) return el("span", "mono", value);
  const a = el("a", "mono", value.slice(0, 8) + "..." + value.slice(-6));
  a.href = EXPLORER + "/address/" + value;
  a.title = value;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

// ---------------------------------------------------------------- formatting
function gen(wei) {
  let v;
  try { v = BigInt(String(wei)); } catch { return "? GEN"; }
  const whole = v / GEN;
  const frac = (v % GEN).toString().padStart(18, "0").slice(0, 4).replace(/0+$/, "");
  return whole.toString() + (frac ? "." + frac : "") + " GEN";
}

function when(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "-";
  return new Date(n * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function percent(part, whole) {
  try {
    const p = BigInt(String(part));
    const w = BigInt(String(whole));
    if (w <= 0n) return 0;
    const value = Number((p * 1000n) / w) / 10;
    return Math.max(0, Math.min(100, value));
  } catch {
    return 0;
  }
}

const PHASE_KIND = {
  FUNDING: "plain", EMPTY: "plain", REPORTING: "wait", JUDGING: "wait", RESUBMISSION: "wait",
  REJUDGING: "wait", RELEASED: "ok", REFUNDING: "bad",
};
const VERDICT_KIND = { MILESTONE_MET: "ok", NOT_MET: "bad", INCONCLUSIVE: "wait" };

function badge(text, kind) {
  return el("span", "badge " + (kind || "plain"), text);
}

// ---------------------------------------------------------------- status box
function showStatus(lines, isError) {
  const box = $("status");
  clear(box);
  box.className = "notice" + (isError ? " error" : "");
  for (const line of lines) box.appendChild(el("p", null, line));
  $("status-section").hidden = false;
}

function hideStatus() {
  $("status-section").hidden = true;
}

// ---------------------------------------------------------------- rendering
function stat(label, value) {
  const box = el("div", "stat");
  box.appendChild(el("div", "label", label));
  box.appendChild(el("div", "value", value));
  return box;
}

function renderOverview(summary) {
  const stats = $("stats");
  clear(stats);
  stats.appendChild(stat("Campaigns", summary.campaign_count));
  stats.appendChild(stat("Donated", gen(summary.total_donated)));
  stats.appendChild(stat("Held now", gen(summary.total_held)));
  stats.appendChild(stat("Released", gen(summary.total_released)));
  stats.appendChild(stat("Refunded", gen(summary.total_refunded)));
  const p = summary.params || {};
  stats.appendChild(stat("Met / fail / band", [p.met_score, p.fail_score, p.score_band].join(" / ")));
  const line = $("contract-line");
  clear(line);
  line.appendChild(document.createTextNode("Contract "));
  line.appendChild(addressNode(CONTRACT_ADDRESS));
  line.appendChild(document.createTextNode(" on studionet. Read at " + when(summary.now) + "."));
  $("overview-section").hidden = false;
}

function keyValue(table, key, valueNode) {
  const tr = el("tr");
  tr.appendChild(el("th", null, key));
  const td = el("td");
  if (typeof valueNode === "string" || typeof valueNode === "number") td.textContent = String(valueNode);
  else td.appendChild(valueNode);
  tr.appendChild(td);
  table.appendChild(tr);
}

function renderJudgement(j) {
  const box = el("div", "card");
  const head = el("div", "row");
  head.appendChild(el("h3", null, "Judgement, round " + j.round));
  head.appendChild(badge(j.verdict, VERDICT_KIND[j.verdict]));
  head.appendChild(el("span", "small muted", when(j.judged_at)));
  box.appendChild(head);

  const scores = el("div", "scores");
  for (const name of ["relevance", "specificity", "quantity"]) {
    const cell = el("div", "score");
    cell.appendChild(el("div", "small muted", name));
    cell.appendChild(el("div", "n", j.scores ? j.scores[name] : "-"));
    scores.appendChild(cell);
  }
  box.appendChild(scores);

  const flags = j.flags || {};
  const flagRow = el("div", "row small");
  flagRow.appendChild(badge(flags.manipulation_attempt ? "manipulation attempt" : "no manipulation flag",
    flags.manipulation_attempt ? "bad" : "plain"));
  flagRow.appendChild(badge(flags.unreadable ? "unreadable" : "readable", flags.unreadable ? "wait" : "plain"));
  if (flags.manipulation_by_reviewer) flagRow.appendChild(el("span", "muted", "flagged by the reviewer model (F1)"));
  if (flags.manipulation_by_scan) flagRow.appendChild(el("span", "muted", "found by the contract's phrase scan (F2)"));
  box.appendChild(flagRow);

  if (j.summary) box.appendChild(el("p", "small", j.summary));
  const findings = el("ul", "plain small muted");
  for (const f of j.rule_findings || []) findings.appendChild(el("li", null, f));
  box.appendChild(findings);
  if ((j.manipulation_markers || []).length) {
    box.appendChild(el("div", "subhead", "Phrases found"));
    const list = el("ul", "plain small mono");
    for (const m of j.manipulation_markers) list.appendChild(el("li", null, m));
    box.appendChild(list);
  }
  const meta = el("p", "small muted");
  meta.appendChild(document.createTextNode("Asked by "));
  meta.appendChild(addressNode(j.judged_by));
  meta.appendChild(document.createTextNode(". Report "));
  meta.appendChild(linkOrText(j.url));
  if (j.report_hash) meta.appendChild(document.createTextNode(" (sha256 of the text shown to the leader: " + j.report_hash.slice(0, 18) + "..., " + j.report_chars + " chars)"));
  box.appendChild(meta);
  return box;
}

function renderCampaign(c, donors) {
  const card = el("article", "card");
  const head = el("div", "row");
  head.appendChild(el("h3", null, "#" + c.id + " " + c.title));
  head.appendChild(badge(c.phase, PHASE_KIND[c.phase]));
  if (c.latest_verdict) head.appendChild(badge(c.latest_verdict, VERDICT_KIND[c.latest_verdict]));
  card.appendChild(head);
  card.appendChild(el("p", "milestone", c.milestone));
  card.appendChild(el("p", "small muted", c.phase_reason));

  const bar = el("div", "bar");
  const fill = el("div");
  fill.style.width = percent(c.total_donated, c.target) + "%";
  bar.appendChild(fill);
  card.appendChild(bar);
  card.appendChild(el("p", "small", gen(c.total_donated) + " of " + gen(c.target) + " from " + c.donor_count +
    (c.donor_count === 1 ? " donor" : " donors")));

  const table = el("table");
  keyValue(table, "Charity", addressNode(c.creator));
  keyValue(table, "Opened", when(c.created_at));
  keyValue(table, "Funding ends", when(c.funding_end));
  keyValue(table, "Report due", when(c.report_deadline));
  keyValue(table, "Judge by", when(c.judge_deadline));
  if (Number(c.resubmit_deadline) > 0) {
    keyValue(table, "Resubmit by", when(c.resubmit_deadline));
    keyValue(table, "Re-judge by", when(c.rejudge_deadline));
  }
  if (c.withdrawn) keyValue(table, "Withdrawn", gen(c.withdrawn_amount) + " on " + when(c.withdrawn_at));
  else if (c.phase === "RELEASED") keyValue(table, "Withdrawable", gen(c.withdrawable));
  if (c.phase === "REFUNDING") {
    keyValue(table, "Refunded", gen(c.total_refunded));
    keyValue(table, "Still claimable", gen(c.refunds_outstanding));
  }
  card.appendChild(table);

  card.appendChild(el("div", "subhead", "Reports"));
  if (!(c.reports || []).length) card.appendChild(el("p", "small muted", "No report posted."));
  for (const r of c.reports || []) {
    const p = el("p", "small");
    p.appendChild(document.createTextNode("Round " + r.round + ", " + when(r.posted_at) + ": "));
    p.appendChild(linkOrText(r.url));
    card.appendChild(p);
  }

  for (const j of c.judgements || []) card.appendChild(renderJudgement(j));

  const details = el("details");
  details.appendChild(el("summary", null, "Donors (" + c.donor_count + ")"));
  const list = (donors && donors.donors) || [];
  if (!list.length) details.appendChild(el("p", "small muted", "No donations."));
  else {
    const dt = el("table");
    const hr = el("tr");
    for (const h of ["Donor", "Gave", "Refunded", "Claimable now"]) hr.appendChild(el("th", null, h));
    dt.appendChild(hr);
    for (const d of list) {
      const tr = el("tr");
      const who = el("td");
      who.appendChild(addressNode(d.donor));
      tr.appendChild(who);
      tr.appendChild(el("td", null, gen(d.donated)));
      tr.appendChild(el("td", null, gen(d.refunded)));
      tr.appendChild(el("td", null, gen(d.refundable)));
      dt.appendChild(tr);
    }
    details.appendChild(dt);
  }
  card.appendChild(details);
  return card;
}

function activityOf(c) {
  const events = [];
  events.push({ at: c.created_at, text: "Campaign #" + c.id + " opened: " + c.title });
  for (const r of c.reports || []) events.push({ at: r.posted_at, text: "Campaign #" + c.id + ": report " + r.round + " posted" });
  for (const j of c.judgements || []) {
    events.push({ at: j.judged_at, text: "Campaign #" + c.id + ": report " + j.round + " judged " + j.verdict });
  }
  if (c.withdrawn) events.push({ at: c.withdrawn_at, text: "Campaign #" + c.id + ": charity withdrew " + gen(c.withdrawn_amount) });
  return events;
}

function renderTimeline(campaigns) {
  const list = $("timeline");
  clear(list);
  const events = campaigns.flatMap(activityOf).sort((a, b) => Number(b.at) - Number(a.at));
  if (!events.length) list.appendChild(el("li", "muted", "Nothing has happened yet."));
  for (const e of events.slice(0, 40)) {
    const li = el("li");
    li.appendChild(el("div", "when", when(e.at)));
    li.appendChild(el("div", null, e.text));
    list.appendChild(li);
  }
  $("activity-section").hidden = false;
}

// ---------------------------------------------------------------- chain reads
let client = null;
let shown = [];          // full campaign records currently on the page
let total = 0;

async function connect() {
  if (client) return client;
  const [{ createClient }, { studionet }] = await Promise.all([import(SDK_URL), import(SDK_CHAINS_URL)]);
  client = createClient({ chain: studionet, endpoint: RPC_URL });
  return client;
}

async function readJson(functionName, args) {
  const c = await connect();
  const out = await c.readContract({ address: CONTRACT_ADDRESS, functionName, args: args || [] });
  return JSON.parse(String(out));
}

async function loadPage(offset) {
  const page = await readJson("list_campaigns", [offset, PAGE_SIZE]);
  total = Number(page.total) || 0;
  const holder = $("campaigns");
  for (const item of page.items || []) {
    const id = Number(item.id);
    const [record, donors] = await Promise.all([readJson("get_campaign", [id]), readJson("get_donors", [id])]);
    shown.push(record);
    holder.appendChild(renderCampaign(record, donors));
  }
  if (!shown.length) holder.appendChild(el("p", "notice", "No campaign has been opened on this contract yet."));
  $("more").hidden = shown.length >= total;
  $("campaigns-section").hidden = false;
  renderTimeline(shown);
}

async function refresh() {
  const button = $("refresh");
  button.disabled = true;
  showStatus(["Reading from studionet..."], false);
  try {
    renderOverview(await readJson("get_summary"));
    shown = [];
    clear($("campaigns"));
    await loadPage(0);
    hideStatus();
  } catch (err) {
    showStatus(["Could not read the contract.", String((err && err.message) || err).slice(0, 300)], true);
  } finally {
    button.disabled = false;
  }
}

// ---------------------------------------------------------------- start
function start() {
  if (CONTRACT_ADDRESS === "") {
    showStatus([
      "Not deployed yet.",
      "No contract address is configured for this page, so there is nothing to read and no network request is made. " +
      "After a deployment, set CONTRACT_ADDRESS at the top of app.js.",
    ], false);
    return;
  }
  if (!isAddress(CONTRACT_ADDRESS)) {
    showStatus(["CONTRACT_ADDRESS in app.js is not a valid address (0x + 40 hex). No network request was made."], true);
    return;
  }
  $("refresh").addEventListener("click", refresh);
  $("more").addEventListener("click", async () => {
    const button = $("more");
    button.disabled = true;
    try {
      await loadPage(shown.length);
    } catch (err) {
      showStatus(["Could not load more campaigns.", String((err && err.message) || err).slice(0, 300)], true);
    } finally {
      button.disabled = false;
    }
  });
  refresh();
}

start();
