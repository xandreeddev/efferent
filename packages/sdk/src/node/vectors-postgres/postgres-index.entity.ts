import { Schema } from "effect"

/**
 * Why a Postgres index's layer did not open (ADR 0047): a schema that holds something else, another layout, or a client
 * that is no Postgres client (`Format`), left as it was; or a database that failed or refused, the extension's creation
 * included (`Unavailable`), with the server's words. `schema` is the schema it was given.
 *
 * @public
 */
export class IndexOpenFailed extends Schema.TaggedError<IndexOpenFailed>()("IndexOpenFailed", {
  reason: Schema.Literals(["Format", "Unavailable"]),
  schema: Schema.String,
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/**
 * How a Postgres index is set up. The connection is the host's: the layer needs Effect's `SqlClient`, which a Postgres
 * client's layer provides, on a database where pgvector's extension is or may be created.
 *
 * @public
 */
export interface PostgresIndexOptions {
  /**
   * The Postgres schema the index's tables are kept in (`efferent_vectors` for vectors, `efferent_passages` for
   * passages, by default): made when it is not there; one that holds other tables, or an index of another store or
   * layout, is refused. A name of 1 to 63 lower-case letters, digits and underscores, not starting with a digit or
   * `pg_`; any other is a defect where the layer is built.
   */
  readonly schema?: string
}

/**
 * How `postgresVectors` is set up: its schema, and the space its `VectorStore` is (`default` unless named).
 *
 * @public
 */
export interface PostgresVectorsOptions extends PostgresIndexOptions {
  readonly space?: string
}

/** @public */
export const POSTGRES_VECTORS_STORE = "efferent.kernel.vectors-postgres"
/** @public */
export const POSTGRES_PASSAGES_STORE = "efferent.kernel.passages-postgres"

/**
 * The layout of a vectors' schema this release reads and writes: `store`, the marker's one row; `vectors` (a space, a
 * key, the vector's length and the vector, of length 1 or 0); and `generations` (a space's name, how many times it was
 * dropped, and the length of its vectors). An earlier layout (1, with no `generations`; 2, with no lengths there) is
 * refused, never migrated.
 *
 * @public
 */
export const POSTGRES_INDEX_LAYOUT = 3

/**
 * The layout of a passages' schema this release reads and writes (ADR 0049): `store`, the marker's one row; `passages`
 * (an owner's hash, a source, a place, where the passage sits in its source's text, `text_offset` and `text_length`,
 * the model, the text, the vector's length, the vector, of length 1 or 0, and the text's words); and `generations` (an
 * owner's hash, how many times their passages were erased, and the length of their vectors by model). An earlier
 * layout (3, a passage with no place in its text, and before) is refused, never migrated: passages are an index of a
 * host's documents, made again from them.
 *
 * @public
 */
export const POSTGRES_PASSAGES_LAYOUT = 4

/**
 * The first key of every advisory lock an index takes (`pg_advisory_xact_lock(namespace, key)`): its own space of
 * locks, so another application's locks, or a lock of the journal's, never wait on an index's.
 */
export const INDEX_LOCK_NAMESPACE = 0x45666649

export const DEFAULT_VECTORS_SCHEMA = "efferent_vectors"
export const DEFAULT_PASSAGES_SCHEMA = "efferent_passages"
export const DEFAULT_SPACE = "default"

/** What an index schema says it is, in the one row of its `store` table. */
export const IndexMarker = Schema.Struct({ store: Schema.String, layout: Schema.Int })
/** What the layer finds of its schema as it opens. */
export const FoundSchema = Schema.Struct({ there: Schema.Boolean, tables: Schema.Int, marked: Schema.Boolean })
/** The columns of a schema's `store` table: how many, and how many of them are the marker's. */
export const StoreColumns = Schema.Struct({ columns: Schema.Int, ours: Schema.Int })
/** The schema pgvector's extension lives in. */
export const ExtensionRow = Schema.Struct({ schema: Schema.String })
/** The length of the vectors a space or an owner's model holds, when it holds one. */
export const DimsRow = Schema.Struct({ dims: Schema.Int })
/**
 * How many times a space, or an owner's passages, were erased, and the length of their vectors, by model (a space's
 * under the empty name), each set by the first put after an erasure (ADR 0048).
 */
export const GenerationRow = Schema.Struct({ generation: Schema.Int, dims: Schema.Record(Schema.String, Schema.Int) })
export type GenerationRow = typeof GenerationRow.Type
