/**
 * @fileoverview Shared formatting helpers for tool format() functions.
 * @module mcp-server/tools/format-utils
 */

import { markdown } from '@cyanheads/mcp-ts-core/utils';
import { OPENFDA_MAX_SKIP } from '@/mcp-server/tools/schema-utils.js';
import {
  AGGREGATE_ROUTE,
  type StagingStopCause,
  stagingStopCause,
} from '@/services/openfda/canvas-spill.js';
import { type OversizedRecordFields, oversizedRecordLine } from '@/services/openfda/page-budget.js';
import {
  type OmissionFields,
  omissionLine,
  type ProjectionFields,
  projectionLine,
} from '@/services/openfda/record-projection.js';

/** `a`, `a and b`, or `a, b, and c`. */
export const listed = (items: readonly string[]) =>
  items.length <= 2
    ? items.join(' and ')
    : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;

/**
 * Caller text interpolated into server-authored prose — an enrichment notice —
 * as a code literal a CommonMark parse reads back exactly, with nothing escaped:
 * a one-line value as an inline code span, a value holding a line break as a
 * fenced block on lines of its own. The framework renders a `notice` into the
 * `content[]` trailer as live Markdown and leaves embedded untrusted text to the
 * notice's author, so a wildcard query's `*` would otherwise render as emphasis.
 * A backslash escape is no fix: in a Lucene query `\*` means a literal asterisk,
 * so a query copied out of an escaped notice would mean something else.
 *
 * The span and fence come from the framework's `MarkdownBuilder` — sized one
 * backtick past the longest run in the value, padded where CommonMark would
 * strip or merge a character — the same rule the trailer applies to `echo`
 * values. A span reads a line break back as a space, hence the fence; the
 * leading and trailing line feeds put its fences at the start of a line, where
 * a fence must stand to open and close. CR and CRLF become LF, as a fence reads
 * them back anyway. The notice blockquote prefixes every line, fence lines
 * included, so the block stays inside the quote.
 */
export function codeLiteral(value: string): string {
  if (!/[\r\n]/.test(value)) return markdown().inlineCode(value).build();
  return `\n${markdown().codeBlock(value.replace(/\r\n?/g, '\n')).build()}\n`;
}

