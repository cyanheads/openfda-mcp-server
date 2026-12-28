/**
 * @fileoverview A set of a table's records as one bit each, so a search of many
 * clauses combines them without walking the records once per clause.
 * @module services/fda-files/record-set
 */

export class RecordSet {
  readonly #bits: Uint32Array;
  readonly #size: number;

  /** An empty set over a table of `size` records. */
  constructor(size: number) {
    this.#bits = new Uint32Array(Math.ceil(size / 32));
    this.#size = size;
  }

  /** Every record of a table of `size`. */
  static all(size: number): RecordSet {
    const set = new RecordSet(size);
    for (let i = 0; i < size; i += 1) set.#set(i);
    return set;
  }

  copy(): RecordSet {
    const set = new RecordSet(this.#size);
    set.#bits.set(this.#bits);
    return set;
  }

  /** Add records by index. */
  add(records: readonly number[]): void {
    for (const i of records) this.#set(i);
  }

  /** Keep the records `other` holds too. */
  keep(other: RecordSet): void {
    this.#combine(other, (mine, theirs) => mine & theirs);
  }

  /** Add the records `other` holds. */
  join(other: RecordSet): void {
    this.#combine(other, (mine, theirs) => mine | theirs);
  }

  /** Drop the records `other` holds. */
  drop(other: RecordSet): void {
    this.#combine(other, (mine, theirs) => mine & ~theirs);
  }

  /** The indexes held, in file order. */
  toIndexes(): number[] {
    const indexes: number[] = [];
    for (let i = 0; i < this.#size; i += 1) {
      if (((this.#bits[i >>> 5] as number) >>> (i & 31)) & 1) indexes.push(i);
    }
    return indexes;
  }

  #combine(other: RecordSet, bits: (mine: number, theirs: number) => number): void {
    for (let i = 0; i < this.#bits.length; i += 1) {
      this.#bits[i] = bits(this.#bits[i] as number, other.#bits[i] as number);
    }
  }

  #set(i: number): void {
    this.#bits[i >>> 5] = (this.#bits[i >>> 5] as number) | (1 << (i & 31));
  }
}
