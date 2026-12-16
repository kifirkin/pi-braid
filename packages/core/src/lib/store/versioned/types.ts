/**
 * The public vocabulary of the versioned-store readers: the refusal kind and
 * error, migration table, legacy tolerance declaration, read options, and the
 * read summaries both readers return.
 */

/**
 * Why a read was refused. `version` is a disagreement about versions (an
 * unsupported one, a versionless file nobody tolerates, a migration step this
 * reader claims but does not carry); `content` is a file that is not the shape
 * its reader expects. The distinction exists so a caller can report the two
 * without parsing the message.
 */
export type StoreRefusalKind = "version" | "content";

/** A refused read: the file it names, the version found (null when none) and the versions read. */
export class StoreRefusal extends Error {
  readonly path: string;
  readonly found: number | null;
  readonly supported: readonly number[];
  readonly kind: StoreRefusalKind;

  constructor(
    message: string,
    path: string,
    found: number | null,
    supported: readonly number[],
    kind: StoreRefusalKind,
  ) {
    super(message);
    this.name = "StoreRefusal";
    this.path = path;
    this.found = found;
    this.supported = supported;
    this.kind = kind;
  }
}

/** One migration step: the document or row as the previous version held it. */
export type StoreMigration = Readonly<Record<number, (data: unknown) => unknown>>;

/**
 * The declaration that lets a versionless file through. `accept` is the literal
 * `true` so that a tolerance that does not accept cannot be written; a file
 * nobody tolerates simply has no declaration.
 */
export interface LegacyDeclaration {
  readonly accept: true;
  readonly reason: string;
  /** The version a versionless file is read as. Defaults to 0. */
  readonly version?: number;
}

export interface JsonReadOptions {
  readonly supported: readonly number[];
  readonly migrate?: StoreMigration;
  readonly legacy?: LegacyDeclaration;
}

export interface JsonlReadOptions {
  readonly supported: readonly number[];
  /** The version rows are read as when a row does not declare one. */
  readonly rowVersion: number;
  /** Fields every row must carry; a row missing one is counted `incomplete`. */
  readonly required?: readonly string[];
  /** Fields a row may omit; a row missing one is counted `partial`. */
  readonly optional?: readonly string[];
  readonly migrate?: StoreMigration;
}

/** What a JSON read found, including the tolerance it used and the steps it ran. */
export interface JsonSummary {
  readonly path: string;
  readonly present: boolean;
  /** The version the data reads at after migration; null when the file is absent. */
  readonly version: number | null;
  /** The version the file declared; null when it declared none, or is absent. */
  readonly found: number | null;
  /** The declared tolerance that let a versionless file through, reason included. */
  readonly legacy: { readonly version: number; readonly reason: string } | null;
  /** Steps applied, as `from->to`, in the order they ran. */
  readonly migrated: readonly string[];
}

/** Why one line could not be used, with the line that carried it. */
export interface JsonlProblem {
  readonly line: number;
  readonly kind: "unparseable" | "incomplete" | "unknown-version";
  readonly detail: string;
}

/** What a JSONL read counted. `rows` plus the four classes equals `lines`. */
export interface JsonlSummary {
  readonly path: string;
  readonly present: boolean;
  /** The version rows read at after migration. */
  readonly rowVersion: number;
  /** Non-blank lines in the file. */
  readonly lines: number;
  readonly rows: number;
  readonly partial: number;
  readonly unparseable: number;
  readonly incomplete: number;
  readonly unknownVersion: number;
  readonly migratedRows: number;
  /** The first `PROBLEM_LIMIT` unusable lines; the counts above stay complete. */
  readonly problems: readonly JsonlProblem[];
  /** Unusable lines whose detail was not kept because the list was full. */
  readonly problemsOmitted: number;
}

export interface JsonRead<T> {
  readonly data: T | null;
  readonly summary: JsonSummary;
}

export interface JsonlRead {
  readonly rows: ReadonlyArray<Record<string, unknown>>;
  readonly summary: JsonlSummary;
}