/** Truncate a string, appending ellipsis when trimmed. */
export function truncate(value: string | undefined | null, max: number): string {
  if (!value) return 'N/A';
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

/** Convert a snake_case field key to a human-readable label. */
export function humanizeField(key: string): string {
  return key.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/**
 * One upstream value as inline text — a primitive as-is, a primitive list joined
 * by `, `, an object as `key=value; …` — or null when it holds nothing to show.
 */
export function renderValue(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (isPrimitive(value)) return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    if (value.every((v) => v == null || isPrimitive(v))) {
      const joined = value.filter((v) => v != null && v !== '').join(', ');
      return joined ? joined : null;
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return null;
    const parts: string[] = [];
    for (const [k, v] of entries) {
      if (v == null || v === '') continue;
      if (isPrimitive(v)) parts.push(`${k}=${v}`);
      else if (Array.isArray(v) && v.every((x) => x == null || isPrimitive(x))) {
        const joined = v.filter((x) => x != null && x !== '').join(', ');
        if (joined) parts.push(`${k}=${joined}`);
      } else {
        parts.push(`${k}=${JSON.stringify(v)}`);
      }
    }
    return parts.length > 0 ? parts.join('; ') : null;
  }
  return null;
}

/**
 * What a Markdown table cell must escape, one character per match:
 * line endings (they end the row), `|` (it splits the cell), the emphasis, code,
 * link, and strikethrough markers, and the characters whose meaning depends on
 * what follows — a `\` before ASCII punctuation or a line break (the break
 * becomes `<br>`, whose `<` it would otherwise escape), a `<` that can open a
 * tag, an `&` that completes a character reference, and a `_` not flanked by
 * alphanumerics on both sides. Every alternative is a single character or a
 * bounded lookaround except the reference check, which stops at the first
 * character outside its run, so the scan stays linear.
 */
const CELL_ESCAPE =
  /\r\n?|\n|[|*`[\]~]|\\(?=[!-/:-@[-`{-~\r\n])|<(?=[A-Za-z/!?])|&(?=#\d+;|#[xX][0-9a-fA-F]+;|[A-Za-z][A-Za-z0-9]*;)|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/
    .source;

/**
 * Where a GFM parser can start an extended autolink — `http://`, `https://`,
 * and `www.` in any case, plus `ftp://`, which marked also links.
 */
const LINK_OPENER = /(?:[Hh][Tt][Tt][Pp][Ss]?|[Ff][Tt][Pp]):\/\/|[Ww][Ww][Ww]\./.source;

/** One left-to-right scan: a link opener, or a character the cell must escape. */
const CELL_SCAN_RE = new RegExp(`${LINK_OPENER}|${CELL_ESCAPE}`, 'g');
/** The cell escapes alone, tested at one position. */
const CELL_ESCAPE_AT_RE = new RegExp(CELL_ESCAPE, 'y');
/** What ends an autolink's span in both parsers: whitespace or `<`. */
const SPAN_END_RE = /[\s<]/g;
/** The ASCII domain an exempt autolink must open with. */
const DOMAIN_RE = /[A-Za-z0-9_.-]*/y;
/** Characters GFM trims off the end of an autolink (`&name;` references aside). */
const LINK_TRAIL = new Set(['!', '"', "'", ')', '*', ',', '.', ':', ';', '?', '_', '~', ']']);

/**
 * The whitespace-delimited stretch of text a link opener's autolink can cover,
 * measured once and shared by every opener inside it so the scan stays linear.
 */
interface LinkSpan {
  /** Index of the whitespace or `<` that ends the span, or the text length. */
  end: number;
  /** Last `|`, or `]` before `(` or `[` — micromark ends the link there and leaves the rest as Markdown. */
  lastBreak: number;
  lastCloseParen: number;
  /** Last index in the span (or an escaped `<` ending it) the escaper would change; -1 when none. */
  lastEscape: number;
  lastOpenParen: number;
  /** The trimmed trail holds an emphasis marker or a character reference — raw, either would render. */
  unsafeTrail: boolean;
}

function measureLinkSpan(text: string, start: number): LinkSpan {
  SPAN_END_RE.lastIndex = start;
  const end = SPAN_END_RE.exec(text)?.index ?? text.length;
  const span: LinkSpan = {
    end,
    lastBreak: -1,
    lastCloseParen: -1,
    lastEscape: -1,
    lastOpenParen: -1,
    unsafeTrail: false,
  };
  for (let i = start; i <= end && i < text.length; i++) {
    const c = text[i];
    const bracketBreak = c === ']' && (text[i + 1] === '(' || text[i + 1] === '[');
    if (c === '|' || bracketBreak) span.lastBreak = i;
    else if (c === '(') span.lastOpenParen = i;
    else if (c === ')') span.lastCloseParen = i;
    CELL_ESCAPE_AT_RE.lastIndex = i;
    if ('|*`[]~\\<&_'.includes(c as string) && CELL_ESCAPE_AT_RE.test(text)) span.lastEscape = i;
  }
  for (let i = end; i > start; i--) {
    const c = text[i - 1] as string;
    if (c === ';') {
      let j = i - 2;
      while (j > start && /[A-Za-z0-9]/.test(text[j] as string)) j--;
      if (text[j] === '&' && /[A-Za-z]/.test(text[j + 1] as string) && j + 1 < i - 1) {
        span.unsafeTrail = true;
        break;
      }
    } else if (!LINK_TRAIL.has(c)) break;
    if (c === '*' || c === '_' || c === '~') {
      span.unsafeTrail = true;
      break;
    }
  }
  return span;
}

/**
 * Whether the autolink opening at `at` can render verbatim: marked and
 * micromark both link it from its first character, end it only by trimming
 * plain punctuation, and leave nothing after it that Markdown would read.
 * Inside such a link a backslash escape is literal text — it would show in the
 * link and its address — so the span is emitted unescaped. `|` and line breaks
 * never reach one: a `|` disqualifies the span and a line break ends it.
 */
function exemptLink(
  text: string,
  at: number,
  opener: string,
  span: LinkSpan,
  continues: boolean,
): boolean {
  if (continues && span.end === text.length) return false;
  if (text[span.end] === '<' || span.unsafeTrail || span.lastBreak >= at) return false;
  if (span.lastOpenParen >= at && span.lastOpenParen > span.lastCloseParen) return false;
  const prev = text[at - 1];
  if (opener.endsWith('.')) {
    if (opener !== 'www.') return false;
    if (prev !== undefined && !' \t(*[]~'.includes(prev)) return false;
  } else {
    if (/^ftp/i.test(opener)) return false;
    if (prev !== undefined && /[A-Za-z0-9._+-]/.test(prev)) return false;
  }
  DOMAIN_RE.lastIndex = at + opener.length;
  const domain = DOMAIN_RE.exec(text)?.[0] ?? '';
  if (!/^[A-Za-z0-9](?:.*[A-Za-z0-9-])?$/.test(domain)) return false;
  if (text.charCodeAt(at + opener.length + domain.length) >= 0x80) return false;
  return !domain
    .split('.')
    .slice(-2)
    .some((segment) => segment.includes('_'));
}

/**
 * Escape text for a Markdown table cell so it renders as one cell holding the
 * original text. Only characters that would change the rendering are escaped,
 * so identifiers and ordinary text stay byte-identical — `recall_number`,
 * `p<0.05`, `AT&T`, and `CARBIDOPA\LEVODOPA` pass through, since agents copy
 * spans out of `content[]`. Line breaks become `<br>`.
 *
 * GFM links a bare `http://`, `https://`, or `www.` address from the raw text,
 * so a backslash inside one would show in the link and corrupt a copied URL.
 * An address both parsers link whole is emitted verbatim; one they would read
 * differently, and that needs an escape, has its opener's `:` or `.` escaped
 * instead, so it renders as plain text.
 */
export function escapeTableCell(text: string): string {
  return escapeCell(text, false);
}

/**
 * `escapeTableCell` for a fragment of a cell that other output follows
 * directly. Its end is escaped as though ASCII punctuation came next — a
 * trailing `<` or `\` is escaped — and an address reaching the end could run
 * into that output, so it is never kept as a link.
 */
export function escapeTableCellFragment(text: string): string {
  return escapeCell(`${text}!`, true).slice(0, -1);
}

function escapeCell(text: string, continues: boolean): string {
  let out = '';
  let from = 0;
  let span: LinkSpan | undefined;
  CELL_SCAN_RE.lastIndex = 0;
  for (let match = CELL_SCAN_RE.exec(text); match; match = CELL_SCAN_RE.exec(text)) {
    const at = match.index;
    const token = match[0];
    if (token.length < 4) {
      out += `${text.slice(from, at)}${token.startsWith('\r') || token === '\n' ? '<br>' : `\\${token}`}`;
      from = at + token.length;
      continue;
    }
    if (!span || at >= span.end) span = measureLinkSpan(text, at);
    if (span.lastEscape < at || exemptLink(text, at, token, span, continues)) {
      out += text.slice(from, span.end);
      from = span.end;
    } else {
      const killAt = token.endsWith('.') ? at + 3 : at + token.length - 3;
      out += `${text.slice(from, killAt)}\\${text[killAt]}`;
      from = killAt + 1;
    }
    CELL_SCAN_RE.lastIndex = from;
  }
  return out + text.slice(from);
}

/**
 * Flatten CR, LF, and CRLF to a space, for upstream or caller text placed on a
 * line whose structure it must not change — a record heading, a `**Label:**`
 * line, a list item — so a value cannot open a new heading or list item.
 */
export function singleLine(text: string): string {
  return text.replace(/\r\n?|\n/g, ' ');
}

/**
 * Even unmatched delimiters can pair across values and soft breaks. Intraword
 * underscores and ordinary comparisons, ampersands and backslashes stay raw.
 * A closing hash run can disappear in an ATX heading.
 */
const COMMONMARK_SYNTAX =
  /^[ \t]|[ \t]$|(?:^|[ \t])#+$|[*`]|\][([]|\\(?=[!-/:-@[-`{-~]|$)|<(?=[A-Za-z/!?])|&(?=#\d+;|#[xX][0-9a-fA-F]+;|[A-Za-z][A-Za-z0-9]*;)|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/;

// GFM also has strikethrough. A bare URL like https://example.org/~user is safe in both.
const needsCode = (text: string) => text.includes('~') || COMMONMARK_SYNTAX.test(text);

/**
 * GFM treats a bare URL as one link. CommonMark can pair markers even
 * across two URLs, so use an explicit autolink for sensitive paths.
 * Keep sentence punctuation and unmatched closing parentheses outside.
 */
function recordAddress(link: string): string {
  if (!COMMONMARK_SYNTAX.test(link)) return link;
  if (link.includes('>')) return codeLiteral(link);
  let balance = 0;
  for (const c of link) {
    if (c === '(') balance++;
    if (c === ')') balance--;
  }
  let end = link.length;
  while (end > 0 && LINK_TRAIL.has(link[end - 1] as string)) {
    if (link[end - 1] === ')') {
      if (balance >= 0) break;
      balance++;
    }
    end--;
  }
  const address = link.slice(0, end);
  const trail = link.slice(end);
  if (!address.startsWith('www.')) return `<${address}>${trail}`;
  // A scheme-less address needs a link destination, where references and escapes are active.
  const destination = address.replaceAll('&', '&amp;').replaceAll('\\', '\\\\');
  return `[${codeLiteral(address)}](<http://${destination}>)${trail}`;
}

/** Protect a single-line value, keeping bare web addresses outside code spans. */
export function recordText(value: string): string {
  const text = singleLine(value);
  if (!needsCode(text)) return text;
  let out = '';
  let from = 0;
  // Keep whitespace and the '=' in key=value outside code. A URL may itself
  // contain another URL in a query parameter, so measure each span just once.
  let span: LinkSpan | undefined;
  for (const match of text.matchAll(/(?<![^\s=])\(?(?:https?:\/\/|www\.)/gi)) {
    const start = match.index;
    if (span && start < span.end) continue;
    const opener = match[0].startsWith('(') ? match[0].slice(1) : match[0];
    const at = start + match[0].length - opener.length;
    span = measureLinkSpan(text, at);
    if (!exemptLink(text, at, opener, span, false)) continue;
    const before = text.slice(from, Math.max(from, start - 1));
    out += needsCode(before) ? codeLiteral(before) : before;
    out += text.slice(from + before.length, at);
    out += recordAddress(text.slice(at, span.end));
    out += text.slice(span.end, span.end + 1);
    from = span.end + 1;
  }
  if (from === 0) return codeLiteral(text);
  const rest = text.slice(from);
  return out + (needsCode(rest) ? codeLiteral(rest) : rest);
}

/** Interpolations are record data. Only the template itself contains Markdown. */
export function recordLine(parts: TemplateStringsArray, ...values: unknown[]): string {
  return String.raw({ raw: parts }, ...values.map((value) => recordText(String(value))));
}

/** Protect list text without escaping the opening backticks of a generated code span. */
export function recordItem(value: string): string {
  const text = recordText(value);
  return text.startsWith('`') ? text : lineContent(text);
}

/**
 * A block marker opening a line, past up to three columns of indent: an ATX
 * heading, a block quote, a bullet, a `*` or `_` thematic break, a `=` setext
 * underline, a line of only `-`, `:`, `|`, and blanks (a `-` thematic break or
 * setext underline, or a table delimiter row), a code fence, an HTML block, a
 * link reference or footnote definition, or a task-list box. An ordinal (`1.`,
 * `12)`) is captured separately, since its escape goes after the digits.
 * Anchored, and built from character-class runs alone — no quantified group or
 * backreference, which JavaScriptCore backtracks quadratically — so it stays
 * linear in both Bun and Node.
 */
const LINE_START_MARKER_RE =
  /^([ \t]{0,3})(?:(?=#{1,6}(?:[ \t]|$)|>|[-+*](?:[ \t]|$)|\*[ \t]*\*[ \t]*\*[* \t]*$|_[ \t]*_[ \t]*_[_ \t]*$|=+[ \t]*$|(?=[-:| \t]*-)[-:|][-:| \t]*$|`{3}|~{3}|<[A-Za-z/!?]|\[.*?\]:|\[[ xX]\](?:[ \t]|$))|(\d{1,9})(?=[.)](?:[ \t]|$)))/;

/**
 * Upstream or caller text that opens a line's content — a list item's text, or
 * a line of its own — rendered so it stays text inside the line the tool opened:
 * line breaks flattened as by {@link singleLine}, and a block marker it opens
 * with escaped. Text that opens with no marker passes through byte-identical.
 */
export function lineContent(text: string): string {
  return singleLine(text).replace(
    LINE_START_MARKER_RE,
    (_match, indent: string, ordinal: string | undefined) =>
      ordinal ? `${indent}${ordinal}\\` : `${indent}\\`,
  );
}

/**
 * Render one value as a table cell — primitives as written, structures as
 * JSON, escaped either way. `String()` on a nested object yields
 * `[object Object]`, which drops every leaf under it from `content[]` while
 * `structuredContent` keeps the whole structure.
 */
export function formatCell(value: unknown): string {
  if (value == null) return '';
  return escapeTableCell(isPrimitive(value) ? String(value) : JSON.stringify(value));
}

/**
 * Render record fields not in the `rendered` set as `**Label:** value` lines.
 * String arrays render as comma-joined values; objects flatten one level into
 * `key=value` pairs; deeper structures fall back to JSON. Skips null, undefined,
 * empty strings, and empty containers. Each value stays on its label line.
 *
 * `rendered` names only the keys a caller's own lines emit **verbatim and
 * unconditionally** — that is what keeps `content[]` complete against a dynamic
 * record. A key whose value is translated (a code mapped to a label), filtered,
 * partially rendered, or rendered only when a sibling is absent must stay out of
 * the set so its full value still reaches `content[]`.
 */
export function formatRemainingFields(
  record: Record<string, unknown>,
  rendered: ReadonlySet<string>,
): string[] {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (rendered.has(key)) continue;
    const formatted = renderValue(value);
    if (formatted == null) continue;
    lines.push(recordLine`**${humanizeField(key)}:** ${formatted}`);
  }
  return lines;
}

/**
 * One labeled list in a record, such as an application's submissions or a
 * report's reactions: the label, then one item per entry carrying `lead`'s parts
 * joined by ` | `, then the entry's other fields as `**Label:** value` lines
 * inside the item, and a blank line ending the list — without it, the next line
 * would continue the last item. Each entry keeps its own fields, so a count or a
 * code is never read as another entry's. `rendered` names the keys `lead`
 * renders verbatim whenever present.
 */
export function listBlock<T extends Record<string, unknown>>(
  label: string,
  entries: readonly T[],
  lead: (entry: T) => unknown[],
  rendered: readonly string[],
): string[] {
  if (entries.length === 0) return [];
  const own = new Set(rendered);
  return [
    `**${label}:**`,
    ...entries.flatMap((entry) => [
      `- ${lead(entry)
        .filter(Boolean)
        .map((part, index) => (index === 0 ? recordItem(String(part)) : recordText(String(part))))
        .join(' | ')}`,
      ...formatRemainingFields(entry, own),
    ]),
    '',
  ];
}

/**
 * Build an empty-result message that distinguishes "no matches" from
 * "paginated past the end". A non-zero `total` settles it — records matched, so
 * the offset overshot and the field hints are noise. openFDA answers both cases
 * with the same 404, and the service recovers the real total for a page at
 * `skip > 0` or read by cursor; only when that recovery failed
 * (`totalUnverified`) does the message name both possibilities. `byCursor`
 * marks a page read by cursor, whose `skip` is the walk position: past the end
 * there, the walk has ended rather than overshot.
 */
export function emptyResultMessage(
  skip: number,
  total: number,
  baseHint: string,
  totalUnverified?: boolean,
  byCursor?: boolean,
): string {
  if (total > 0 && byCursor) {
    return `No records at this cursor: its walk position (${skip}) is past the last of the ${total} matched records, so the cursor walk has ended. Re-run the call from skip 0 to read them again.`;
  }
  if (total > 0) {
    return `No records at skip=${skip}: ${total} matched, so the offset is past the end of the result set. Lower skip to read them.`;
  }
  return totalUnverified
    ? `No results at skip=${skip}. Either no records match or pagination ran past the end of the result set — try skip=0 to confirm. ${baseHint}`
    : baseHint;
}

/** Canvas pointer fields a search tool's `format()` receives when the call staged. */
export interface CanvasResultFields {
  canvas_id?: string | undefined;
  canvas_table?: string | undefined;
  spilled?: boolean | undefined;
  staged_rows?: number | undefined;
  truncated?: boolean | undefined;
  truncated_by?: StagingStopCause | undefined;
}

/**
 * Canvas staging disclosure for `content[]`. Renders whenever the call staged —
 * independent of how many inline rows came back — so the canvas pointer and the
 * staged-vs-matched count never hinge on the size of the inline page. A cut
 * carries `truncated_by` beside `spilled` and names its cause from it. Returns
 * null when the call did not stage.
 */
function canvasStagingLine(total: number, result: CanvasResultFields): string | null {
  if (result.spilled === undefined) return null;
  if (!result.canvas_table) {
    return `> Canvas \`${result.canvas_id}\` acquired; no rows staged (spilled=${result.spilled}, ${total} matched).`;
  }
  const staged = result.staged_rows ?? 0;
  const { truncated_by: cause } = result;
  const fields = `canvas_id \`${result.canvas_id}\`, spilled=${result.spilled}${cause ? `, truncated_by=${cause}` : ''}`;
  const cut = cause
    ? ` Truncated: staging stopped at ${stagingStopCause(cause)}, so the table holds the first ${staged} records — narrow the query for a complete set.${AGGREGATE_ROUTE}`
    : '';
  return `> Staged ${staged} of ${total} matched rows on canvas table \`${result.canvas_table}\` (${fields}) — openfda_dataframe_describe for its columns, then openfda_dataframe_query for SQL.${cut}`;
}

/**
 * Explain an empty inline page for a query that did match records. Callers keep
 * their own "nothing matched" wording for `total === 0`, so a search that found
 * records never renders as no results. The staged-table pointer reads from the
 * start of the table: this note only fires once the offset has run past the
 * matched set, and the table never holds more rows than matched, so carrying
 * `skip` into the SQL would hand back a query that returns nothing.
 *
 * Only a page read by cursor reports a `skip` above the ceiling — its walk
 * position — and no `skip` the caller can send reaches those records, so that
 * note points at a walk from `skip: 0` instead.
 */
function emptyPageNote(
  total: number,
  skip: number,
  result?: CanvasResultFields | undefined,
): string {
  const route =
    skip > OPENFDA_MAX_SKIP
      ? 'Re-run the call from skip 0 and follow next_cursor to read matched records.'
      : 'Lower skip to read matched records.';
  const base = `No records in this page: ${total} matched, but skip=${skip} is past the end of the result set. ${route}`;
  if (!result?.canvas_table) return base;
  const held = result.truncated
    ? `the first ${result.staged_rows ?? 0} of them`
    : `all ${total} of them`;
  return `${base} The staged table holds ${held} — openfda_dataframe_query with \`SELECT * FROM ${result.canvas_table} LIMIT 10\`.`;
}

/**
 * Qualify a tool's no-match line when the total behind it is unverified. openFDA
 * answers a page past the end of a result set with the same empty payload it
 * uses for a genuine miss; the service recovers the real total, and when that
 * recovery failed (`totalUnverified`) the flat wording would assert something
 * the response cannot support.
 */
export function noMatchNote(miss: string, skip: number, totalUnverified?: boolean): string {
  return totalUnverified
    ? `${miss.replace(/\.$/, '')} at skip=${skip} — either nothing matched or the offset ran past the end of the result set. Retry with skip=0 to tell them apart.`
    : miss;
}

/** The `meta` block a search tool's response carries. */
interface ResultMeta {
  lastUpdated: string;
  limit: number;
  skip: number;
  total: number;
  totalUnverified?: boolean | undefined;
}

/**
 * Metadata header that opens a search tool's `content[]` on every branch, a
 * no-match included, so a text-only client sees the dataset date, offset, and
 * page size `structuredContent` carries. `lastUpdated` renders as the service
 * reported it — `unknown` on a cold process, never a substitute date. `kind`
 * names the label tool's response arm.
 */
export function resultHeader(meta: ResultMeta, returned: number, kind?: string): string {
  return `**${meta.total} total results** (returned: ${returned}, skip: ${meta.skip}, limit: ${meta.limit}${kind ? `, kind: ${kind}` : ''}) | Data updated: ${meta.lastUpdated}`;
}

/**
 * The lines that open a search tool's `content[]` on every branch, in order: the
 * metadata header, the `next_cursor` line when the page carries one — the same
 * token as `structuredContent.next_cursor`, as a code span a caller copies back
 * exactly — then the disclosures that hold regardless of row count — the
 * `fields` projection line, the left-out paths line (`omitted_fields`), the
 * oversized-record line, then the canvas staging line whenever the call staged.
 * The branch body (the no-match line, the past-the-end note, or the records)
 * follows. Each entry is one line — the
 * dataset date and the oversized record's field paths come from upstream —
 * ending in a newline, so joining on `\n` separates the blocks with a blank line.
 */
export function searchLead(
  result: CanvasResultFields &
    OversizedRecordFields &
    ProjectionFields &
    OmissionFields & {
      meta: ResultMeta;
      next_cursor?: string | undefined;
      results: unknown[];
    },
): string[] {
  return [
    resultHeader(result.meta, result.results.length),
    result.next_cursor ? `next_cursor: ${codeLiteral(result.next_cursor)}` : null,
    projectionLine(result),
    omissionLine(result),
    oversizedRecordLine(result),
    canvasStagingLine(result.meta.total, result),
  ]
    .filter((line) => line !== null)
    .map((line) => `${singleLine(line)}\n`);
}

/**
 * Render one record a `fields` projection cut down. A tool's curated renderer
 * keys on record shape and fills absent fields with placeholders, both of which
 * misread a projected record — a drug report without `patient` routes to the
 * wrong branch, and a projected-away date would render as `N/A`, a claim the
 * response cannot make. So a projected record gets its identity heading — the
 * first identity key it carries, by key name, which `structuredContent` uses too
 * — and then every field it holds, verbatim and nothing else.
 *
 * A dotted identity key (`products.application_number`) is read through every
 * nested object and array, its values joined in element order. Only a top-level
 * heading key leaves the field lines: a dotted key's top-level block renders
 * whole, since it holds the record's other fields under that block.
 */
export function projectedRecordLines(
  record: Record<string, unknown>,
  identityKeys: readonly string[],
): string[] {
  const valuesAt = (value: unknown, segments: readonly string[]): unknown[] => {
    if (Array.isArray(value)) return value.flatMap((item) => valuesAt(item, segments));
    if (segments.length === 0) return [value];
    if (value === null || typeof value !== 'object') return [];
    const [head = '', ...rest] = segments;
    return Object.hasOwn(value, head)
      ? valuesAt((value as Record<string, unknown>)[head], rest)
      : [];
  };
  const heading = identityKeys
    .map((key) => ({ key, value: renderValue(valuesAt(record, key.split('.'))) }))
    .find((entry) => entry.value !== null);
  return [
    heading ? recordLine`### ${heading.key}: ${heading.value}` : '### Record',
    ...formatRemainingFields(record, new Set(heading ? [heading.key] : [])),
  ];
}

/**
 * Body for an empty inline page: the tool's own no-match line when nothing
 * matched, qualified when the zero total is unverified, and otherwise the
 * past-the-end note — a search that matched records never renders as no
 * results.
 */
export function emptyPageBody(
  result: CanvasResultFields & { meta: Pick<ResultMeta, 'skip' | 'total' | 'totalUnverified'> },
  miss: string,
): string {
  const { skip, total, totalUnverified } = result.meta;
  return total === 0
    ? noMatchNote(miss, skip, totalUnverified)
    : emptyPageNote(total, skip, result);
}
