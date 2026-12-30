# openFDA query syntax: observed behavior

How openFDA reads a query, and what the `openfda_*` tools change before they send one. Field paths for a given endpoint come from `openfda_describe_fields`.

## Operators and terms

| Form | Behavior |
|:--|:--|
| `a:"x" AND b:"y"` | Both clauses must match. Separate terms with spaces. A URL-style `+` between clauses (`+AND+`, `"x"+b:"y"`, `[a+TO+b]`) also reads as a space; a `+` inside a quoted phrase stays a literal plus. |
| `and` / `or` / `not` in lowercase | openFDA reads them as search words. The tools capitalize one that can only be an operator. Between two plain words outside a group it stays a word. Inside `field:(a and b)`, `and` and `or` are read as operators, unless the field matches whole values and can store the word, as most `.exact` forms can. On the `.exact` forms of `patient.drug.activesubstance.activesubstancename` and `patient.drug.openfda.brand_name`/`generic_name` (drug events), `active_ingredients.name` (NDC), and `reactions` (food events), `and` can be either, so the search asks for both, `("A AND B" OR (A AND B))`, and the notice gives each alone. In a list of three or more it also finds a stored pair beside a third name (`sacubitril and valsartan and aspirin`). Write operators in capitals. |
| `a AND b OR c` | No precedence: openFDA reads it as `+a +b c`, so a record needs `a` and `b`, and `c` is ignored. Parenthesize what you mean: `(a AND b) OR c`, or `a AND (b OR c)`. |
| `a:"x" OR b:"y"` | Either clause. Use it to union a drug's name variants (`medicinalproduct:"atorvastatin" OR medicinalproduct:"lipitor"`). |
| `AND NOT _exists_:serious` | Excludes records that carry the field. |
| `-field:value` / `+field:value` | Use either `NOT field:value` or `-field:value` to exclude a clause. Use `+field:value` to require it. The tools close a gap after a lone sign before a field clause, group, quoted phrase or regular expression. Between plain words, as in `product_description:(vitamin - mineral)`, a spaced sign stays literal. |
| `_exists_:field` / `_missing_:field` | Tests whether a field is present. `_missing_:openfda` finds records whose harmonized block is empty. |
| `field:"two words"` on a text field | Phrase match: the words in order, anywhere inside the value. Case-insensitive. |
| `field.exact:"WHOLE VALUE"` | Matches the whole stored value only. Case did not matter on `reactionmeddrapt.exact`. Unquoted words side by side in `field.exact:(…)` are one value too, so write `OR` between several: `openfda.route.exact:(ORAL TOPICAL)` matches no label. |
| `field:abc*` | Prefix match, outside quotes only: `product_code:OL*` matches 20 classification records, `product_code:"OL*"` none. |
| Unquoted value with `-` or `/` | The tools quote whole terms of letters and digits joined by hyphens or slashes, with decimals where there is a slash (`0.5mg/mL`). Without quotes openFDA splits `recall_number:D-321-2016` into alternatives and can reject `nirmatrelvir/ritonavir` or read extra terms. Use `recall_number:"D-321-2016"` for the number and `"nirmatrelvir/ritonavir"` for the combination. On a field that matches whole values, unquoted words beside such a term in `field:(…)` are quoted with it: `reactions.exact:(non-cardiac chest pain)` is one value. A list of such terms (`product_ndc:(0002-1433 0002-1434)`) stays a list, and so do words on a field where such a term is always a whole value (`openfda.route`, device model and catalog numbers) and words after a `+` or `-`. Write `OR` between separate values. |
| Commas in a whole value | Keep the comma in an NDC form such as `dosage_form.exact:"TABLET, FILM COATED"`. For separate strengths use `active_ingredients.strength:("10 mg/1" OR "20 mg/1")`. A comma alone can leave both strengths in one value. |
| `field:/…/` | The next unescaped slash closes the regular expression. A `+` inside it stays a `+`. For an unfinished expression, close it or quote the intended text. |
| Smart punctuation: `“”`, mid-word `‘’`, or Unicode dashes inside joined terms | Folded to straight ASCII `"`, `'`, or `-` automatically before querying, with a notice naming what was folded. Standalone curly apostrophes, standalone dashes, and other non-ASCII characters stay refused. |
| A refused character: `!` `#` `$` `;` `?` `^` `\|` `~`, a backtick, or any remaining non-ASCII character | Refused by openFDA anywhere, quoted or not (HTTP 400). The tools fail the call as `malformed_search` before the request, naming the character, its 1-based position, and context-specific advice (`NOT` for `!`, `OR` for `\|`, `*` for `?`, plain ASCII letter for accents, straight `"` for phrases). Some names keep the accent (`ProtégéAI` on 510(k)): `*` in the letter's place, outside quotes, finds those too (`device_name:prot*g*ai`). Tabs and line breaks read as spaces. |
| Nested arrays | Each clause is tested against the whole record, not against a single array element. Two clauses on `patient.drug.*` may be satisfied by two different drugs. The arrays: `patient.drug` and `patient.reaction` (drug events); `device`, `patient`, `mdr_text` (device events); `products` (food and cosmetic events, Drugs@FDA); `submissions`, `submissions.application_docs`, `submissions.submission_property_type`, `products.active_ingredients` (Drugs@FDA); `drug`, `drug.active_ingredients`, `reaction`, `outcome` (animal events); `active_ingredients`, `packaging` (NDC); `products.active_ingredients`, `patents`, `exclusivity` (Orange Book); `identifiers`, `product_codes`, `premarket_submissions`, `device_sizes`, `storage`, `customer_contacts` (device identifiers); `products` (REMS). An Orange Book record holds exactly one `products` entry, so clauses on its fields cannot split. The tools' notice names the array and the staged SQL that requires one entry. |

