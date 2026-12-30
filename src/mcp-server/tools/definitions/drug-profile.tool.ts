/**
 * @fileoverview Composite tool that resolves one drug name to its FDA identity, then
 * fans out in parallel to the bounded per-drug openFDA endpoints and merges the results
 * into a single profile (identity, label highlights, adverse-event summary, recalls,
 * approval, shortage). Recall searches can span forms of an ingredient, while shortages
 * keep the resolved generic when it includes a route or form.
 * Identity, label, approval, and shortage are each chosen by a rule — an
 * original packager's label (the newest of equal matches), the drug's own Drugs@FDA
 * application (`pickApplication`), its own shortage record (`summarizeShortage`) — and name
 * the product they describe, all inside one profile deadline.
 * @module mcp-server/tools/definitions/drug-profile
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  type FailureSink,
  SECTIONS,
  settle,
  unfilledSections,
} from '@/mcp-server/tools/drug-profile-failures.js';
import {
  bestMatch,
  EMPTY_IDENTITY,
  hasSearchableCharacter,
  type Identity,
  identityFromLabel,
  identityFromNdc,
  isOwnLabelOf,
  labelNames,
  ndcNames,
  phrase,
  readDrugName,
  resolveFanOut,
} from '@/mcp-server/tools/drug-profile-identity.js';
import { profileNotice, SHORTER_NAME } from '@/mcp-server/tools/drug-profile-notices.js';
import {
  approvalOf,
  CANDIDATE_LIMIT,
  labelHighlights,
  pickApplication,
  recallOf,
  summarizeAdverseEvents,
  summarizeShortage,
} from '@/mcp-server/tools/drug-profile-sections.js';
import { codeLiteral, recordItem, recordLine } from '@/mcp-server/tools/format-utils.js';
import { nonBlankString } from '@/mcp-server/tools/schema-utils.js';
import { getOpenFdaService } from '@/services/openfda/openfda-service.js';
import type { OpenFdaQueryParams } from '@/services/openfda/types.js';

/**
 * Wall-clock budget for one profile: every request of every round, each retry
 * and backoff included, settles by one instant this far from the start. It sits
 * below the 60 s request timeout MCP SDK clients default to, so a request it
 * cuts lands in `degraded` as a timeout and the call still answers. The
 * service's per-call default (`OPENFDA_CALL_DEADLINE_MS`) bounds one request;
 * this bounds the whole profile.
 */
const PROFILE_DEADLINE_MS = 50_000;

