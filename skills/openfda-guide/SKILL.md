---
name: openfda-guide
description: Query discipline for the openfda_* tools — gates that stop false zeros and misread counts, where NDCs, application numbers, set_ids, K-numbers, and recall numbers come from, and the chains that join them across endpoints. Use before comparing adverse-event counts, concluding a drug or device has no record, or linking recalls, labels, NDCs, shortages, and clearances.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.14"
---

## Scope

openFDA's public API: adverse-event and tobacco problem reports, enforcement reports and device recalls, drug labels (SPL), the NDC Directory and NSDE file, Drugs@FDA, the Orange Book, Complete Response Letters, drug shortages, and 510(k), PMA, classification, and device identifier (UDI) records. From files FDA publishes: the Purple Book (biologics), REMS programs, and the list of AI-enabled devices. There is no exposure data, so no rates, and openFDA's API disclaimer says to treat every result as unvalidated. Trial outcomes, pricing, and prescribing volume are not here.

## Identifiers

| Identifier | Shape | Yielded by | Consumed by |
|:--|:--|:--|:--|
| Product NDC | `69339-364`, hyphenated labeler-product | `openfda_lookup_ndc`, `openfda_drug_profile` identity, `openfda.product_ndc` on shortage and label records | `product_ndc:"…"` in `openfda_lookup_ndc` |
| Package NDC | `69339-364-05` | shortage records, `packaging[].package_ndc` on NDC records | `packaging.package_ndc:"…"` in `openfda_lookup_ndc` |
| Package NDC, 11 digits | `00093171201` | claims data; `package_ndc11` on `openfda_lookup_ndc` with `dataset: "nsde"` | `package_ndc11:"…"` with `dataset: "nsde"` |
| Application number | `ANDA077861`, `NDA…`, `BLA…`; `NDA 210274` on a Complete Response Letter; `210274` on an Orange Book product | `openfda_search_drug_approvals`, `openfda_drug_profile` identity and approval, NDC records, `openfda.application_number` blocks | `openfda_search_drug_approvals`: `application_number:"NDA210274"` on `drugsfda`, `application_number:"NDA 210274"` on `crl`, `products.application_number:"210274"` with `products.application_type:"N"` (`"A"` for an ANDA) on `orangebook`, `application_number:"BLA125057"` on `purplebook`, `products.application_number:"BLA125104"` on `rems` |
| REMS ID | `63` | `dataset: "rems"` records | `rems_id:"63"` with `dataset: "rems"` |
| Device barcode (UDI-DI) | `08717648227325` (GS1); letters and digits (HIBCC, ICCBBA) | the device label; `identifiers[].id` on UDI records | `identifiers.id:"…"` with `pathway: "udi"` or on a `device/udi` count: whole scans and unpadded numbers work there, not on recall `code_info` |
| SPL set ID | UUID | label records, `openfda.spl_set_id` on NDC and shortage records, profile identity | `set_id:"…"` in `openfda_get_drug_label`; openFDA keeps one current label per set |
| K-number / PMA number | `K201189` / `P980040` | `openfda_search_device_clearances`; `k_numbers` / `pma_numbers` on device recall records; `submission_number` on UDI and AI-list records | `k_number:"…"` / `pma_number:"…"` in `openfda_search_device_clearances`. A PMA number matches the original approval and every supplement; originals alone are `pma_number:P* AND NOT supplement_number:S*`. An AI-list `K…` or `DEN…` is a `k_number` on `510k`; `P130020/S005` is `pma_number:"P130020" AND supplement_number:"S005"` on `pma` |
| Product code | 3 letters, e.g. `OLO` | device recall, 510(k), PMA, and classification records | `product_code:"…"` on those endpoints; `openfda_search_device_clearances` with `pathway: "classification"` gives the device type's class and required submission |
| Recall number | `D-321-2016`, `Z-0050-2025` | enforcement records (`recall_number`), device recall records (`product_res_number`), `openfda_drug_profile` `recalls[].recall_number` | `recall_number:"…"` in `openfda_search_recalls`. A device enforcement `recall_number` equals the device recall `product_res_number`, and enforcement `event_id` equals device recall `res_event_number` |

NDCs match only in their hyphenated form: `product_ndc:"69339364"` matches nothing. Look an 11-digit claims-style NDC up as `package_ndc11` with `dataset: "nsde"`, which also holds packages whose listing has ended.

## Gates

