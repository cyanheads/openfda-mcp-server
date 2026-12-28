/**
 * @fileoverview Tests for letter case on search values: the values sent in their
 * stored case, the ones sent as written, the empty-result hint naming what the
 * rewrite does not settle, and the timing bounds.
 * @module tests/mcp-server/tools/search-letter-case.test
 */

import { describe, expect, it } from 'vitest';
import {
  caseSensitiveField,
  countExpression,
  getCatalogedEndpoints,
  getFieldGroups,
} from '@/mcp-server/tools/field-catalog.js';
import { letterCaseHint, rewriteLetterCase } from '@/mcp-server/tools/search-letter-case.js';
import { linearTiming } from '../../helpers/cpu-timing.js';

const hint = (endpoint: string, search: string, total = 0) =>
  letterCaseHint(endpoint, search, total);

describe('rewriteLetterCase', () => {
  it.each([
    // A listed value, in any other case.
    ['drug/shortages', 'status:"current"', 'status:"Current"'],
    ['drug/shortages', 'status:CURRENT', 'status:Current'],
    ['drug/shortages', 'status:"to be discontinued"', 'status:"To Be Discontinued"'],
    ['drug/shortages', 'status:to\\ be\\ discontinued', 'status:To\\ Be\\ Discontinued'],
    [
      'drug/shortages',
      'therapeutic_category:"ANALGESIA\\/addiction"',
      'therapeutic_category:"Analgesia\\/Addiction"',
    ],
    ['device/recall', 'openfda.device_class:"F"', 'openfda.device_class:"f"'],
    ['other/substance', 'substance_class:nucleicacid', 'substance_class:nucleicAcid'],
    ['device/covid19serology', 'group:hiv+', 'group:HIV+'],
    [
      'device/510k',
      'advisory_committee_description.exact:"DENTAL"',
      'advisory_committee_description.exact:"Dental"',
    ],
    // Stored uppercase, wildcards included.
    ['drug/drugsfda', 'application_number:"nda021436"', 'application_number:"NDA021436"'],
    ['drug/drugsfda', 'application_number:nda0214*', 'application_number:NDA0214*'],
    ['device/pma', 'pma_number:p980040/s001', 'pma_number:P980040/S001'],
    ['device/udi', 'product_codes.code.exact:"dxn"', 'product_codes.code.exact:"DXN"'],
    ['drug/drugsfda', 'openfda.brand_name.exact:"eliquis"', 'openfda.brand_name.exact:"ELIQUIS"'],
    // Stored lowercase.
    ['device/udi', 'is_rx:"True"', 'is_rx:"true"'],
    [
      'drug/label',
      'openfda.is_original_packager.exact:TRUE',
      'openfda.is_original_packager.exact:true',
    ],
    ['food/event', 'consumer.age_unit:"Year(s)"', 'consumer.age_unit:"year(s)"'],
    // Stored in mixed case at times, never wholly lowercase.
    ['drug/drugsfda', 'sponsor_name:"pfizer"', 'sponsor_name:"PFIZER"'],
    ['transparency/crl', 'application_number:"nda 210274"', 'application_number:"NDA 210274"'],
    ['drug/drugsfda', 'sponsor_name:"pfizer*"', 'sponsor_name:"PFIZER*"'],
    ['drug/drugsfda', 'sponsor_name:pfizer\\*', 'sponsor_name:PFIZER\\*'],
    [
      'drug/orangebook',
      'products.brand_name.exact:"eliquis"',
      'products.brand_name.exact:"ELIQUIS"',
    ],
    // Multi-word storedValues and storesAnd runs inside a field group (#172).
    ['drug/shortages', 'status:(to be discontinued)', 'status:("To Be Discontinued")'],
    [
      'drug/shortages',
      'status:(To Be Discontinued OR Current)',
      'status:("To Be Discontinued" OR Current)',
    ],
    [
      'drug/orangebook',
      'products.brand_name.exact:(telmisartan and hydrochlorothiazide)',
      'products.brand_name.exact:("TELMISARTAN AND HYDROCHLOROTHIAZIDE")',
    ],
    ['drug/drugsfda', 'sponsor_name:(smith and nephew)', 'sponsor_name:("SMITH AND NEPHEW")'],
    ['drug/drugsfda', 'sponsor_name:(back to basics)', 'sponsor_name:("BACK TO BASICS")'],
    [
      'drug/orangebook',
      'products.application_name.exact:(smith and neph*)',
      'products.application_name.exact:(SMITH\\ AND\\ NEPH*)',
    ],
  ])('%s sends %j as %j', (endpoint, search, expected) => {
    expect(rewriteLetterCase(endpoint, search)).toBe(expected);
  });

  it.each([
    [
      'animalandveterinary/event',
      'animal.species:"dog" OR animal.species:"Cat"',
      'animal.species:"Dog" OR animal.species:"Cat"',
    ],
    [
      'drug/shortages',
      'generic_name:"carboplatin" AND NOT status:"current"',
      'generic_name:"carboplatin" AND NOT status:"Current"',
    ],
    [
      'drug/drugsfda',
      'application_number:(nda021436 OR "nda020702")',
      'application_number:(NDA021436 OR "NDA020702")',
    ],
    [
      'device/510k',
      'product_code:(dxn OR applicant:"abbott" OR lzg) AND applicant:"abbott"',
      'product_code:(DXN OR applicant:"abbott" OR LZG) AND applicant:"abbott"',
    ],
    [
      'drug/drugsfda',
      'application_number:(nda1 OR (nda2 AND ("nda3" OR nda4*)))',
      'application_number:(NDA1 OR (NDA2 AND ("NDA3" OR NDA4*)))',
    ],
    ['drug/drugsfda', '-application_number : nda021436', '-application_number : NDA021436'],
  ])('%s rewrites only the values that need it in %j', (endpoint, search, expected) => {
    expect(rewriteLetterCase(endpoint, search)).toBe(expected);
  });

  /*
   * #177 — the walk reads an outer group before the ones inside it, so a match
   * can come after a group it has not read yet.
   */
  it.each([
    // An inner group before, between, and two levels below the outer matches.
    [
      'cosmetic/event',
      'report_type:((non-expedited (periodic)) OR expedited (15-day))',
      'report_type:(("Non-Expedited (Periodic)") OR "Expedited (15-Day)")',
    ],
    [
      'cosmetic/event',
      'report_type:((expedited (15-day)) OR expedited (15-day))',
      'report_type:(("Expedited (15-Day)") OR "Expedited (15-Day)")',
    ],
    [
      'cosmetic/event',
      'report_type:(expedited (15-day) OR (non-expedited (periodic)) OR expedited (15-day))',
      'report_type:("Expedited (15-Day)" OR ("Non-Expedited (Periodic)") OR "Expedited (15-Day)")',
    ],
    [
      'drug/shortages',
      'therapeutic_category:(((medical imaging) OR inborn errors) OR total parenteral nutrition)',
      'therapeutic_category:((("Medical Imaging") OR "Inborn Errors") OR "Total Parenteral Nutrition")',
    ],
    // `No` is a stored value too: the word inside the inner match stays part of it.
    [
      'tobacco/problem',
      'nonuser_affected:(no OR (no information provided) OR no information provided)',
      'nonuser_affected:(No OR ("No information provided") OR "No information provided")',
    ],
    // The parentheses of `(15-day)` are the value's own, wherever the match stands.
    [
      'cosmetic/event',
      'report_type:(expedited (15-day) OR (expedited (15-day)))',
      'report_type:("Expedited (15-Day)" OR ("Expedited (15-Day)"))',
    ],
    [
      'cosmetic/event',
      'report_type:(expedited (15-day) OR direct)',
      'report_type:("Expedited (15-Day)" OR Direct)',
    ],
    // Two field groups, the second one's match after both.
    [
      'drug/shortages',
      'status:((to be discontinued) OR to be discontinued) AND status:((to be discontinued) OR to be discontinued)',
      'status:(("To Be Discontinued") OR "To Be Discontinued") AND status:(("To Be Discontinued") OR "To Be Discontinued")',
    ],
  ])('%s quotes a listed value at any depth of %j', (endpoint, search, expected) => {
    expect(rewriteLetterCase(endpoint, search)).toBe(expected);
    expect(rewriteLetterCase(endpoint, expected)).toBe(expected);
  });

  /** Every nesting of up to three values, each alone or in a group before, between, or after the others. */
  it('quotes every listed value of several words, whatever groups stand around it', () => {
    const values: [string, string, string[]][] = [
      [
        'cosmetic/event',
        'report_type',
        ['Expedited (15-Day)', 'Non-Expedited (Periodic)', 'Direct'],
      ],
      ['tobacco/problem', 'nonuser_affected', ['No', 'No information provided', 'Yes']],
      ['drug/shortages', 'status', ['To Be Discontinued', 'Current', 'Resolved']],
    ];
    /** Each way to put `parts`, joined by `OR`, in groups of one or more. */
    const nestings = (parts: string[], depth: number): string[] => {
      const flat = parts.join(' OR ');
      if (depth === 0) return [flat];
      const out = new Set([flat]);
      for (let from = 0; from < parts.length; from += 1) {
        for (let to = from + 1; to <= parts.length; to += 1) {
          for (const inner of nestings(parts.slice(from, to), depth - 1)) {
            out.add([...parts.slice(0, from), `(${inner})`, ...parts.slice(to)].join(' OR '));
          }
        }
      }
      return [...out];
    };
    let checked = 0;
    for (const [endpoint, path, stored] of values) {
      const quoted = (value: string) => (value.includes(' ') ? `"${value}"` : value);
      for (const a of stored) {
        for (const b of stored) {
          for (const c of stored) {
            const typed = nestings(['@0', '@1', '@2'], 3);
            for (const shape of typed) {
              const fill = (write: (value: string) => string) =>
                `${path}:(${shape.replace(/@(\d)/g, (_match, i: string) => write([a, b, c][Number(i)] as string))})`;
              checked += 1;
              const search = fill((value) => value.toLowerCase());
              expect(rewriteLetterCase(endpoint, search), search).toBe(fill(quoted));
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1_000);
  });

  // `product_code:NOT` is a parse error, and NOT is a stored product code.
  it.each([
    ['product_code:not', 'product_code:"NOT"'],
    ['product_code:(not OR dxn)', 'product_code:("NOT" OR DXN)'],
    ['product_code:(and OR or)', 'product_code:("AND" OR "OR")'],
    ['product_code:to', 'product_code:"TO"'],
    ['product_code:"not"', 'product_code:"NOT"'],
    ['product_code:nota', 'product_code:NOTA'],
  ])('quotes an operator word it writes: %j is sent as %j', (search, expected) => {
    expect(rewriteLetterCase('device/510k', search)).toBe(expected);
  });

  /**
   * Each returned records as written on 2026-12-21, most of them other records
   * than another spelling returns.
   */
  it.each([
    ['device/recall', 'product_code:"cac"'],
    ['device/recall', 'pma_numbers:"p990065"'],
    ['device/pma', 'docket_number:"16m-1754"'],
    ['device/udi', 'identifiers.id:"m743113000AP01615"'],
    ['drug/drugsfda', 'sponsor_name:"Lundbeck Seattle BioPharmaceuticals, Inc."'],
    ['drug/drugsfda', 'sponsor_name:*undbeck*'],
    // 29,537 records; `<NDA` returns 23,606.
    ['drug/drugsfda', 'application_number:<nda'],
    ['other/nsde', 'marketing_category:"OTC Monograph Drug"'],
    ['other/nsde', 'marketing_category:"OTC MONOGRAPH DRUG"'],
    ['other/substance', 'codes.code_system:"ChEMBL"'],
    ['other/substance', 'codes.code_system:"CHEMBL"'],
    ['drug/label', 'set_id:"0000025C-6DBF-4AF7-A741-5CBACAED519A"'],
    ['drug/event', 'patient.reaction.reactionmeddrapt.exact:"overdose"'],
    ['drug/shortages', 'status:"Current"'],
    ['device/510k', 'product_code:DXN'],
  ])('%s sends %j as written, which already returns its records', (endpoint, search) => {
    expect(rewriteLetterCase(endpoint, search)).toBe(search);
  });

  it.each([
    ['a range', 'drug/drugsfda', 'application_number:[nda021430 TO nda021440]'],
    ['a comparison', 'drug/drugsfda', 'application_number:>=nda021430'],
    ['a regular expression', 'drug/drugsfda', 'application_number:/nda02143.*/'],
    ['an existence clause', 'drug/shortages', '_exists_:status AND _missing_:availability'],
    ['a value on no field', 'drug/shortages', 'current'],
    ['a phrase holding a clause', 'drug/shortages', 'generic_name:"status:current"'],
    ['a value with no listed spelling', 'drug/shortages', 'status:"currently"'],
    ['a wildcard on a listed field', 'animalandveterinary/event', 'animal.species:do*'],
    ['a wildcard where a value can be mixed case', 'drug/drugsfda', 'sponsor_name:pfiz*'],
    ['a mixed-case value where one can be stored', 'drug/drugsfda', 'sponsor_name:"Pfizer"'],
    ['an uncataloged path', 'drug/event', 'patient.drug.openfda.application_number:"nda021436"'],
    ['a path in another case', 'drug/shortages', 'STATUS:"current"'],
    ['an uncataloged endpoint', 'other/unknown', 'status:"current"'],
    ['a field that ignores case', 'drug/enforcement', 'recall_number:"d-321-2016"'],
    ['classification', 'drug/enforcement', 'classification:"class i" AND status:"ongoing"'],
    ['k_number', 'device/510k', 'k_number:"den210005"'],
    ['supplement_type', 'device/pma', 'supplement_type:"thirty day track"'],
    ['device_class on classification', 'device/classification', 'device_class:"F"'],
    ['the bare path of an .exact-only field', 'drug/shortages', 'generic_name:"dapsone gel"'],
    ['.exact on a field that has no such form', 'drug/shortages', 'status.exact:"current"'],
    ['an empty phrase', 'device/510k', 'product_code:""'],
    ['an empty query', 'drug/shortages', ''],
  ])('leaves %s alone: %s %j', (_name, endpoint, search) => {
    expect(rewriteLetterCase(endpoint, search)).toBe(search);
  });

  /** One differently cased value per cataloged form that has a spelling to send. */
  const RULED = getCatalogedEndpoints().flatMap((endpoint) =>
    (getFieldGroups(endpoint) ?? [])
      .flatMap((group) => group.fields)
      .flatMap((field) =>
        [field.path, `${field.path}.exact`].flatMap((form) => {
          const entry = caseSensitiveField(endpoint, form);
          if (!entry) return [];
          const values =
            entry.storedValues ?? (entry.storedCase === 'lower' ? ['a1'] : ['A1', 'A 1/B']);
          return entry.storedValues || entry.storedCase
            ? values.map((value) => ({ endpoint, form, value }))
            : [];
        }),
      ),
  );

  it('sends every cataloged spelling from any case, and changes nothing the second time', () => {
    expect(RULED.length).toBeGreaterThan(200);
    for (const { endpoint, form, value } of RULED) {
      const stored = `${form}:"${value}"`;
      expect(rewriteLetterCase(endpoint, stored), stored).toBe(stored);
      expect(rewriteLetterCase(endpoint, `${form}:"${value.toLowerCase()}"`), stored).toBe(stored);
    }
  });

  it.each([
    ['device/510k', 'product_code:(not OR dxn) AND applicant:"abbott"'],
    ['drug/drugsfda', 'sponsor_name:pfizer AND application_number:nda0214*'],
    ['drug/shortages', 'status:to\\ be\\ discontinued OR status:"RESOLVED"'],
  ])('%s is settled after one pass over %j', (endpoint, search) => {
    const once = rewriteLetterCase(endpoint, search);
    expect(once).not.toBe(search);
    expect(rewriteLetterCase(endpoint, once)).toBe(once);
  });

  // A note telling callers a spelling "matches nothing" must not name one the server corrects.
  it('leaves no catalog note saying a value it rewrites matches nothing', () => {
    let read = 0;
    for (const endpoint of getCatalogedEndpoints()) {
      for (const { note, path } of (getFieldGroups(endpoint) ?? []).flatMap((g) => g.fields)) {
        for (const claim of note.match(/(?:"[^"]+"(?: (?:or|and) )?)+ match(?:es)? nothing/g) ??
          []) {
          for (const [phrase] of claim.matchAll(/"[^"]+"/g)) {
            read += 1;
            const clause = `${path}:${phrase}`;
            expect(rewriteLetterCase(endpoint, clause), `${endpoint} ${clause}`).toBe(clause);
          }
        }
      }
    }
    expect(read).toBeGreaterThan(0);
  });
});

describe('letterCaseHint', () => {
  const STORED = 'the letter case openFDA stores, which openfda_count_values shows.';

  it.each([
    [
      'a wildcard on a listed field',
      'animalandveterinary/event',
      'animal.species:do*',
      `\`animal.species:do*\` matches only in ${STORED}`,
    ],
    [
      'a value whose field is stored in several cases',
      'device/recall',
      'recalling_firm:"medtronic" AND product_code:"lro"',
      `\`product_code:"lro"\` matches only in ${STORED}`,
    ],
    [
      'two values, each once',
      'device/recall',
      'product_code:(lro OR "abc" OR lro)',
      `\`product_code:lro\` and \`product_code:"abc"\` match only in ${STORED}`,
    ],
    [
      'a value in a nested group',
      'device/recall',
      'recalling_firm:"medtronic" AND (product_code : (cac AND (lro)))',
      `\`product_code:cac\` and \`product_code:lro\` match only in ${STORED}`,
    ],
    [
      'a value that is not on the list',
      'drug/shortages',
      'status:"currently"',
      `\`status:"currently"\` matches only in ${STORED}`,
    ],
    [
      'a mixed-case value where one can be stored',
      'drug/drugsfda',
      'sponsor_name:"Pfizer"',
      `\`sponsor_name:"Pfizer"\` matches only in ${STORED}`,
    ],
    [
      'a range on a field stored uppercase',
      'drug/drugsfda',
      'application_number:[nda021430 TO "nda021440"}',
      '`application_number:[nda021430 TO "nda021440"}` matches only in uppercase.',
    ],
    [
      'a comparison on a field stored uppercase',
      'drug/drugsfda',
      'application_number:>=nda021430',
      '`application_number:>=nda021430` matches only in uppercase.',
    ],
    [
      'a regular expression on a field stored uppercase',
      'drug/drugsfda',
      'application_number:/nda02143.*/',
      '`application_number:/nda02143.*/` matches only in uppercase.',
    ],
    [
      'an .exact phrase whose bare path ignores case',
      'drug/label',
      'openfda.brand_name.exact:"advil"',
      '`openfda.brand_name.exact:"advil"` matches only in the letter case openFDA stores; drop .exact to match any case.',
    ],
    [
      'an .exact range on a field stored uppercase',
      'drug/shortages',
      'openfda.application_number.exact:[nda204110 TO nda204120]',
      '`openfda.application_number.exact:[nda204110 TO nda204120]` matches only in uppercase; drop .exact to match any case.',
    ],
    // Without .exact a regular expression reads lowercased words, so dropping it settles nothing.
    [
      'an .exact regular expression',
      'drug/label',
      'openfda.application_number.exact:/nda20411.*/',
      `\`openfda.application_number.exact:/nda20411.*/\` matches only in ${STORED}`,
    ],
    [
      'clauses needing different fixes',
      'drug/drugsfda',
      'sponsor_name:pfiz* AND application_number:/nda02.*/',
      `\`sponsor_name:pfiz*\` matches only in ${STORED} \`application_number:/nda02.*/\` matches only in uppercase.`,
    ],
    // Adjacent unquoted words of a whole-value run are named together (#172).
    [
      'a multi-word unquoted run in a field group',
      'drug/drugsfda',
      'sponsor_name:(Novo Nordisk Inc)',
      `\`sponsor_name:(Novo Nordisk Inc)\` matches only in ${STORED}`,
    ],
    [
      'two multi-word runs separated by OR',
      'drug/drugsfda',
      'sponsor_name:(Novo Nordisk OR Pfizer Pharma)',
      `\`sponsor_name:(Novo Nordisk)\` and \`sponsor_name:(Pfizer Pharma)\` match only in ${STORED}`,
    ],
    [
      'a multi-word run on an .exact field',
      'device/510k',
      'applicant.exact:(Smith and Nephew)',
      '`applicant.exact:(Smith and Nephew)` matches only in the letter case openFDA stores; drop .exact to match any case.',
    ],
    [
      'a partial multi-word run on a listed field',
      'drug/shortages',
      'status:(to be)',
      `\`status:(to be)\` matches only in ${STORED}`,
    ],
    [
      'a multi-word run opening with digits',
      'drug/drugsfda',
      'sponsor_name:(123 Inc)',
      `\`sponsor_name:(123 Inc)\` matches only in ${STORED}`,
    ],
  ])('names %s: %s %j', (_name, endpoint, search, expected) => {
    expect(hint(endpoint, search)).toBe(expected);
  });

  it.each([
    ['a listed value as stored', 'drug/shortages', 'status:"Current"'],
    [
      'a listed multi-word value in a group as stored (#172)',
      'drug/shortages',
      'status:(To Be Discontinued)',
    ],
    ['a multi-word run with no letters (#172)', 'drug/drugsfda', 'sponsor_name:(123 456)'],
    ['a listed value written with an escape', 'drug/shortages', 'status:To\\ Be\\ Discontinued'],
    ['a value on a field stored uppercase', 'drug/drugsfda', 'application_number:"NDA999999"'],
    ['an uppercase range there', 'drug/drugsfda', 'application_number:[NDA1 TO NDA2]'],
    ['a lowercase value on a field stored lowercase', 'device/udi', 'is_rx:true'],
    ['a value with no letter', 'device/recall', 'product_code:"123"'],
    ['an open range', 'other/substance', 'codes.code:[* TO *]'],
    ['a field that ignores case', 'drug/enforcement', 'recalling_firm:"pfizer"'],
    ['an existence clause', 'device/recall', '_exists_:product_code'],
    ['an uncataloged path', 'device/recall', 'openfda.k_number:"k020436"'],
  ])('says nothing for %s: %s %j', (_name, endpoint, search) => {
    expect(hint(endpoint, search)).toBeUndefined();
  });

  it('says nothing when the search matched, or when there was none', () => {
    expect(hint('device/recall', 'product_code:"cac"', 25)).toBeUndefined();
    expect(letterCaseHint('device/recall', undefined, 0)).toBeUndefined();
  });

  it('sends callers to a count every such field supports', () => {
    for (const endpoint of getCatalogedEndpoints()) {
      for (const field of (getFieldGroups(endpoint) ?? []).flatMap((group) => group.fields)) {
        if (field.caseSensitive === 'none') continue;
        expect(countExpression(field), `${endpoint} ${field.path}`).not.toBeNull();
      }
    }
  });
});

describe('timing', { timeout: 0 }, () => {
  it.each<[string, string, (n: number) => string]>([
    ['clauses throughout', 'drug/shortages', (n) => 'status:current '.repeat(n / 15)],
    [
      'distinct clauses throughout',
      'device/recall',
      (n) => Array.from({ length: n / 20 }, (_, i) => `product_code:a${i}`.padEnd(20)).join(''),
    ],
    ['one long value', 'drug/drugsfda', (n) => `sponsor_name:"${'a'.repeat(n)}"`],
    ['one long run of escapes', 'drug/shortages', (n) => `status:"${'\\a'.repeat(n / 2)}"`],
    ['backslashes throughout', 'drug/drugsfda', (n) => `sponsor_name:${'\\\\'.repeat(n / 2)}`],
    ['one group', 'device/510k', (n) => `product_code:(${'abc '.repeat(n / 4)})`],
    [
      'nested groups',
      'device/510k',
      (n) => `product_code:${'('.repeat(n / 2)}a${')'.repeat(n / 2)}`,
    ],
    ['one long regular expression', 'drug/drugsfda', (n) => `sponsor_name:/${'a'.repeat(n)}/`],
    // #172 multi-word storedValues, storesAnd, and line-break shapes.
    [
      'multi-word storedValues group',
      'drug/shortages',
      (n) => `status:(${'to be discontinued or '.repeat(n / 22)}current)`,
    ],
    [
      'huge nested parens after storedValues prefix',
      'drug/drugsfda',
      (n) => `products.marketing_status:(none (${'x '.repeat(n / 2)}))`,
    ],
    [
      'storesAnd lowercase and group',
      'drug/drugsfda',
      (n) => `sponsor_name:(${'a and '.repeat(n / 6)}b)`,
    ],
    // #177 matches in inner groups, which end up out of source order.
    [
      'an inner match before each outer one',
      'cosmetic/event',
      (n) => `report_type:(${'(expedited (15-day)) expedited (15-day) OR '.repeat(n / 43)}direct)`,
    ],
    [
      'a match after each nested group',
      'drug/shortages',
      (n) => `status:${'('.repeat(n / 25)}current${' OR to be discontinued)'.repeat(n / 25)}`,
    ],
    ['one long line ending in a break', 'drug/drugsfda', (n) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', 'drug/drugsfda', (n) => '  \r\n'.repeat(n / 4)],
  ])('stays linear on %s', (_name, endpoint, build) => {
    for (const run of [rewriteLetterCase, hint]) {
      const { t5k, t320k } = linearTiming(
        (search: string) => run(endpoint, search),
        build(5_000),
        build(320_000),
      );
      expect(t320k / t5k).toBeLessThan(256);
      expect(t320k).toBeLessThan(500_000);
    }
  });
});