export const drugProfileTool = tool('openfda_drug_profile', {
  description:
    "Resolve one drug name to its FDA identity, then fan out in parallel across the bounded per-drug openFDA endpoints and merge into one profile: identity, label highlights, adverse-event summary, recall history, Drugs@FDA approval, and shortage status. Identity and label come from an original packager's label when one matches (identity.is_original_packager says when they do not), approval is the drug's own application ranked over its Drugs@FDA matches, and each section names the product it describes. Replaces chaining openfda_get_drug_label, openfda_search_adverse_events, openfda_search_recalls, openfda_search_drug_approvals, and openfda_search_drug_shortages — and reconciles the identifier drift between endpoints that makes that chaining error-prone. Each section is best-effort: a miss returns null rather than failing the call, and a sub-query the 50 s profile deadline cuts is listed in degraded. For deep dives into any one area, use the dedicated tool.",
  annotations: { readOnlyHint: true },

  input: z.object({
    drug: nonBlankString().describe(
      'Drug name to profile — brand or generic (e.g. "metformin", "Humira", "Glucophage"). Resolved once to an FDA identity; accents and smart punctuation fold to ASCII, and other characters openFDA cannot search (such as ; or ®) read as one space. The Drugs@FDA approval is ranked over this name\'s matches; recalls search meta.fanOutKey, shortages use meta.shortageKey when present.',
    ),
  }),
  inputAliases: { drug_name: 'drug', name: 'drug' },

  output: z.object({
    meta: z
      .object({
        drug: z.string().describe('The drug name supplied in the request, echoed back.'),
        resolvedVia: z
          .enum(['label', 'ndc', 'none'])
          .describe(
            'Which endpoint resolved the canonical identity: drug/label, drug/ndc, or none.',
          ),
        fanOutKey: z
          .string()
          .describe(
            'Recall search name, chosen before switching to the approval’s own label. The input stays the key when it occurs as whole words in the resolved generic. For a brand, use the application’s single ingredient (or the label’s sole substance when no application matched) if it occurs in that generic without another ingredient, else the generic. With no generic, use the application’s single ingredient for a whole brand or verified strength series, else the first resolved brand, then the input. For a name only inside a longer brand, use the picked application’s ingredient if its brand starts with the name, else the label’s generic if every matched application carries it, else the input.',
          ),
        shortageKey: z
          .string()
          .optional()
          .describe(
            'Shortage and fallback approval search name when different from fanOutKey. Keeps the original generic or the typed brand for a strength series. A name match can span several forms.',
          ),
      })
      .describe('Request metadata.'),
    identity: z
      .object({
        brand_names: z
          .array(z.string())
          .describe(
            "Brand names on the resolved record: a label's openfda.brand_name, or the drug/ndc record's brand_name.",
          ),
        generic_name: z
          .string()
          .nullable()
          .describe(
            'Generic name (openfda.generic_name) of the resolved label or NDC record — it can name one product or form (e.g. "ADALIMUMAB-AACF" on a biosimilar\'s label), so the search keys in meta can differ.',
          ),
        product_ndc: z.string().nullable().describe('Representative product NDC, when available.'),
        manufacturer: z
          .string()
          .nullable()
          .describe(
            "Manufacturer on the resolved label (openfda.manufacturer_name), or the drug/ndc record's labeler.",
          ),
        application_number: z
          .string()
          .nullable()
          .describe(
            'Application (NDA, ANDA, BLA) the resolved label or NDC record is filed under. When it differs from approval.applicationNumber, identity and label describe another product than approval does.',
          ),
        is_original_packager: z
          .boolean()
          .nullable()
          .describe(
            "True when openFDA flags the resolved record as the original packager's (openfda.is_original_packager). False for a harmonized record openFDA leaves unflagged, as a repackager's or relabeler's is. Null when openFDA harmonized nothing for the record.",
          ),
        rxcui: z.string().nullable().describe('RxNorm concept unique identifier, when available.'),
        spl_set_id: z
          .string()
          .nullable()
          .describe('SPL set ID for the drug label, when available.'),
      })
      .describe(
        "Identity of one product: an original packager's drug/label record matching the name, else any label matching the name, else a drug/ndc record — replaced by the approval application's own original-packager label whenever the record found is not it. Of labels that match the name equally well, the newest by effective_time.",
      ),
    label: z
      .object({
        effective_time: z
          .string()
          .nullable()
          .describe(
            "Effective date of the label shown (YYYYMMDD); a repackager's label carries its own.",
          ),
        indications: z.string().nullable().describe('Indications and usage (truncated).'),
        warnings: z
          .string()
          .nullable()
          .describe(
            'Warnings (truncated) — boxed warning or warnings_and_cautions for Rx labels, falling back to the OTC-monograph warnings section.',
          ),
        dosage: z.string().nullable().describe('Dosage and administration (truncated).'),
      })
      .nullable()
      .describe(
        'Label highlights from the drug/label record identity was resolved from, or null when no label matched.',
      ),
    adverse_events: z
      .object({
        total: z
          .number()
          .describe(
            'Adverse-event reports naming this drug — every matching report, including those with no seriousness recorded; equals openfda_search_adverse_events meta.total for the same medicinalproduct search.',
          ),
        seriousCount: z
          .number()
          .describe(
            'Reports flagged serious (serious=1). total − seriousCount covers both non-serious reports and those with no seriousness recorded.',
          ),
        topReactions: z
          .array(
            z
              .object({
                term: z.string().describe('MedDRA reaction term.'),
                count: z.number().describe('Reports citing this reaction.'),
              })
              .describe('A reaction term paired with its report count.'),
          )
          .describe('Most-frequent reported reactions, descending.'),
        last_updated: z
          .string()
          .nullable()
          .describe(
            'Date openFDA last updated its adverse-event data (YYYY-MM-DD), which can run weeks behind the rest.',
          ),
      })
      .nullable()
      .describe(
        'Adverse-event summary over drug/event, searched by the input term in patient.drug.medicinalproduct. Null when unavailable.',
      ),
    recalls: z
      .array(
        z
          .object({
            recall_number: z.string().nullable().describe('FDA recall number (e.g. D-0959-2017).'),
            status: z
              .string()
              .nullable()
              .describe('Recall status (Ongoing, Completed, Terminated).'),
            classification: z.string().nullable().describe('Recall hazard class (Class I/II/III).'),
            reason: z.string().nullable().describe('Reason for recall (truncated).'),
            recalling_firm: z.string().nullable().describe('Firm conducting the recall.'),
            product: z.string().nullable().describe('Product description (truncated).'),
            date: z.string().nullable().describe('Recall initiation or report date (YYYYMMDD).'),
          })
          .describe('A single recall or enforcement action.'),
      )
      .describe(
        'The newest 5 drug/enforcement recall actions whose openfda.generic_name or product_description matches meta.fanOutKey, or whose product_description names the input when it is a whole brand name on the resolved record or picked application, or the base of a confirmed strength series (may be empty). Rows can be any firm\'s product, compounded ones included, and recalls_total counts every match. A recall\'s lots (code_info) and distribution_pattern: openfda_search_recalls with category: drug and search recall_number:"<recall_number>".',
      ),
    recalls_total: z
      .number()
      .nullable()
      .describe(
        'Total drug/enforcement reports the recall search matched — recalls lists the newest 5 of them. Null when the recall sub-query failed (listed in degraded): unknown, not zero.',
      ),
    approval: z
      .object({
        applicationNumber: z.string().nullable().describe('NDA, ANDA, or BLA application number.'),
        sponsor: z.string().nullable().describe('Sponsor/applicant name.'),
        marketingStatus: z.string().nullable().describe('Derived marketing/approval status.'),
        approvalDate: z
          .string()
          .nullable()
          .describe(
            "Original approval date (submission_status_date, YYYYMMDD) of the earliest submission typed ORIG with status AP, ties to the lowest submission_number. Null when there is none, as for a tentative approval only or a record starting at a supplement; never a supplement's date.",
          ),
        reviewPriority: z
          .string()
          .nullable()
          .describe('review_priority of that submission, verbatim (STANDARD, PRIORITY, …).'),
        submissionClass: z
          .string()
          .nullable()
          .describe(
            'Class of that submission: submission_class_code_description (e.g. "Type 1 - New Molecular Entity"), else submission_class_code (UNKNOWN on most ANDA originals).',
          ),
        brandNames: z
          .array(z.string())
          .describe("Brand names of the application's products (products.brand_name)."),
        candidates: z
          .number()
          .describe(
            'Drugs@FDA applications the ranked search matched. Above 100, only the first 100 were ranked, and a notice says so.',
          ),
      })
      .nullable()
      .describe(
        "The drug's own Drugs@FDA application, ranked over up to 100 matches of the input name: NDA and BLA applications by openfda.generic_name or products.active_ingredients.name, and any application whose products.brand_name is the name. Ranked on each application's own products: a brand name equal to the input, else one opening with it if any match's brand is the input and then a space (no brand counts when any match lists the input as an ingredient), then one ingredient (several when the name is a combination), then an ingredient without a biologic suffix, then reference_drug Yes, then NDA or BLA, then marketed over discontinued over tentative, then the lowest application number. When the name matches none, the same rank uses the shortage key (meta.shortageKey or meta.fanOutKey) for openfda.generic_name and products.active_ingredients.name matches. Null when nothing matched or the search failed (listed in degraded).",
      ),
    shortage: z
      .object({
        status: z
          .string()
          .nullable()
          .describe(
            'Status of the shown record (Current, To Be Discontinued, or Resolved) — one presentation, not the whole drug; statusCounts tallies every record.',
          ),
        availability: z.string().nullable().describe('Availability note (truncated).'),
        product: z
          .string()
          .nullable()
          .describe(
            "Product the shown record covers: its openfda.brand_name, else its presentation's lead.",
          ),
        generic_name: z
          .string()
          .nullable()
          .describe(
            'How the shortage feed lists the shown record (its own generic_name): ingredients, then dosage form.',
          ),
        company: z.string().nullable().describe('Company the shown record names (company_name).'),
        presentation: z
          .string()
          .nullable()
          .describe('Presentation the shown record covers: product, dosage form, strength, NDC.'),
        initial_posting_date: z
          .string()
          .nullable()
          .describe('When the shown record was first posted (MM/DD/YYYY).'),
        update_date: z
          .string()
          .nullable()
          .describe('When the shown record was last updated (MM/DD/YYYY).'),
        namesInput: z
          .boolean()
          .describe(
            'True when the input keyed the search or its words equal or open a brand name or presentation lead. A longer name triggers a notice. False when none of the examined records names the brand.',
          ),
        total: z
          .number()
          .describe(
            'Records whose generic_name or openfda.generic_name matches meta.shortageKey or, if omitted, meta.fanOutKey.',
          ),
        statusCounts: z
          .array(
            z
              .object({
                status: z.string().nullable().describe('Shortage status.'),
                count: z.number().describe('Records with this status.'),
              })
              .describe('A status paired with its record count.'),
          )
          .describe('Records per status over the newest 100 matches, most frequent first.'),
      })
      .nullable()
      .describe(
        'One drug/shortages record whose generic_name or openfda.generic_name matches the shortage key. Among the newest 100, prefer an exact brand name, then a whole-word prefix, newest first within each group. Use the presentation before the first comma when no linked brand name matches. With no brand match, show the newest record listed for the ingredient alone (its generic_name names no other ingredient or diluent); when none is, or the key names a combination, show the newest record. Null when no record matches the key or the search failed (listed in degraded).',
      ),
    degraded: z
      .array(
        z
          .object({
            section: z.enum(SECTIONS).describe('Profile section whose sub-query failed.'),
            reason: z
              .string()
              .describe(
                'Machine-readable failure reason (e.g. query_too_long for HTTP 414, rate_limited, upstream_error, query_error, or timeout when the profile deadline cut the request).',
              ),
            message: z.string().describe('Upstream failure message for this section, truncated.'),
          })
          .describe('One failed sub-query and why it failed.'),
      )
      .describe(
        'Sub-queries that failed upstream, empty when every section resolved. A section listed here is unknown, not absent — a null section with no entry here matched nothing for its search.',
      ),
  }),

  errors: [
    {
      reason: 'query_too_long',
      code: JsonRpcErrorCode.ValidationError,
      when: 'All profile sections failed and every failed request returned HTTP 414 (URL too long).',
      recovery: SHORTER_NAME,
      retryable: false,
    },
    {
      reason: 'blank_drug_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The drug name carries no searchable character — no ASCII letter or digit.',
      recovery:
        'Supply a brand or generic drug name with at least one searchable character, for example "metformin".',
    },
  ],

  enrichment: {
    sectionsFound: z
      .number()
      .describe(
        'How many profile sections (label, adverse_events, recalls, approval, shortage) returned data.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        "Guidance when smart punctuation was folded, the drug could not be resolved, upstream errors degraded the profile, no label or Drugs@FDA application matched the name, the name is only part of a longer brand that may be another drug, a failed label lookup left another label shown, the label predates its application's latest efficacy or labeling supplement by over 30 days, recalls span other forms, the shortage matched a longer name, no shortage record is listed for the ingredient alone, the approval ranking or shortage counts covered only the first 100 matches, or none of the recalls shown names the input. Absent otherwise.",
      ),
  },

  async handler(input, ctx) {
    const svc = getOpenFdaService();
    // Read once: the phrases, the label ranking, and the fan-out key all use these words.
    const name = readDrugName(input.drug);
    const { term } = name;
    /**
     * Guard on searchable content, not on the raw input: a name made only of
     * punctuation survives the schema, and its wordless phrases would return an
     * unrelated record set as a "profile".
     */
    if (!hasSearchableCharacter(term)) {
      throw ctx.fail(
        'blank_drug_name',
        `"${input.drug}" has no ASCII letter or digit to search for, so it cannot be resolved to an FDA drug.`,
      );
    }
    /**
     * Escaped once here; every interpolation below uses the escaped form, so a
     * new sub-query cannot reintroduce the defect by interpolating `term` raw.
     */
    const termPhrase = phrase(term);

    const sink: FailureSink = { failures: [], signal: ctx.signal };
    /**
     * One instant for every request of every round, so retries and backoffs in
     * successive rounds cannot add up past the client's request timeout.
     */
    const deadline = { deadlineAtMs: Date.now() + PROFILE_DEADLINE_MS };
    const query = (endpoint: string, params: OpenFdaQueryParams) =>
      svc.query(endpoint, params, ctx, deadline);

    /**
     * 1. Resolve identity and select the approval in one round. The label search
     * asks for an original packager's label, so a repackager's never stands in for
     * the drug. The Drugs@FDA selection searches the typed name — NDAs and BLAs by
     * ingredient, any application by brand — so the drug's own application is
     * among the candidates `pickApplication` ranks.
     */
    const nameClauses = `openfda.generic_name:"${termPhrase}" OR openfda.brand_name:"${termPhrase}"`;
    const [flaggedRes, selectionRes] = await Promise.all([
      settle(
        'label',
        () =>
          query('drug/label', {
            search: `(${nameClauses}) AND openfda.is_original_packager:true`,
            limit: 5,
          }),
        sink,
        'the original-packager label search',
      ),
      settle(
        'approval',
        () =>
          query('drug/drugsfda', {
            search: `((openfda.generic_name:"${termPhrase}" OR products.active_ingredients.name:"${termPhrase}") AND (application_number:NDA* OR application_number:BLA*)) OR (products.brand_name:"${termPhrase}" AND NOT products.active_ingredients.name:"${termPhrase}")`,
            limit: CANDIDATE_LIMIT,
          }),
        sink,
      ),
    ]);
    /**
     * A global failure (bad key, forbidden endpoint, caller gone): more requests
     * would only widen the blast radius.
     */
    if (sink.fatal) throw sink.fatal;

    let labelRecord = flaggedRes ? bestMatch(flaggedRes.results, term, labelNames) : undefined;
    let ndcRecord: Record<string, unknown> | undefined;
    // 2. No original packager's label matched: any label, with drug/ndc beside it.
    if (!labelRecord) {
      const [labelRes, ndcRes] = await Promise.all([
        settle(
          'label',
          () => query('drug/label', { search: nameClauses, limit: 5 }),
          sink,
          'the label search',
        ),
        settle(
          'identity',
          () =>
            query('drug/ndc', {
              search: `generic_name:"${termPhrase}" OR brand_name:"${termPhrase}"`,
              limit: 5,
            }),
          sink,
        ),
      ]);
      if (sink.fatal) throw sink.fatal;
      labelRecord = labelRes ? bestMatch(labelRes.results, term, labelNames) : undefined;
      if (!labelRecord && ndcRes) ndcRecord = bestMatch(ndcRes.results, term, ndcNames);
    }

    let resolvedVia: 'label' | 'ndc' | 'none' = labelRecord ? 'label' : ndcRecord ? 'ndc' : 'none';
    let identity: Identity = labelRecord
      ? identityFromLabel(labelRecord)
      : ndcRecord
        ? identityFromNdc(ndcRecord)
        : EMPTY_IDENTITY;

    /**
     * 3. Fan out in parallel off the resolved identity. Recalls can use
     * a broader ingredient than the shortage and fallback approval searches. The resolved
     * generic can include a form or route. Adverse events use the typed term, which matches
     * the heterogeneous reporter-entered medicinalproduct values with better recall. Recalls
     * and the approval fallback also search each record's own field for the key: openFDA fills
     * `openfda.*` only on the records it could harmonize. Recalls search a whole brand name
     * too, since some descriptions give no ingredient. The shortage search also reads
     * `openfda.generic_name`: the feed's own `generic_name` words combinations, salts, and
     * formulations its own way (`Semaglutide Tablet` where the label says `ORAL
     * SEMAGLUTIDE`). Each OR is a whole search, which the service wraps in one pair of
     * parentheses; a clause AND-ed beside one must group the OR first, since openFDA
     * reads `a OR b AND c` as `a +b +c`.
     */
    const fanOut = resolveFanOut(name, labelRecord, identity, selectionRes?.results);
    const { key, picked, shortageKey } = fanOut;
    const keyPhrase = phrase(key);
    const shortagePhrase = shortageKey === key ? keyPhrase : phrase(shortageKey);
    const pickNumber = picked?.number ?? null;
    if (labelRecord && pickNumber !== null) identity = identityFromLabel(labelRecord, pickNumber);
    // The label in hand is not the picked application's own: look that one up.
    const ownLabelFor =
      pickNumber !== null && !(labelRecord && isOwnLabelOf(labelRecord, pickNumber))
        ? pickNumber
        : null;
    const eventSearch = `patient.drug.medicinalproduct:"${termPhrase}"`;
    const [
      eventTotalRes,
      reactionsRes,
      seriousRes,
      recallsRes,
      shortageRes,
      ownLabelRes,
      fallbackRes,
    ] = await Promise.all([
      /**
       * The match total. A count response carries no total, and summing the
       * `serious` buckets would drop every report with no seriousness recorded.
       */
      settle('adverse_events', () => query('drug/event', { search: eventSearch, limit: 0 }), sink),
      settle(
        'adverse_events',
        () =>
          query('drug/event', {
            search: eventSearch,
            count: 'patient.reaction.reactionmeddrapt.exact',
            limit: 5,
          }),
        sink,
      ),
      settle(
        'adverse_events',
        () => query('drug/event', { search: eventSearch, count: 'serious' }),
        sink,
      ),
      settle(
        'recalls',
        () =>
          query('drug/enforcement', {
            search: `openfda.generic_name:"${keyPhrase}" OR product_description:"${keyPhrase}"${fanOut.searchesBrand ? ` OR product_description:"${termPhrase}"` : ''}`,
            sort: 'report_date:desc',
            limit: 5,
          }),
        sink,
      ),
      settle(
        'shortage',
        () =>
          query('drug/shortages', {
            search: `generic_name:"${shortagePhrase}" OR openfda.generic_name:"${shortagePhrase}"`,
            sort: 'update_date:desc',
            limit: CANDIDATE_LIMIT,
          }),
        sink,
      ),
      /**
       * Newest first, so the application's newest label is on the page whatever number it
       * has. The name searches stay unsorted: by date, newer combinations would take the
       * places plain labels hold.
       */
      ownLabelFor === null
        ? null
        : settle(
            'label',
            () =>
              query('drug/label', {
                search: `openfda.application_number:"${phrase(ownLabelFor)}" AND openfda.is_original_packager:true`,
                sort: 'effective_time:desc',
                limit: 5,
              }),
            sink,
            `the original-packager label search for ${ownLabelFor}`,
          ),
      // The name matched no NDA, BLA, or brand: rank the shortage key’s matches instead.
      selectionRes?.results.length === 0
        ? settle(
            'approval',
            () =>
              query('drug/drugsfda', {
                search: `openfda.generic_name:"${shortagePhrase}" OR products.active_ingredients.name:"${shortagePhrase}"`,
                limit: CANDIDATE_LIMIT,
              }),
            sink,
          )
        : null,
    ]);

    /**
     * Auth/config failures and cancellation stay accessible to the caller rather
     * than collapsing into an empty best-effort profile.
     */
    if (sink.fatal) throw sink.fatal;

    // 4. Merge sections (best-effort: absent/failed → null).
    const ownLabel = ownLabelRes ? bestMatch(ownLabelRes.results, term, labelNames) : undefined;
    if (ownLabel && ownLabelFor !== null) {
      labelRecord = ownLabel;
      identity = identityFromLabel(ownLabel, ownLabelFor);
      resolvedVia = 'label';
    }
    const label = labelRecord ? labelHighlights(labelRecord) : null;
    const adverse_events = summarizeAdverseEvents(eventTotalRes, reactionsRes, seriousRes);
    const recalls = (recallsRes?.results ?? []).map(recallOf);
    // Unknown, not zero, when the recall sub-query failed.
    const recalls_total = recallsRes ? recallsRes.meta.total : null;

    const fallbackPick = fallbackRes
      ? pickApplication(fallbackRes.results, term, shortageKey)
      : undefined;
    const approval =
      picked && selectionRes
        ? approvalOf(picked.record, selectionRes.meta.total)
        : fallbackPick && fallbackRes
          ? approvalOf(fallbackPick, fallbackRes.meta.total)
          : null;
    const { shortage, ...shortageNames } = shortageRes
      ? summarizeShortage(
          shortageRes.results,
          shortageRes.meta.total,
          term,
          shortageKey,
          fanOut.isCombination,
        )
      : { shortage: null, longerName: null, listedAs: [] };

    const sectionsFound = [
      label,
      adverse_events,
      recalls.length > 0 ? recalls : null,
      approval,
      shortage,
    ].filter((s) => s !== null).length;

    /**
     * A label in hand fills its section, so a label lookup that failed beside it is named
     * in the notice instead; a failed drug/ndc lookup matters only while identity stays
     * unresolved.
     */
    const filled = new Set<(typeof SECTIONS)[number]>();
    if (labelRecord) filled.add('label');
    if (resolvedVia !== 'none') filled.add('identity');
    const unfilled = unfilledSections(sink.failures, filled);
    if (
      unfilled.length === SECTIONS.length &&
      sink.failures.every((f) => f.reason === 'query_too_long')
    ) {
      throw ctx.fail('query_too_long');
    }

    ctx.log.info('Drug profile completed', {
      drug: term,
      resolvedVia,
      sectionsFound,
      approval: approval?.applicationNumber ?? null,
      degradedSections: unfilled.map((f) => f.section),
    });

    const profile = {
      meta: {
        drug: input.drug,
        resolvedVia,
        fanOutKey: key,
        ...(shortageKey !== key && { shortageKey }),
      },
      identity,
      label,
      adverse_events,
      recalls,
      recalls_total,
      approval,
      shortage,
      degraded: unfilled.map(({ section, reason, message }) => ({ section, reason, message })),
    };
    const notice = profileNotice(profile, {
      applications: [...(selectionRes?.results ?? []), ...(fallbackRes?.results ?? [])],
      failures: sink.failures,
      fanOut,
      labelRecord,
      name,
      recallRecords: recallsRes?.results ?? [],
      sectionsFound,
      shortageNames,
      unfilled,
    });
    ctx.enrich({ sectionsFound });
    if (notice !== undefined) ctx.enrich.notice(notice);
    return profile;
  },

  format: (result) => {
    const {
      identity,
      label,
      adverse_events,
      recalls,
      recalls_total,
      approval,
      shortage,
      degraded,
      meta,
    } = result;
    /**
     * The drug name and the fan-out key (the typed term, when it keys the
     * sub-queries) are caller text, so each rides as a code literal: a span in
     * the line, or a fence on the lines after it when the value holds a break —
     * the name as typed can, the key never does (`readDrugName`). The emphasis
     * closes before the key all the same.
     */
    const shortageName = meta.shortageKey ? codeLiteral(meta.shortageKey) : 'the fan-out key';
    const lines: string[] = [
      `# Drug profile: ${codeLiteral(meta.drug)}`,
      `_Resolved via: ${meta.resolvedVia}_ · fan-out key: ${codeLiteral(meta.fanOutKey)}${meta.shortageKey ? ` · shortage key: ${shortageName}` : ''}`,
      '',
    ];

    /**
     * Ahead of the sections themselves, so an empty section is never read as
     * "no FDA record" when the sub-query behind it actually failed.
     */
    if (degraded.length > 0) {
      lines.push(`## Degraded (${degraded.length} section${degraded.length === 1 ? '' : 's'})`);
      lines.push('These sub-queries failed upstream — the data below is unknown, not absent:');
      for (const d of degraded) {
        lines.push(recordLine`- **${d.section}** — ${d.reason}: ${d.message}`);
      }
      lines.push('');
    }

    lines.push('## Identity');
    lines.push(
      recordLine`**Brand names:** ${identity.brand_names.length ? identity.brand_names.join(', ') : 'n/a'}`,
      recordLine`**Generic name:** ${identity.generic_name ?? 'n/a'}`,
      recordLine`**Product NDC:** ${identity.product_ndc ?? 'n/a'}`,
      recordLine`**Manufacturer:** ${identity.manufacturer ?? 'n/a'} | **Application number:** ${identity.application_number ?? 'n/a'} | **Original packager:** ${
        identity.is_original_packager === null
          ? 'n/a'
          : identity.is_original_packager
            ? 'yes'
            : "no — openFDA does not flag this record as the original packager's"
      }`,
      recordLine`**RxCUI:** ${identity.rxcui ?? 'n/a'}`,
      recordLine`**SPL set ID:** ${identity.spl_set_id ?? 'n/a'}`,
    );
    lines.push('');

    lines.push('## Label');
    if (label) {
      lines.push(
        recordLine`**Effective date:** ${label.effective_time ?? 'n/a'}`,
        recordLine`**Indications:** ${label.indications ?? 'n/a'}`,
        recordLine`**Warnings:** ${label.warnings ?? 'n/a'}`,
        recordLine`**Dosage:** ${label.dosage ?? 'n/a'}`,
      );
    } else if (degraded.some((d) => d.section === 'label')) {
      lines.push('Unknown — the label search failed upstream (see Degraded).');
    } else {
      lines.push('No label on file.');
    }
    lines.push('');

    lines.push('## Adverse events');
    if (adverse_events) {
      lines.push(
        recordLine`**Total reports:** ${adverse_events.total} | **Serious count:** ${adverse_events.seriousCount} | **Data updated:** ${adverse_events.last_updated ?? 'n/a'}`,
      );
      lines.push('**Top reactions** (term — count):');
      if (adverse_events.topReactions.length) {
        for (const r of adverse_events.topReactions) {
          lines.push(`- ${recordItem(r.term)}: ${r.count}`);
        }
      } else {
        lines.push('- none');
      }
    } else if (degraded.some((d) => d.section === 'adverse_events')) {
      lines.push('Unknown — the adverse-event search failed upstream (see Degraded).');
    } else {
      lines.push('No adverse-event data.');
    }
    lines.push('');

    lines.push(
      `## Recalls (${recalls_total === null ? 'unknown' : `${recalls.length} of ${recalls_total}`})`,
    );
    if (recalls_total === null) {
      lines.push('Unknown — the recall search failed upstream (see Degraded).');
    } else if (recalls.length) {
      for (const r of recalls) {
        lines.push(
          recordLine`- **Recall number:** ${r.recall_number ?? 'n/a'} · **Status:** ${r.status ?? 'n/a'} · **Classification:** ${r.classification ?? 'n/a'} · **Recalling firm:** ${r.recalling_firm ?? 'n/a'} · **Date:** ${r.date ?? 'n/a'}`,
        );
        lines.push(recordLine`  **Product:** ${r.product ?? 'n/a'}`);
        lines.push(recordLine`  **Reason:** ${r.reason ?? 'n/a'}`);
      }
    } else {
      lines.push(
        'No drug/enforcement report matches the fan-out key in openfda.generic_name or product_description, or the input in product_description when it is a whole brand name on the resolved record or picked application, or the base of a confirmed strength series. Reports naming the drug another way are not covered; openfda_search_recalls searches any field.',
      );
    }
    lines.push('');

    lines.push('## Approval');
    if (approval) {
      const { candidates } = approval;
      lines.push(
        recordLine`**Application number:** ${approval.applicationNumber ?? 'n/a'} | **Sponsor:** ${approval.sponsor ?? 'n/a'} | **Marketing status:** ${approval.marketingStatus ?? 'n/a'}`,
        recordLine`**Approval date:** ${approval.approvalDate ?? 'n/a'} | **Review priority:** ${approval.reviewPriority ?? 'n/a'} | **Submission class:** ${approval.submissionClass ?? 'n/a'}`,
        recordLine`**Brand names:** ${approval.brandNames.length ? approval.brandNames.join(', ') : 'n/a'}`,
        candidates > CANDIDATE_LIMIT
          ? `**Candidates ranked:** the first ${CANDIDATE_LIMIT} of ${candidates} matching applications — the drug's own may lie past them`
          : `**Candidates ranked:** ${candidates} matching application${candidates === 1 ? '' : 's'}`,
      );
      // Each section names its own product: identity and approval can be two applications.
      if (
        identity.application_number !== null &&
        approval.applicationNumber !== null &&
        identity.application_number !== approval.applicationNumber
      ) {
        lines.push(
          recordLine`The ${label ? 'identity and label above come' : 'identity above comes'} from ${identity.application_number}, a different application.`,
        );
      }
    } else if (degraded.some((d) => d.section === 'approval')) {
      lines.push('Unknown — the Drugs@FDA search failed upstream (see Degraded).');
    } else {
      lines.push(
        `No Drugs@FDA application matches the drug name as an NDA or BLA ingredient or as a brand name, nor ${shortageName} in openfda.generic_name or products.active_ingredients.name. openfda_search_drug_approvals searches any field.`,
      );
    }
    lines.push('');

    lines.push('## Shortage');
    if (shortage) {
      const counts = shortage.statusCounts.map((c) => `${c.status ?? 'n/a'} ${c.count}`).join(', ');
      lines.push(
        recordLine`**Status:** ${shortage.status ?? 'n/a'}`,
        recordLine`**Availability:** ${shortage.availability ?? 'n/a'}`,
        recordLine`**Product:** ${shortage.product ?? 'n/a'} | **Company:** ${shortage.company ?? 'n/a'}`,
        recordLine`**Generic name:** ${shortage.generic_name ?? 'n/a'}`,
        recordLine`**Presentation:** ${shortage.presentation ?? 'n/a'}`,
        recordLine`**Initial posting date:** ${shortage.initial_posting_date ?? 'n/a'} | **Update date:** ${shortage.update_date ?? 'n/a'}`,
        shortage.total > CANDIDATE_LIMIT
          ? recordLine`**Records:** ${shortage.total} — by status over the newest ${CANDIDATE_LIMIT}: ${counts}`
          : recordLine`**Records:** ${shortage.total} — by status: ${counts}`,
      );
      if (!shortage.namesInput) {
        const window =
          shortage.total > CANDIDATE_LIMIT ? ` among the newest ${CANDIDATE_LIMIT}` : '';
        lines.push(
          `No shortage record${window} names ${codeLiteral(meta.drug)} itself; the record above matched ${shortageName}.`,
        );
      }
    } else if (degraded.some((d) => d.section === 'shortage')) {
      lines.push('Unknown — the shortage search failed upstream (see Degraded).');
    } else {
      lines.push(
        `No drug/shortages record matches ${shortageName} in generic_name or openfda.generic_name. Records naming the drug another way are not covered; openfda_search_drug_shortages searches any field.`,
      );
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
