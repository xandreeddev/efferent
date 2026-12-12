import { Schema } from "effect"
import type { Duration } from "effect"

/**
 * What a journal schema of a Postgres database says it is, in the one row of
 * its `store` table: whose store it is (`POSTGRES_STORE`) and the layout of its
 * tables (`POSTGRES_LAYOUT`). A schema whose row says anything else, or that
 * holds tables and no such row, is refused (`Format`), never read or written:
 * there is no migration.
 *
 * @public
 */
export const PostgresMarker = Schema.Struct({ store: Schema.String, layout: Schema.Int })
export type PostgresMarker = typeof PostgresMarker.Type

/** @public */
export const POSTGRES_STORE = "efferent.kernel.journal-postgres"

/**
 * The layout of a journal schema this release reads and writes: `store`, the
 * marker's one row; `sessions` (each session's id and its header as JSON text,
 * the key `journal_session`); and `events` (each event as JSON text, by its
 * session and place, the key `journal_place`).
 *
 * @public
 */
export const POSTGRES_LAYOUT = 1

/** The schema a journal is kept in when the host names none. */
export const DEFAULT_POSTGRES_SCHEMA = "efferent"

/**
 * How the Postgres journal is set up. The connection is the host's: the layer
 * needs Effect's `SqlClient`, which a Postgres client's layer provides.
 *
 * @public
 */
export interface PostgresJournalOptions {
  /**
   * The Postgres schema the journal's tables are kept in (`efferent` by default): made when it is not there; one
   * that holds other tables, or a journal of another layout, is refused. A name of 1 to 63 lower-case letters,
   * digits and underscores, not starting with a digit or `pg_`; any other is a defect where the layer is built.
   */
  readonly schema?: string
  /**
   * How long each of the journal's own transactions may take, bounded by the database itself (`SET LOCAL
   * statement_timeout` and `lock_timeout` as each begins): `statement`, any one statement, a wait for a lock included
   * (30 seconds by default); `lock`, a wait for a lock another connection holds (10 seconds). A call past either fails as
   * `Unavailable` and committed nothing, so a stuck connection holds no turn's write lock, and no close of the session
   * plugin, past them: a store bounds its own calls. Inside a transaction the host opened on the same client, the host's
   * own bounds hold, and these are not set. Finite durations above zero; any other is a defect where the layer is built.
   */
  readonly timeouts?: PostgresTimeouts
  /**
   * The clock the journal stamps `at` with, tells as `now` and compares an append's `before` with (ADR 0043, ADR 0044):
   * `database`, its `clock_timestamp()`, the one clock every writer of the schema shares (the default); or `effect`,
   * Effect's `Clock`, for a host with a reference clock of its own (a scripted evaluation under a fixed time), every
   * writer of the schema then the host's to keep on one clock. All three read the same one.
   */
  readonly clock?: "database" | "effect"
}

/**
 * The bounds the database puts on each of the Postgres journal's own transactions.
 *
 * @public
 */
export interface PostgresTimeouts {
  readonly statement?: Duration.Input
  readonly lock?: Duration.Input
}

/** The two keys whose violation a store reads as a refusal of the call, not as a failure of the database. */
export const SESSION_KEY = "journal_session"
export const PLACE_KEY = "journal_place"

/**
 * What the layer finds of its schema as it opens: whether it is there, how many tables (and views) it holds, and
 * whether one is the `store` table.
 */
export const FoundSchema = Schema.Struct({ there: Schema.Boolean, tables: Schema.Int, marked: Schema.Boolean })
export type FoundSchema = typeof FoundSchema.Type

/** The columns of a schema's `store` table: how many, and how many of them are the marker's (`store`, `layout`). */
export const StoreColumns = Schema.Struct({ columns: Schema.Int, ours: Schema.Int })

/** A `sessions` row as it is read. */
export const SessionRow = Schema.Struct({ header: Schema.String })
/** The header row at the start of a journal read, with the last place for a paged read. */
export const ReadHeaderRow = Schema.Struct({ ...SessionRow.fields, last: Schema.NullOr(Schema.Int) })
/** An `events` row as it is read. */
export const EventRow = Schema.Struct({ seq: Schema.Int, event: Schema.String })
/** Where a session's journal is: whether the session is there, and the place of its last event (none for no events). */
export const PlaceRow = Schema.Struct({ there: Schema.Boolean, last: Schema.NullOr(Schema.Int) })
/** The database's clock as it is read: milliseconds since the epoch (ADR 0043). */
export const ClockRow = Schema.Struct({ now: Schema.Finite })
