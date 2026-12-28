/**
 * @fileoverview Barcodes in a caller's `search`. `device/udi` stores the device
 * number alone on `identifiers.id` and matches it whole, while a caller holds what
 * a scanner sent or a label prints: the number between other elements, without its
 * leading zeros, or in lowercase. {@link readBarcodes} sends each in the form
 * stored. A scan is full of characters the query language reads as syntax, so it
 * is read here from the caller's text, before any step that parses the query.
 * @module mcp-server/tools/search-barcodes
 */

import { codeLiteral, listed } from '@/mcp-server/tools/format-utils.js';
import { closerOf, type SourceSpan, unescaped } from '@/mcp-server/tools/search-clauses.js';
import { splice } from '@/mcp-server/tools/search-rewrites.js';

const BARCODE_ENDPOINT = 'device/udi';
const BARCODE_FIELD = 'identifiers.id';

/* --- one barcode --- */

/** Every GS1 number is stored in 14 digits, but for about 1,100 records that keep a 12- or 13-digit one. */
const GTIN_LENGTH = 14;

/** Whether the last digit of a GS1 number is the check digit of the ones before it. */
function checkDigitFits(gtin: string): boolean {
  let sum = 0;
  for (let i = 0; i < gtin.length - 1; i += 1) {
    sum += Number(gtin[gtin.length - 2 - i]) * (i % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10 === Number(gtin.at(-1));
}

/**
 * The stored forms of a GS1 number: itself at 14 digits; at 8, 12, or 13, padded
 * to 14 and as typed. A few numbers are stored with a wrong check digit
 * (`00008315920000`, on 212 devices), so none is asked for one.
 */
function numberForms(digits: string): string[] | undefined {
  if (/^\d{14}$/.test(digits)) return [digits];
  if (!/^(?:\d{8}|\d{12,13})$/.test(digits)) return;
  return [digits.padStart(GTIN_LENGTH, '0'), digits];
}

/**
 * The digits of a number written in parts, as a box prints it under the bars:
 * `0 41167 08045 0`. An NDC and a phone number are written that way too, so the
 * check digit has to fit.
 */
function digitsInParts(value: string): string | undefined {
  if (!/^\d[\d -]*$/.test(value) || !/[ -]/.test(value)) return;
  const digits = value.replace(/[ -]/g, '');
  return numberForms(digits) && checkDigitFits(digits) ? digits : undefined;
}

/** The parenthesized identifier that opens each element of a GS1 scan as printed: `(01)` a device number, `(17)` an expiry date. */
const ELEMENT = /\((\d{2,4})\)/g;

/** A device number at the start of a `(01)` element. */
const ELEMENT_NUMBER = /^\d{12,14}(?!\d)/;

/**
 * The device numbers of a GS1 scan as printed, `(01)08717648227325(17)280328`,
 * wherever `(01)` stands. An `(01)` with no number of that length is passed over:
 * people write one again before a serial number. Text run on to a number leaves
 * the whole value unread, since it can hold another number.
 */
function printedScanForms(value: string): string[] | undefined {
  const elements = [...value.matchAll(ELEMENT)];
  if (elements[0]?.index !== 0) return;
  const forms: string[] = [];
  for (const [i, element] of elements.entries()) {
    if (element[1] !== '01') continue;
    const text = value.slice(element.index + element[0].length, elements[i + 1]?.index).trim();
    const held = digitsInParts(text) ?? text;
    const number = ELEMENT_NUMBER.exec(held)?.[0];
    if (number === undefined) continue;
    if (/\w/.test(held.slice(number.length))) return;
    forms.push(...(numberForms(number) ?? []));
  }
  return forms.length > 0 ? forms : undefined;
}

/** The separator a scanner sends after an element of no fixed length, a lot or a serial number. */
const SEPARATOR_CHARACTER = String.fromCharCode(0x1d);

/** `01` and a number at the start of a scan or after a separator, with any dates ahead of it, whose length is fixed. */
const SENT_NUMBER = /^(?:1[1-7]\d{6})*01(\d{14})(?=\w|\W*(?:\d|$))/;

/**
 * The device number of a GS1 scan as a scanner sends it: `01`, the number, then
 * the next element run on to it or after a separator. Only a check digit that
 * fits tells it from another number that opens with `01`.
 */
function sentScanForms(value: string): string[] | undefined {
  const gtin = value
    .split(SEPARATOR_CHARACTER)
    .map((run) => SENT_NUMBER.exec(run)?.[1])
    .find((number) => number !== undefined && checkDigitFits(number));
  return gtin === undefined ? undefined : [gtin];
}

/** The fewest characters any identifier is stored in. */
const SHORTEST_ID = 6;

/** Every character of a HIBCC barcode, at the value the check character is summed from. */
const HIBCC_CHARACTERS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%';

/** Whether the last character of a HIBCC scan of `id` alone is the check character of the ones before it. */
function checkCharacterFits(id: string): boolean {
  let sum = 0;
  for (const char of `+${id.slice(0, -1)}`.toUpperCase()) sum += HIBCC_CHARACTERS.indexOf(char);
  return HIBCC_CHARACTERS[sum % HIBCC_CHARACTERS.length] === id.slice(-1).toUpperCase();
}

/**
 * The device number of a HIBCC scan, `+B614AB20001/$$+722C00129`. It opens with
 * `+` and ends at the first `/` or `$`, neither of which is stored. With no such
 * mark the last character can be the check character a scanner adds, which is not
 * stored either, so where it fits as one the number goes out with and without it:
 * one stored number in 40 ends in a character that fits by chance. A second
 * barcode after the first opens with a `+` of its own. A label prints asterisks
 * around the whole.
 */
function hibccForms(value: string): string[] | undefined {
  const [scan, id = ''] = /^\*?\++([A-Za-z0-9]+)/.exec(value) ?? [];
  if (scan === undefined || id.length < SHORTEST_ID) return;
  const rest = value.slice(scan.length);
  const number = numberForms(id);
  if (/^[/$]/.test(rest)) return number ?? [id];
  // Any of `-`, `.`, a space, `%`, and `+` can be a check character, and none is stored.
  const end = /^([-. %+]?)(?:\+|\*?$)/.exec(rest);
  if (!end) return;
  return number ?? (end[1] || !checkCharacterFits(id) ? [id] : [id, id.slice(0, -1)]);
}

/**
 * The device number of an ISBT 128 scan, `=/W4184428010T0473=,000025`: the 16
 * characters after `=/` on a tissue product, or the 10 after `=)` on a blood bag.
 */
function isbtForms(value: string): string[] | undefined {
  const [, tissue, bag] =
    /^=(?:\/([A-Za-z0-9]{16})|\)([A-Za-z0-9]{10}))(?![A-Za-z0-9])/.exec(value) ?? [];
  const id = tissue ?? bag;
  return id === undefined ? undefined : [id];
}

/** An identifier typed whole, with a lowercase letter and the digit every stored one holds. */
function lettersForms(value: string): string[] | undefined {
  const isId = value.length >= SHORTEST_ID && /^[A-Za-z0-9]+$/.test(value);
  return isId && /[a-z]/.test(value) && /\d/.test(value) ? [value] : undefined;
}

/**
 * The forms `device/udi` can store a typed identifier in, likeliest first, or
 * `undefined` when it is no barcode: a number of another length, text, or text
 * around a number. Nine identifiers are stored with a lowercase letter, so one
 * typed in lowercase goes out both ways.
 */
function storedForms(typed: string): string[] | undefined {
  const value = typed.trim();
  const forms =
    numberForms(digitsInParts(value) ?? value) ??
    printedScanForms(value) ??
    sentScanForms(value) ??
    hibccForms(value) ??
    isbtForms(value) ??
    lettersForms(value);
  if (!forms) return;
  const cased = forms.flatMap((form) => (/[a-z]/.test(form) ? [form.toUpperCase(), form] : [form]));
  return [...new Set(cased)];
}

/* --- the values on the field --- */

/** A value on `identifiers.id`, as the scan found it. */
interface TypedValue {
  /** True for a bare scan as printed, whose parentheses would open a group. */
  readonly grouping: boolean;
  /** The value's characters, its quotes included. */
  readonly span: SourceSpan;
  /** What it says: its escapes resolved and its quotes left out. */
  readonly text: string;
}

/** An open group during the scan: whether its bare values are on the field, and those found so far. */
interface Frame {
  readonly onField: boolean;
  readonly values: TypedValue[];
}

const at = (pattern: RegExp, search: string, index: number) => {
  pattern.lastIndex = index;
  return pattern.exec(search);
};

/** The field with its colon, where a clause can start. */
const FIELD_PREFIX = /(?<![^\s()+\-!"])identifiers\.id *: */y;
/** Any other field with its colon. */
const OTHER_PREFIX = /[A-Za-z_][A-Za-z0-9_.]* *: */y;
/** A `+` that URL form writes for the space before an operator word or the next clause. */
const SEPARATOR = /\+(?:(?:AND|OR|NOT)(?=\+)|[A-Za-z_][A-Za-z0-9_.]*:)/iy;
/** An operator word standing alone, where the next value would be. */
const OPERATOR = /(?:AND|OR|NOT)(?=[\s+(]|$)/iy;
/** A printed scan's first element with its text or the next one right after it, or eight digits after spaces, in one run or in parts. */
const PRINTED_SCAN = /\(\d{2,4}\)(?=[^\s()]|\(\d{2,4}\)| +\d(?: ?\d){7})/y;
/** An element of a printed scan, with the spaces some labels print around it. */
const NEXT_ELEMENT = / *\(\d{2,4}\) */y;
/** A HIBCC scan in a group, where a `+` before a phrase or a number is the required operator. */
const HIBCC_IN_GROUP = /\+(?:\\.|[A-Za-z0-9])*?(?:[A-Za-z]|(?<=\d)[/$\\])/y;

/** Where an unquoted value ends: a space, a quote, a parenthesis, or a URL-form separator. */
function wordEnd(search: string, from: number): number {
  let i = from;
  while (i < search.length && !/[\s"()]/.test(search[i] as string)) {
    if (search[i] === '\\') i += 1;
    else if (search[i] === '+' && at(SEPARATOR, search, i)) break;
    i += 1;
  }
  return Math.min(i, search.length);
}

/** Digits in up to six parts, a space between each. */
const SPACED_DIGITS = /\d+(?: \d+){1,5}(?![^\s()])/y;

/** Where an unquoted value ends: with its word, or past every part of a number written in parts. */
function valueEnd(search: string, from: number): number {
  const parts = at(SPACED_DIGITS, search, from)?.[0];
  return parts && digitsInParts(parts) ? from + parts.length : wordEnd(search, from);
}

/** Where a printed scan opening at `from` ends: past each element, and the text it holds. */
function printedScanEnd(search: string, from: number): number {
  let end = from;
  for (let next = at(NEXT_ELEMENT, search, end); next; next = at(NEXT_ELEMENT, search, end)) {
    const text = end + next[0].length;
    const isText = !at(OPERATOR, search, text) && !at(OTHER_PREFIX, search, text);
    // Spaces after an element are its own only when its text follows them.
    end = isText ? valueEnd(search, text) : end + next[0].trimEnd().length;
  }
  return end;
}

/**
 * Every value on `identifiers.id`, a list per clause or `field:( … )` group. One
 * pass over the text, reading no more of the query language than it takes to pass
 * over the phrases, ranges, regular expressions, and other clauses around them.
 */
function valuesOnField(search: string): TypedValue[][] {
  const lists: TypedValue[][] = [];
  const stack: Frame[] = [{ onField: false, values: [] }];
  const frame = () => stack[stack.length - 1] as Frame;
  const open = (onField: boolean) => {
    const values: TypedValue[] = [];
    if (onField) lists.push(values);
    stack.push({ onField, values });
  };

  /** Read the value opening at `i` onto `values`, and return where it ends; `undefined` where a group opens. */
  const readValue = (i: number, values: TypedValue[]): number | undefined => {
    const char = search[i];
    if (char === '(' && !at(PRINTED_SCAN, search, i)) return;
    if (char === '"' || char === "'") {
      const close = char === '"' ? closerOf(search, i) : closingApostrophe(search, i);
      if (close === undefined || close === search.length) return i + 1;
      const span = { start: i, end: close + 1 };
      values.push({ grouping: false, span, text: unescaped(search.slice(i + 1, close)) });
      return span.end;
    }
    const closer = closerOf(search, i);
    if (closer !== undefined) return closer + 1;
    const grouping = char === '(';
    const end = grouping ? printedScanEnd(search, i) : valueEnd(search, i);
    const written = search.slice(i, end);
    // A wildcard matches part of a value, so it is no barcode, except where a group would be read or a HIBCC label begins.
    const isWhole =
      grouping || written.startsWith('*+') || !written.replace(/\\./gs, '').includes('*');
    if (isWhole && end > i) {
      values.push({ grouping, span: { start: i, end }, text: unescaped(written) });
    }
    return Math.max(end, i + 1);
  };

  let i = 0;
  while (i < search.length) {
    const char = search[i] as string;
    const { onField, values } = frame();
    if (char === ')') {
      if (stack.length > 1) stack.pop();
      i += 1;
      continue;
    }
    const field = at(FIELD_PREFIX, search, i);
    if (field) {
      i += field[0].length;
      const alone: TypedValue[] = [];
      const end = /[\s)]/.test(search[i] ?? ' ') ? i : readValue(i, alone);
      if (end === undefined) {
        open(true);
        i += 1;
      } else {
        lists.push(alone);
        i = end;
      }
      continue;
    }
    if (!onField) {
      if (char === '(') open(false);
      // A slash inside a word is part of it, not a regular expression's.
      const inWord = char === '/' && /[A-Za-z0-9]/.test(search[i - 1] ?? '');
      const closer = inWord ? undefined : closerOf(search, i);
      if (closer !== undefined) i = closer;
      i += char === '\\' ? 2 : 1;
      continue;
    }
    const other = at(OTHER_PREFIX, search, i);
    if (other) {
      i += other[0].length;
      if (search[i] === '(') {
        open(false);
        i += 1;
      } else i = readValue(i, []) ?? i;
      continue;
    }
    const operator = at(OPERATOR, search, i);
    if (operator) {
      i += operator[0].length;
      continue;
    }
    const isPlus = char === '+' && (at(SEPARATOR, search, i) || !at(HIBCC_IN_GROUP, search, i));
    const end = isPlus || /[\s\-!]/.test(char) ? i + 1 : readValue(i, values);
    if (end === undefined) open(true);
    i = end ?? i + 1;
  }
  return lists;
}

/** The `'` that closes the value opened at `open`: the next one, where a value can end after it. */
function closingApostrophe(search: string, open: number): number | undefined {
  const close = search.indexOf("'", open + 1);
  return close !== -1 && /[\s)+]/.test(search[close + 1] ?? ' ') ? close : undefined;
}

/* --- exports --- */

/** A search with its barcodes read. */
export interface BarcodeReading {
  /** The search with each value sent in another form blanked out, every other character at its own index. */
  readonly blanked: string;
  readonly search: string;
  /** Each barcode as sent. */
  readonly stored: readonly string[];
  /** Each bare scan with no device number, quoted whole. */
  readonly unstored: readonly string[];
}

const quote = (text: string) => `"${text}"`;

/**
 * Send each barcode on `identifiers.id` in the form `device/udi` stores, on that
 * endpoint alone. Several forms go out as alternatives in a group of their own. A
 * value whose every form is already beside it in its group is one this step wrote,
 * so a second pass changes nothing. A bare printed scan with no device number is
 * quoted, since openFDA would read its parentheses as a group and look for the
 * rest in every field.
 */
export function readBarcodes(endpoint: string, search: string): BarcodeReading {
  const stored: string[] = [];
  const unstored: string[] = [];
  const edits: { span: SourceSpan; text: string }[] = [];
  const blanks: { span: SourceSpan; text: string }[] = [];
  const lists =
    endpoint === BARCODE_ENDPOINT && search.includes(BARCODE_FIELD) ? valuesOnField(search) : [];
  for (const values of lists) {
    const typed = new Set(values.map(({ text }) => text));
    for (const { grouping, span, text } of values) {
      const forms = storedForms(text);
      if (forms) {
        if (forms.includes(text) && forms.every((form) => typed.has(form))) continue;
        const sent = forms.map(quote).join(' OR ');
        stored.push(sent);
        edits.push({ span, text: forms.length === 1 ? sent : `(${sent})` });
        blanks.push({ span, text: ' '.repeat(span.end - span.start) });
      } else if (grouping) {
        const whole = quote(search.slice(span.start, span.end));
        unstored.push(whole);
        edits.push({ span, text: whole });
      }
    }
  }
  return { blanked: splice(search, blanks), search: splice(search, edits), stored, unstored };
}

/** The notice naming each barcode as sent, or `undefined` when none was changed. */
export function barcodeNotice({ stored, unstored }: BarcodeReading): string | undefined {
  const named = (values: readonly string[]) => listed([...new Set(values)].map(codeLiteral));
  const notices = [
    stored.length > 0
      ? `Sent each barcode on ${BARCODE_FIELD} as ${BARCODE_ENDPOINT} stores it: ${named(stored)}.`
      : '',
    unstored.length > 0
      ? `Found no device number in ${named(unstored)}, so it went out as one value.`
      : '',
  ];
  return notices.filter(Boolean).join(' ') || undefined;
}