**Query syntax**
- Write `AND`, `OR`, and `NOT` in capitals, and parenthesize a query that uses both `AND` and `OR`: openFDA gives them no precedence.
- Check a date field's type and note in `openfda_describe_fields` before filtering on it. Most take `[20240101 TO 20241231]`; shortage dates take `[2024-01-01 TO 2024-12-31]`.
- Read `effectiveQuery` and `notice` with the results. The tools fix a slip with only one sensible reading, and the notice says when openFDA will read your query differently from how it looks.
- [references/query-syntax.md](references/query-syntax.md) has the rest: wildcards, `.exact`, existence tests, refused characters, and the paging and count ceilings.

**Before concluding absence**
A zero or low count is not evidence until each of these has been ruled out. (Counts here are from December 2026.)
1. **Empty or absent `openfda` blocks.** The harmonized `openfda.*` fields exist only where FDA could link the record to a product: `openfda.generic_name` is on 18% of drug enforcement reports, and the block is on 33% of drug labels and 43% of Drugs@FDA applications. Food, cosmetic, animal, tobacco, Orange Book, Complete Response Letter, NSDE, and FDA-file records never carry it. Repeat the search on the record's own field:
   - Recalls: `product_description`. Metformin goes from 40 matches to 91.
   - Labels: `spl_product_data_elements`. For lisinopril it finds 567 labels that have no `openfda.brand_name`, beside the 227 that do.
   - Drugs@FDA: `products.brand_name`, on 99% of applications.
   - Shortages: `generic_name:"<x>" OR openfda.generic_name:"<x>"`. The feed words combinations, salts, and formulations its own way (`Semaglutide Tablet` where the label has `ORAL SEMAGLUTIDE`).
2. **Name field and spelling.** In `drug/event`, `patient.drug.medicinalproduct` is the name as the reporter typed it. For atorvastatin, `medicinalproduct:"atorvastatin"` matches 353,000 reports, `medicinalproduct:"lipitor"` 182,000, `patient.drug.openfda.generic_name:"atorvastatin"` 252,000, and all three together 529,000. Pick one definition, state it, and use the same one for every drug you compare.
3. **Phrase vs `.exact`.** A quoted phrase on a text field matches the words anywhere in a value: `reactionmeddrapt:"liver injury"` also matches `DRUG-INDUCED LIVER INJURY` (60,000 reports). `reactionmeddrapt.exact:"LIVER INJURY"` matches only the whole term (25,000).
4. **Case and whole value on keyword fields.** The tools send a value in its stored case where they can tell it, and an empty result names a clause where they can't (`sponsor_name:"Pfizer"`; the stored name is `PFIZER`). Many such fields also match only the whole value: 510(k) `advisory_committee_description:"Plastic Surgery"` misses `General, Plastic Surgery`.
5. **Section failures.** A section in the `degraded` list of `openfda_drug_profile` is unknown, not absent. For `query_too_long`, use a shorter name.
6. **Purple Book.** A missing exclusivity date is not "none". `"351(k) Biosimilar"` leaves out interchangeables; `license_type:"351(k)"` finds both. A new biosimilar can lack its reference product, so also search `proper_name`.
7. **REMS.** Only `status:current` on `dataset: "rems"` shows a program in force, not a label section or `REMS` supplement. After `moved to shared system`, search the drug again.
8. **Device lists.** FDA's AI list is not complete and ends at `meta.lastUpdated`. A UDI record with no submission number can still be a cleared device.

**Before attributing or comparing**
- openFDA cannot tie two clauses to the same array entry. `patient.drug.medicinalproduct:"aspirin" AND patient.drug.drugcharacterization:"1"` matches a report where aspirin was a concomitant and another drug the suspect. The same holds for every array of objects (listed in the reference). When a search or count does this, its notice names the array and gives a SQL condition that requires one entry: stage the search with `stage: true` and run that condition in `openfda_dataframe_query`.
- `openfda_count_values` over an array field tallies every entry of every matching report. Counting `reactionmeddrapt.exact` on reports that match `LIVER INJURY` also returns their co-reported FATIGUE, PAIN, and NAUSEA, and counting drug names under a drug search lists the concomitant drugs too.
- Report counts are not incidence. To compare two drugs, divide each drug's reaction count by that drug's total report count (`meta.total` from a search with `limit: 1`). Use the same name definition in both, and present the result as reporting proportions, not risk.
- `openfda_drug_profile` searches `medicinalproduct` for the name you typed, so item 2 applies to `adverse_events`. Recalls use `meta.fanOutKey`, often the ingredient, and can also match a whole brand name in `product_description`. Ingredient matches can span brands and forms. For recalls naming a specific brand, use `openfda_search_recalls` with `category: "drug"` and a search such as `product_description:"Primatene Mist"`.
- Read `meta.shortageKey` when present. Otherwise the shortage search uses `meta.fanOutKey`. For Primatene Mist the two searches differ because an injection shortage can match `EPINEPHRINE` while the label specifies `EPINEPHRINE INHALATION`. Even the full generic name can cover several products.
- Before attributing a profile section to the drug, compare `identity.application_number` with `approval.applicationNumber`, and read `product` on a recall and `product` and `presentation` on the shortage, above all when `shortage.namesInput` is false. A notice that the name is only part of a longer brand means identity and label can be another drug's: `adrenaline` finds a hand gel, so profile `epinephrine`.
- Don't compare a period that an `interval` count flags as partial with completed ones.

