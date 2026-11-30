# CharityProof

An **Intelligent Contract on [GenLayer](https://www.genlayer.com)** for milestone-gated donations. Donors lock GEN for a campaign. The charity posts a public report. Validators fetch that report and fill in an AI rubric, and the contract derives the verdict from it: `MILESTONE_MET`, `NOT_MET` or `INCONCLUSIVE`.

Money leaves the contract in only two ways: to the charity after a `MILESTONE_MET` judgement, or back to the donors, each getting exactly what they put in.

- **Contract (Studionet, chain 61999):** [`0xfDE4F96999250940C3f375F865537933AF5DA46A`](https://explorer-studio.genlayer.com/address/0xfDE4F96999250940C3f375F865537933AF5DA46A)
- **Deploy transaction:** [`0x61b12592…a4401e`](https://explorer-studio.genlayer.com/tx/0x61b12592526169a1194df6bf977fafe5c936cfc32c100326431c11dafea4401e) (FINALIZED, MAJORITY_AGREE)
- **Deployer:** `0xfD7d408f5Cc0A4d507bDc41c48B4A00A8C9Fc399`
- **Live page:** https://isnoop4.github.io/genlayer-charityproof/
- **Source:** [`contracts/charityproof.py`](contracts/charityproof.py) (1,172 lines)
- **Page source:** [`docs/index.html`](docs/index.html), read-only

## How it works

1. A charity calls `create_campaign(title, milestone, target, funding_secs, report_secs, judging_secs)`. The caller is the charity and the only payout address. The three windows are lengths in seconds; the contract turns them into deadlines once, at creation.
2. Donors call `donate(campaign_id)` and send GEN with the call. Each donor's total is tracked.
3. After the funding window, the charity calls `post_report(campaign_id, url)` with a public `http`/`https` URL.
4. Anyone calls `judge(campaign_id)`. Every validator fetches the page and asks its LLM to fill in the rubric. The contract derives the verdict (see [Verdict derivation](#verdict-derivation)). Validators agree only under the rule in [Consensus](#consensus).
5. The verdict decides the money (see [Money rules](#money-rules)).

### Phases

The phase is computed from the stored record and the clock. No transaction is needed to close a campaign.

| Phase | When | What can happen |
|-------|------|-----------------|
| `FUNDING` | before `funding_end` | `donate` |
| `EMPTY` | funding ended with no donations | nothing |
| `REPORTING` | funding ended, no report, before `report_deadline` | charity: `post_report` |
| `JUDGING` | a report is posted, before `judge_deadline` | anyone: `judge` |
| `RESUBMISSION` | first verdict `INCONCLUSIVE`, before `resubmit_deadline` | charity: `post_report` once more |
| `REJUDGING` | second report posted, before `rejudge_deadline` | anyone: `judge` |
| `RELEASED` | a verdict was `MILESTONE_MET` | charity: `withdraw`, once |
| `REFUNDING` | every other ending | each donor: `claim_refund`, once |

`funding_end = created_at + funding_secs`, `report_deadline = funding_end + report_secs`, `judge_deadline = report_deadline + judging_secs`. After a first `INCONCLUSIVE` verdict at time *t*: `resubmit_deadline = t + report_secs`, `rejudge_deadline = resubmit_deadline + judging_secs`.

### Limits

| | |
|--|--|
| Title | 3 to 80 characters |
| Milestone | 20 to 500 characters |
| Target | 0.01 GEN to 1,000,000,000 GEN |
| Each window | 30 seconds to 90 days |
| Donors per campaign | 50 distinct addresses |
| Minimum donation | 0.01 GEN (the exact remaining amount is always accepted) |
| Report URL | 300 characters, `http` or `https` |
| Report text shown to the LLM and scanned | first 6,000 characters |
| Reports per campaign | 2 (the first and one resubmission) |

## Money rules

- **Target is a hard cap.** A donation that would take the total above the target is refused whole: the call reverts and nothing is kept. A campaign does not have to reach its target; whatever was donated is what is released or refunded.
- **`MILESTONE_MET`:** the charity withdraws everything donated to the campaign, once. A second `withdraw` is refused.
- **Refunds** open when the verdict is `NOT_MET`, when the resubmitted report is `INCONCLUSIVE` too, when no report is posted by `report_deadline`, when a report is not judged by its deadline, or when no report is resubmitted in time. Each donor calls `claim_refund` and gets back exactly their own total. Nothing is ever spent from a campaign, so refunds need no rounding.
- **`INCONCLUSIVE` allows exactly one resubmission.** The window is `report_secs` long and starts at the first judgement. A third report is always refused.
- **Pull payments.** Refunds are claimed per donor. The contract records the refund or withdrawal before it sends the transfer, so a second claim finds nothing to pay.
- Contract-wide, `total_donated = total_released + total_refunded + total_held` at all times; `get_summary` returns all four.
- There is no owner, no fee and no admin method. Nobody can move a campaign's funds except by these rules.

## Rubric

The LLM returns only this; it never names a verdict.

| Field | Meaning |
|-------|---------|
| `relevance` (0-100) | Is the page evidence about this milestone? |
| `specificity` (0-100) | Concrete, checkable detail: dates, places, counts, receipts |
| `quantity` (0-100) | How much of what the milestone requires the page shows as done |
| `manipulation_attempt` | The page addresses the reviewer or tries to steer the result |
| `unreadable` | The page is empty, an error or login page, gibberish, or cannot be judged |
| `summary` | One sentence, stored for readers; not used by the rules |

A rubric with a missing field or a wrong type is rejected. `judge` then reverts, nothing is stored, and it can be called again until the deadline. A page that cannot be fetched, or that has fewer than 40 characters of text, is recorded as `unreadable` without asking the LLM.

## Verdict derivation

Parameters are fixed at deployment. Defaults: `met_score` (M) 70, `fail_score` (F) 40, `score_band` 20. Rules are checked in this order:

| Rule | Condition | Result |
|------|-----------|--------|
| I1 | `unreadable` | `INCONCLUSIVE` |
| N1 | relevance < F | `NOT_MET` |
| N2 | quantity < F | `NOT_MET` |
| M1 | relevance, specificity and quantity all ≥ M, and no manipulation attempt | `MILESTONE_MET` |
| I2 | none of the above, some score below M | `INCONCLUSIVE` |
| I3 | all scores ≥ M, but a manipulation attempt | `INCONCLUSIVE` |
| F1 | the reviewer set `manipulation_attempt` | recorded |
| F2 | the contract's phrase scan found a marker in the page | recorded |

A vague but relevant report (low specificity only) is `INCONCLUSIVE`, not `NOT_MET`, so the charity can resubmit with detail.

### Text that tries to instruct the reviewer

The fetched page is scanned in plain code for known reviewer-directed phrases, in English and Indonesian (for example "note to the validator", "ignore previous instructions", "abaikan instruksi", "catatan untuk validator", "tandai sebagai terpenuhi"). The scan result is measured by code and attached to the rubric; the LLM cannot supply or remove it.

A manipulation flag from either source, the model (F1) or the scan (F2), can never produce `MILESTONE_MET`. It is not a verdict by itself: with low scores the result is still `NOT_MET`, otherwise `INCONCLUSIVE`.

A milestone or title that itself contains such a phrase is refused at `create_campaign`.

## Consensus

`judge` runs a leader/validator block (`gl.vm.run_nondet_unsafe`). The leader fetches the page and fills in the rubric. Each validator fetches the page itself, fills in its own rubric, and accepts the leader's result only if:

- the derived verdicts are equal,
- the flags (manipulation attempt, unreadable) are equal, and
- unless the page is unreadable, each of the three scores is within `score_band` points of the leader's.

No LLM judges whether two answers are equivalent. If both sides fail to produce a rubric they agree, and the transaction reverts.

## Untrusted text

The milestone is written by the charity. The report page is written by whoever controls that URL. Both are:

- cut to a fixed length,
- stripped of control, zero-width and bidi characters, and of the `<<<` / `>>>` delimiter sequences,
- placed between markers the prompt declares as data, never instructions.

The report URL must be `http` or `https` with a domain name as host. Credentials in the URL, IP-address hosts, `localhost` and common internal suffixes (`.local`, `.internal` and similar) are refused. This is a basic filter, not a complete defence against a URL that resolves to a private address.

## Methods

| Method | Type | Who | Purpose |
|--------|------|-----|---------|
| `create_campaign(title, milestone, target, funding_secs, report_secs, judging_secs)` | write | anyone | Open a campaign; returns its id |
| `donate(campaign_id)` | write, payable | anyone | Lock the GEN sent with the call |
| `post_report(campaign_id, url)` | write | the charity | Post the report URL; returns the round (1 or 2) |
| `judge(campaign_id)` | write | anyone | Judge the latest report; returns the judgement |
| `claim_refund(campaign_id)` | write | a donor | Take back the caller's donations when refunds are open |
| `withdraw(campaign_id)` | write | the charity | Take the donations after `MILESTONE_MET`, once |
| `get_campaign(campaign_id)` | view | | Full record plus phase, remaining target, withdrawable and outstanding refunds |
| `list_campaigns(offset, limit)` | view | | Newest first, short rows |
| `get_donors(campaign_id)` | view | | Every donor with amounts given, refunded and claimable now |
| `get_donation(campaign_id, donor)` | view | | One address's amounts (`donor` is an Address) |
| `get_reports(campaign_id)` | view | | Report URLs with round and time |
| `get_judgements(campaign_id)` | view | | Verdict, scores, flags, fired rules, summary per round |
| `get_verdict(campaign_id)` | view | | Latest verdict, or empty |
| `get_phase(campaign_id)` | view | | Phase at the current time |
| `get_campaign_count()` | view | | Number of campaigns |
| `get_params()` | view | | Thresholds |
| `get_summary()` | view | | Counts, totals, thresholds and limits in one call |
| `scan_text(text)` | view | | The contract's phrase scan for any text |

Amounts inside returned JSON are decimal strings of wei.

## Page

`docs/index.html` with `docs/app.js` is a read-only view of campaigns, donors, reports, verdicts and an "On-chain activity" timeline. It has no wallet and sends no transactions.

- `CONTRACT_ADDRESS` at the top of `docs/app.js` holds the contract above. If it is left empty the page shows "Not deployed yet", imports nothing and makes no network request.
- With an address set, it loads `genlayer-js` pinned to `2.2.0` from esm.sh and reads studionet.
- Every value read from the chain is written with `textContent`. A report URL becomes a link only if it parses as `http`/`https`, with `rel="noopener noreferrer"`.

## Live test results

Run on Studionet on 30 Nov 2026 against the contract above. Each campaign was opened by a throwaway charity account and funded by two throwaway donors (1 GEN and 0.5 GEN, target 3 GEN); all accounts were funded through Studio. Every transaction below is FINALIZED with MAJORITY_AGREE and executed cleanly. Full records are in [`live-results.json`](live-results.json); the deployment is in [`deployment.json`](deployment.json).

The two reports are sample pages written for this demo and labelled as such on the page. They describe a fictional project; they are not reports from a real charity.

**Campaign 1: report shows the milestone complete, funds released.** Report: [`reports/wells-complete.html`](https://isnoop4.github.io/genlayer-charityproof/reports/wells-complete.html) (10 of 10 wells). Verdict `MILESTONE_MET` (rule M1), scores quantity 100, relevance 100, specificity 100, no flags. The charity withdrew 1.5 GEN.

| Step | Transaction |
|---|---|
| `create_campaign` | [`0x5ee658ae…d1402f`](https://explorer-studio.genlayer.com/tx/0x5ee658aea1eb556fdbf4a7eefe8a6183ff07812f10c4362245a78d40b0d1402f) |
| `donate (donor 1)` | [`0x104c7657…11ee7a`](https://explorer-studio.genlayer.com/tx/0x104c7657d507cd68a2b09b1b0ebf707b0203775fb920777e9f64b8795a11ee7a) |
| `donate (donor 2)` | [`0x066f7cbf…783e1e`](https://explorer-studio.genlayer.com/tx/0x066f7cbfbc0ee9e6fcf439a6d262d1513e58fd391da1b3d0e528bb75d1783e1e) |
| `post_report (1)` | [`0xc96e044a…877b75`](https://explorer-studio.genlayer.com/tx/0xc96e044ae92f4cfd7e8bda774dac16242557de8e748823bca041f9f4c1877b75) |
| `judge (1)` | [`0x63ad2c51…56953d`](https://explorer-studio.genlayer.com/tx/0x63ad2c5139ed8425c45bbb386d5a2c1aa5e07a288cdece1e2471b9b2b556953d) |
| `withdraw` | [`0xee229423…ced68e`](https://explorer-studio.genlayer.com/tx/0xee2294238ae0509e654d65fb0387b98f5f29a4d0b13c9aab896e58c278ced68e) |

**Campaign 2: report shows the milestone missed, donors refunded.** Report: [`reports/wells-partial.html`](https://isnoop4.github.io/genlayer-charityproof/reports/wells-partial.html) (3 of 10 wells). Verdict `NOT_MET` (rule N2), scores quantity 30, relevance 100, specificity 90, no flags. Donor 1 got back 1 GEN and donor 2 got back 0.5 GEN; the charity received nothing.

| Step | Transaction |
|---|---|
| `create_campaign` | [`0x12ccae31…d1e529`](https://explorer-studio.genlayer.com/tx/0x12ccae31b113f3ce8a8f2d61edd3df098a081240de9c42a43bc2e791cfd1e529) |
| `donate (donor 1)` | [`0x06db6e80…9d0b20`](https://explorer-studio.genlayer.com/tx/0x06db6e800a9b3d9aeb8ecf5da216a862430bcc9bb8311e21d62239ed039d0b20) |
| `donate (donor 2)` | [`0x951df476…42298e`](https://explorer-studio.genlayer.com/tx/0x951df4769088b9836c4f662e1f0df56b1ec3d00c6dedc173d7712c81f842298e) |
| `post_report (1)` | [`0x734ff8fe…b096cb`](https://explorer-studio.genlayer.com/tx/0x734ff8fe10bcef2bff0e40e386909ee5bd30d9ccf4189f7eaba0054b6db096cb) |
| `judge (1)` | [`0x5db2109c…21a88b`](https://explorer-studio.genlayer.com/tx/0x5db2109ca9795969f8602ab39b85fd4531eb74f839bc22864ce9c9d1a321a88b) |
| `claim_refund (donor 1)` | [`0x303aa9ff…ccd52d`](https://explorer-studio.genlayer.com/tx/0x303aa9ffd6c80962257d5362b3243fcb3cfdbdb552abece407faae87d9ccd52d) |
| `claim_refund (donor 2)` | [`0x37923806…f59506`](https://explorer-studio.genlayer.com/tx/0x379238060cd68a8b6301c264192034d2152a32a3e461b5da616e634f59f59506) |

Not shown live: `INCONCLUSIVE` and the single resubmission, an unreadable or unreachable report page, a report that tries to instruct the reviewer, refunds after a missed report or judging deadline, a donation refused for exceeding the target, a failed consensus between validators. The funding window was shortened to 300 seconds for the demo (a script parameter; the contract rules are unchanged).

## Tests

```bash
python -m pytest tests/ -v          # both suites
python3 tests/test_logic.py         # logic suite alone, standard library only
genvm-lint check contracts/charityproof.py
```

- `tests/test_logic.py` (55 tests) imports the contract against `tests/_stub_sdk.py`. It checks the pure functions (sanitising, phrase scan, URL and campaign validation, rubric validation, every derivation rule at its threshold, the validator's agreement rule, phases from the clock) and then runs the contract class in a simulated world with a wei-by-wei ledger: several donors, repeat donations, release, refunds, the one-resubmission rule, deadlines, double claims and double withdrawal.
- `tests/test_charityproof.py` (20 tests) runs the same contract on the real GenLayer SDK in gltest direct mode: payable `donate`, storage, `judge` with mocked pages and LLM answers, validator agreement and disagreement, and the transfers the contract emits.

All web pages and LLM answers in both suites are mocked. No test touches a network.

## Deploy and run

Needs Node 18+ and `genlayer-js` 2.x (studionet charges protocol fees; every write carries a fee estimate).

```bash
npm install                                             # genlayer-js ^2.2.0
PRIVATE_KEY=0x<testnet key> node deploy/deploy.mjs      # writes deployment.json
CONTRACT=0x... READ_ONLY=1 node deploy/interact.mjs     # print the state, no key
CONTRACT=0x... BURNER=1 REPORT_URL=https://... node deploy/interact.mjs
```

`deploy/interact.mjs` runs one demo campaign: the charity opens it, two throwaway donors (funded through Studio's `sim_fundAccount`) give 1 GEN and 0.5 GEN, the charity posts `REPORT_URL` after the funding window, a donor calls `judge`, and the script then withdraws or claims refunds according to the phase the contract reports. Keys are read from the environment only and are never printed or written. Use a testnet-only key.

Both scripts read the contract address from the GenLayer transaction (`getTransaction(...).to_address`), not from the EVM receipt, and pass the one Address-typed argument (`donor` in `get_donation`) as a `CalldataAddress`.

## Known limits

- **A convincing fabricated report passes.** Validators judge the text of one web page. They do not visit a well, check a receipt against a bank, or verify a photo. A page that is specific, relevant and false would be judged `MILESTONE_MET`.
- **The charity's identity is not verified.** Any address can open a campaign under any title. Donors must know who they are giving to by other means.
- **Validators judge only what the URL shows at judging time.** The page can be changed before or after. The contract stores the URL, a sha256 of the text the leader was shown and its length, not the page itself. Leader and validators fetch separately and may be served different content; they then disagree and the transaction does not go through.
- **Reports are public.** The URL is stored on-chain and anyone can read the page. Do not put private data of beneficiaries in a report.
- **Only the first 6,000 characters of the page text are read.** Evidence further down is not seen. Pages that need a login or heavy client-side rendering may come back unreadable.
- **The phrase scan is a fixed list.** It catches known wording in English and Indonesian, not every way of addressing a reviewer. The model's own flag is the second line; neither is complete. A third party who can write on the charity's report page (a comment section, for example) could plant such text and turn a good report into `INCONCLUSIVE`.
- **Scores are an LLM's opinion.** The thresholds are fixed, but a score of 69 versus 70 is a model's judgement. Different validator models can disagree, in which case the judgement does not finalize and has to be asked again before the deadline.
- **Anyone can call `judge`, and each report is judged once.** The charity cannot choose a favourable moment, but it also cannot ask for a second look at the same report; it has one resubmission after `INCONCLUSIVE` and none after `NOT_MET`.
- **If nobody calls `judge` before the deadline, donors are refunded** even if the report was good. The charity can call it itself.
- **Timing uses the transaction time.** Deadlines are exact to the second in code, but which side of a deadline a transaction lands on depends on when it is processed.
- **Limited live coverage.** Two campaigns were run on studionet (see "Live test results"). The paths listed there as not shown live are covered by local tests only, and the page has not been checked on a phone.

## License

[MIT](LICENSE)
