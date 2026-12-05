/**
 * Word sets a subject-term extractor must never pick from.
 *
 * A recall query is built from the words a turn names, so a word that names the
 * tooling rather than the subject matches every stored episode and decides
 * nothing. Which words those are is a domain fact: the module that owns the
 * vocabulary states it, and this registry is the seam that carries the fact to
 * a reader without the reader importing its owner.
 *
 * The registry holds sets and hands their union. It has no opinion about what
 * belongs in one: a caller registers under its own label when it starts, and a
 * later registration under the same label replaces the earlier one, so a caller
 * that starts twice cannot leave a superseded set behind.
 *
 * The sets live on a process-global slot rather than in module scope, because
 * the writer and the reader are separate extensions and a module-level value is
 * written by one module instance and read empty by another (see slot.ts). A
 * reader asks for the union when it extracts, not when it loads, so the order
 * the two extensions load in does not decide the answer.
 */

import { defineSlot, describeValue, type SlotRefusal } from "../state/slot.js";

/** Every set registered so far, keyed by the label its owner registered under. */
type SubjectWordSets = ReadonlyMap<string, ReadonlySet<string>>;

function parseSubjectWordSets(value: unknown): SubjectWordSets | SlotRefusal {
  if (!(value instanceof Map)) {
    return { refuse: `expected a Map of word sets, found ${describeValue(value)}` };
  }
  const parsed = new Map<string, ReadonlySet<string>>();
  for (const [label, words] of value as Map<unknown, unknown>) {
    if (typeof label !== "string" || label.length === 0) {
      return {
        refuse: `expected a non-empty label for every word set, found ${describeValue(label)}`,
      };
    }
    if (!(words instanceof Set)) {
      return { refuse: `set "${label}": expected a Set of words, found ${describeValue(words)}` };
    }
    for (const word of words as Set<unknown>) {
      if (typeof word !== "string" || word.length === 0) {
        return {
          refuse: `set "${label}": expected every entry to be a non-empty word, found ${describeValue(word)}`,
        };
      }
    }
    parsed.set(label, new Set(words as Set<string>));
  }
  return parsed;
}

const subjectWordSetsSlot = defineSlot<SubjectWordSets>({
  key: "__braid_subject_word_sets",
  version: 1,
  owner: "packages/core/src/lib/memory/subject-word-sets.ts",
  parse: parseSubjectWordSets,
});

function registeredSets(): SubjectWordSets {
  return subjectWordSetsSlot.tryGet() ?? new Map<string, ReadonlySet<string>>();
}

/**
 * Contribute a set under a label. A second call with the same label replaces
 * it; the words another owner registered stay as they were.
 */
export function registerSubjectWordSet(label: string, words: ReadonlySet<string>): void {
  const next = new Map(registeredSets());
  next.set(label, new Set(words));
  subjectWordSetsSlot.set(next);
}

/**
 * The union of every registered set: the words a subject term must not be.
 *
 * Read per call, never cached at module scope, so an extractor that runs before
 * or after a registration sees what was registered at the time it ran.
 */
export function subjectWordExclusions(): ReadonlySet<string> {
  const union = new Set<string>();
  for (const words of registeredSets().values()) {
    for (const word of words) union.add(word);
  }
  return union;
}