## Workflows

**Drug safety signal (drug X vs drug Y).** Run `openfda_drug_profile` per drug for orientation. Then fix one name definition per drug (item 2). Get each drug's total with `openfda_search_adverse_events` (`limit: 1`). Tally reactions with `openfda_count_values` (`patient.reaction.reactionmeddrapt.exact`, scoped to the drug). Choose the MedDRA terms that make up the concept from that tally, since "liver injury" covers several preferred terms. Report proportions with the caveats above.

**Device maker's recalls → clearances.** Search `openfda_search_recalls` with `category: "device"` and `endpoint: "recall"`, on `recalling_firm` plus `event_date_initiated:[20240101 TO 20241231]`. A firm's name varies across divisions ("Medtronic Navigation, Inc.", "Medtronic Perfusion Systems"), so search the shared word. Each record's `k_numbers` / `pma_numbers` go to `openfda_search_device_clearances`, and `product_code` links to the device type. The hazard class (Class I, II, or III) is only on device enforcement records: look them up with `recall_number:"<product_res_number>"` and `endpoint: "enforcement"`.

**Barcode or lot number → recall.**
1. Identify the device: `openfda_search_device_clearances` with `pathway: "udi"` and `identifiers.id:"<scan or number>"` gives brand, model, company, and `product_codes`.
2. Search `openfda_search_recalls` with `category: "device"`, `endpoint: "recall"`, and the 14-digit UDI-DI (from a full GS1 scan, the 14 digits after `01`). Some recalls drop leading zeros or store the whole scan, so OR the forms: `code_info:"00643169873834" OR code_info:"643169873834" OR code_info:0100643169873834*`. Pass `fields: ["product_description", "event_date_initiated"]`, since a record matched on `code_info` otherwise returns its whole lot list.
3. With no match, search recalls on the `product_code` from step 1, or on `recalling_firm` or `product_description` if the UDI lookup found none.
4. A lot number is not unique (`"200201"` matches 19 device recalls), so pair it with the firm. On enforcement records use `recalling_firm:"<firm>" AND (code_info:"<lot>" OR more_code_info:"<lot>")`, since a long list continues in `more_code_info`.

No match does not clear the item: a recall can write a barcode another way, or name only a lot range or "All units".

**Shortage → products.** Search `openfda_search_drug_shortages` by ingredient; each record is one package with its own `status`, and a package can have two (`Current` and `To Be Discontinued`), so read every record for a `package_ndc` before stating its status. Pass its `package_ndc` to `openfda_lookup_ndc` as `packaging.package_ndc:"…"`, or use `openfda.product_ndc` / `openfda.spl_set_id` to reach the NDC record and the label. A current shortage can name a package absent from the NDC Directory; if the lookup misses, try `dataset: "nsde"` with `package_ndc:"…"`.

**Label question for a brand or generic.** One name matches many labels, from repackagers and several manufacturers (227 for `openfda.brand_name:"lisinopril"`). Take `identity.spl_set_id` from `openfda_drug_profile` and search `set_id:"…"` in `openfda_get_drug_label`. When an outline comes back, call again with only the `sections` that answer the question. For dosing in a population, that is usually `dosage_and_administration` plus the population section the outline lists.

**Bulk analysis.** Stage a search when you need record-level logic openFDA can't express, such as filtering on the suspect drug. A staged table is a slice: it stops at about 16 MB, and a drug adverse-event report runs tens of kilobytes, so it holds a few hundred of them. Compare `staged_rows` with `meta.total` before reading a `GROUP BY` as a population figure, and use `openfda_count_values` for a distribution over everything that matched. No adverse-event table has an `openfda` column: read `json_extract(patient, '$.drug[N].openfda')` on drug events and `json_extract(device, '$[N].openfda')` on device events. A device report sends most unset fields as `''`, so test them with `= ''` or `NULLIF`, not `IS NULL`.