## Datasets read from FDA files

`purplebook`, `rems`, and `ai_enabled` are searched by the server, with the same operators. These differ:

- Words match in any letter case, with or without accents; `.exact` matches the whole value.
- An unknown field is an error, not zero matches. So is an unknown value on a field that takes only a few (`status:active`), and the error lists the ones it has. `/regular expressions/` do not work.
- A value holding parentheses or a slash is quoted: `license_type:"351(k)"`.
- A range works only on a date field. A `search` holds at most 8,000 characters.
- `openfda_count_values` does not take them: stage the search and `GROUP BY`.

## Ranges and dates

On a path listed as a date for the selected endpoint, the tools convert a valid `M/D/YYYY` or `YYYY/M/D` date to `YYYY-MM-DD`, whether it is a term, a range bound, a comparator's value, or inside a `field:(…)` group. For example, `receivedate:01/20/2024` becomes `receivedate:"2024-01-20"`. Sending the original value directly to openFDA can match other days, and simply quoting it can miss the day entirely. A year or month alone (`2024`, `2024-01`) means all of it. A date that does not exist (month 13, 30 February) fails as `malformed_search`, except a day past the month's end where the last day is compared (`TO 20240231]` reads as the 29th). If an empty search holds a slash date on an uncataloged path, the notice hints to retry as `YYYY-MM-DD` or `YYYYMMDD`.

Ranges take the form `field:[LOW TO HIGH]`, with spaces around `TO`. Most date fields take `YYYYMMDD` bounds, including some fields that store `YYYY-MM-DD` (`decision_date` on 510(k)/PMA, `event_date_initiated` on device recalls). The fields stored `MM/DD/YYYY` differ by endpoint:

| Endpoint | Field | Query form |
|:--|:--|:--|
| `drug/shortages` | `initial_posting_date`, `update_date`, `discontinued_date`, `change_date` (stored `MM/DD/YYYY`) | `[2026-01-01 TO 2026-12-31]`. The tools rewrite a date written `YYYYMMDD`, `M/D/YYYY`, or `YYYY-M-D` to `YYYY-MM-DD`, and a year or month alone to all of it (also in `openfda_count_values`); date conversion skips regular expressions, epoch milliseconds, date-times and date math. Outside the tools a raw `YYYYMMDD` reads as epoch milliseconds, and an unquoted `MM/DD/YYYY` misparses as a regexp |
| `tobacco/problem` | `date_submitted` (stored `MM/DD/YYYY`) | `YYYYMMDD` (`YYYY-MM-DD` also matches) |
| `transparency/crl` | `letter_date` (stored `MM/DD/YYYY`) | `YYYYMMDD` (`[20240101 TO 20241231]` matches the same letters as `letter_year:"2024"`) |

When a date-scoped search returns zero, read the field's note in `openfda_describe_fields` before deciding the window is empty.

## Ceilings

- openFDA takes about 8 KB of URL-encoded request (roughly 400 K-numbers in one group, `k_number:("K201189" OR "K050315")`, or 280 as separate `k_number:` clauses, and fewer longer identifiers); past it the call fails as `query_too_long`. Split a long `OR` list across calls.
- `skip` stops at 25,000. To get past it, start at `skip` 0 and follow `next_cursor`: pass it as `cursor` with the same endpoint, `search`, and `sort` (`limit`, `fields`, `include`, and `sections` may change). A bad token, one from another query, or a `cursor` with `skip` above 0, `stage`, or `canvas_id` fails as `invalid_cursor`. The last page notes that the walk is complete. A page with matched records left but no `next_cursor` has reached the records lacking the sort field or a link that repeats the page, and its notice names the way on. Or narrow the search, for example by splitting the date range.
- `openfda_count_values` returns at most 1,000 terms. For cataloged fields, bare and `.exact` both work in `count` and `sort` — the server sends the verified form automatically with a notice. On a non-date field, at exactly 1,000 it cannot tell whether more exist, so narrow the search and count again. A date field returns one bucket per date, ranked by count, and its truncation is exact. With `interval`, a date count returns calendar periods in order instead, an empty period as 0, and `limit` keeps the most recent periods; a period containing the dataset's `lastUpdated` date (or UTC today) that has not ended yet carries a partial-period notice.
- A staged table stops at about 16 MB, the end of the match, or the call's 50-second budget. It stops at 25,000 rows only when openFDA can't continue the walk past it, most often a sorted walk reaching the records that lack the sort field. A page openFDA fails to serve also ends it, as `upstream_error`: the rows read so far stay, and repeating the call can complete the set. `staged_rows` reports how many rows it holds, and `truncated_by` says what stopped it.
