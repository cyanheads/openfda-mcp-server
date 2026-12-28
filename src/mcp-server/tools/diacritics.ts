/**
 * @fileoverview The accent fold that caller text and the words of an FDA data
 * file share. It imports nothing from this repo, so any module can use it
 * without an import cycle.
 * @module mcp-server/tools/diacritics
 */

/** A character canonical decomposition can change. */
const NON_ASCII = /\P{ASCII}/gu;

/** A combining mark, as canonical decomposition splits it from its letter. */
const COMBINING_MARK = /\p{Mn}/gu;

/**
 * `text` with each canonical diacritic dropped: it is decomposed (NFD) and its
 * combining marks removed, so `é` → `e`, `Å` → `A`, and a lone combining mark
 * → nothing. Canonical decomposition only, so a character with none (`™`, `®`,
 * `ø`, a CJK character) is unchanged.
 *
 * One pass, a character at a time, in time linear in the text.
 */
export function foldDiacritics(text: string): string {
  return text.replace(NON_ASCII, (character) =>
    character.normalize('NFD').replace(COMBINING_MARK, ''),
  );
}
