// The rules of the redirect table (docs/spec/README.md chapters 3 and 6, docs/adr/0023), on the
// entries in memory, so manual edits, CSV imports, moved addresses and deletions follow the same
// rules and can be tested without a database. The table holds one invariant: no entry leads to
// another entry's source, so every 301 is one hop and the table has no loops.
//
// - An entry that leads to another entry's source is collapsed onto that entry's target; one
//   that would lead back to itself is refused (`loop`), one that leads to a 410 too
//   (`target_gone`).
// - Entries that led to a new entry's source follow it: to its target, or to 410.
// - Content first: an address that is published (again) has no entry; one written by hand is
//   refused (`from_live`), automatic ones are removed.
import type { RedirectStatus } from '@bluepax/db';
import { chainKey } from './paths.ts';

export interface RedirectRule {
  /** Source path in normal form (normalizeSource). */
  from: string;
  /** Target (normalizeTarget) of a 301; null for 410. */
  to: string | null;
  status: RedirectStatus;
}

/** Why a manual or imported entry is refused. */
export type PlanIssue = 'loop' | 'target_gone' | 'from_live';

/** What changed in the table: sources to delete, and entries to insert or update. */
export interface PlanChanges<M> {
  removed: string[];
  /** Entries an operation wrote, with what the operation says about them (source, content…). */
  written: { rule: RedirectRule; meta: M }[];
  /** Entries that only followed another one (new target or 410); their other fields stay. */
  followed: RedirectRule[];
}

const same = (a: RedirectRule | undefined, b: RedirectRule | undefined) =>
  a?.to === b?.to && a?.status === b?.status;

export class RedirectPlan<M> {
  readonly #entries = new Map<string, RedirectRule>();
  readonly #original = new Map<string, RedirectRule>();
  /** Sources of the entries that lead to a path (chainKey of their target). */
  readonly #byTarget = new Map<string, Set<string>>();
  readonly #written = new Map<string, M>();
  readonly #touched = new Set<string>();

  constructor(entries: Iterable<RedirectRule>) {
    for (const entry of entries) {
      const rule = { from: entry.from, to: entry.to, status: entry.status };
      this.#original.set(rule.from, rule);
      this.#index({ ...rule });
    }
  }

  get(from: string): RedirectRule | undefined {
    return this.#entries.get(from);
  }

  #index(rule: RedirectRule): void {
    this.#entries.set(rule.from, rule);
    const key = rule.to === null ? null : chainKey(rule.to);
    if (key !== null) {
      let set = this.#byTarget.get(key);
      if (!set) this.#byTarget.set(key, (set = new Set()));
      set.add(rule.from);
    }
  }

  #unindex(from: string): void {
    const rule = this.#entries.get(from);
    if (!rule) return;
    this.#entries.delete(from);
    const key = rule.to === null ? null : chainKey(rule.to);
    if (key !== null) this.#byTarget.get(key)?.delete(from);
  }

  #put(rule: RedirectRule, meta: M | undefined): void {
    this.#unindex(rule.from);
    this.#index(rule);
    this.#touched.add(rule.from);
    if (meta !== undefined) this.#written.set(rule.from, meta);
  }

  /** Entries that led to `from` now lead where it leads (or are 410 with it). */
  #follow(from: string, rule: RedirectRule): void {
    const pointing = [...(this.#byTarget.get(from) ?? [])];
    for (const source of pointing) {
      if (source === rule.from) continue;
      this.#put({ from: source, to: rule.to, status: rule.status }, undefined);
    }
  }

  /**
   * Writes an entry by hand or from an import. `live` says whether a path is the address of
   * published content. Returns why it is refused, or null.
   */
  set(rule: RedirectRule, meta: M, live: (path: string) => boolean): PlanIssue | null {
    if (live(rule.from)) return 'from_live';
    let to = rule.to;
    if (rule.status === 301) {
      if (to === null) throw new TypeError('a 301 needs a target');
      let key = chainKey(to);
      if (key === rule.from) return 'loop';
      const next = key === null ? undefined : this.#entries.get(key);
      if (next && next.from !== rule.from) {
        if (next.status === 410) return 'target_gone';
        to = next.to!;
        key = chainKey(to);
        if (key === rule.from) return 'loop';
      }
    } else {
      to = null;
    }
    const value: RedirectRule = { from: rule.from, to, status: rule.status };
    this.#put(value, meta);
    this.#follow(rule.from, value);
    return null;
  }

  /** Removes an entry; nothing leads to it (the invariant), so nothing else changes. */
  remove(from: string): boolean {
    if (!this.#entries.has(from)) return false;
    this.#unindex(from);
    this.#written.delete(from);
    this.#touched.add(from);
    return true;
  }

  /**
   * A published address moved from `from` to `to` (a slug or a route template): `to` is live
   * now, so an entry there goes (content first); `from` gets a 301, and the entries that led to
   * it follow. When `from` is live again itself (another item took it in the same change),
   * nothing is written for it. Returns whether an entry at `to` was removed.
   */
  move(from: string, to: string, meta: M, fromLive: boolean): boolean {
    const claimed = this.remove(to);
    if (from === to || fromLive) return claimed;
    const value: RedirectRule = { from, to, status: 301 };
    this.#put(value, meta);
    this.#follow(from, value);
    return claimed;
  }

  /**
   * Content at `path` was deleted: 410 there, and for the entries that led to it. An entry that
   * already starts at the path (written while the content was offline) is kept, and so is a
   * path that is live (another item has it now).
   */
  gone(path: string, meta: M, live: boolean): void {
    if (live || this.#entries.has(path)) return;
    const value: RedirectRule = { from: path, to: null, status: 410 };
    this.#put(value, meta);
    this.#follow(path, value);
  }

  /** What to write: compared with the entries the plan started from. */
  changes(): PlanChanges<M> {
    const removed: string[] = [];
    const written: PlanChanges<M>['written'] = [];
    const followed: RedirectRule[] = [];
    for (const from of [...this.#touched].sort()) {
      const before = this.#original.get(from);
      const after = this.#entries.get(from);
      if (!after) {
        if (before) removed.push(from);
        continue;
      }
      const meta = this.#written.get(from);
      if (meta !== undefined) written.push({ rule: { ...after }, meta });
      else if (!same(before, after)) followed.push({ ...after });
    }
    return { removed, written, followed };
  }
}
