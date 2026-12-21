import { Array as Arr, Effect, Layer, Option, Order, Result, Schema } from "effect"
import type { SqlClient, SqlError } from "effect/sql"
import type { Vector } from "../../contracts/embedder/embedder.entity.js"
import { unitVector } from "../../contracts/embedder/embedder.entity.functions.js"
import { ownerKeyOf } from "../../contracts/erasure/erasure.entity.functions.js"
import { Generation } from "../../contracts/erasure/erasure.entity.js"
import type { ErasureRefused, OwnerId } from "../../contracts/erasure/erasure.entity.js"
import { FoundPassage, PassageSource, PassagesRefused, PassagesUnavailable } from "../../contracts/passages/passages.entity.js"
import type { PassageSearch } from "../../contracts/passages/passages.entity.js"
import { passageOrder, refusedLimit, refusedNearest, refusedPassagePut } from "../../contracts/passages/passages.entity.functions.js"
import { PassageStore } from "../../contracts/passages/passages.port.js"
import { openIndex } from "./postgres-index.adapter.js"
import { DEFAULT_PASSAGES_SCHEMA, DimsRow, POSTGRES_PASSAGES_LAYOUT, POSTGRES_PASSAGES_STORE } from "./postgres-index.entity.js"
import type { IndexOpenFailed, PostgresIndexOptions } from "./postgres-index.entity.js"
import { indexSqlMessageOf, isSqlError, vectorText } from "./postgres-index.entity.functions.js"

const decodeDims = Schema.decodeUnknownResult(DimsRow)
const decodeFound = Schema.decodeUnknownResult(FoundPassage)
const decodeSource = Schema.decodeUnknownResult(Schema.Struct({ source: PassageSource }))
const decodeModel = Schema.decodeUnknownResult(Schema.Struct({ model: Schema.String }))

/** A database's failure as the store's contract says it: the medium failed. */
const unavailableOf = (what: string, error: SqlError.SqlError) => new PassagesUnavailable({ message: `${what}: ${indexSqlMessageOf(error)}`, cause: error })
const unavailable = (what: string) => <A, R>(call: Effect.Effect<A, PassagesRefused | SqlError.SqlError, R>): Effect.Effect<A, PassagesRefused | PassagesUnavailable, R> =>
  Effect.mapError(call, (error) => (isSqlError(error) ? unavailableOf(what, error) : error))
/** The same, for a call the store refuses nothing of. */
const medium = (what: string) => <A, R>(call: Effect.Effect<A, SqlError.SqlError, R>): Effect.Effect<A, PassagesUnavailable, R> =>
  Effect.mapError(call, (error) => unavailableOf(what, error))
/** The same, for an erasure, which may be refused where it is asked (ADR 0048). */
const erasing = (what: string) => <A, R>(call: Effect.Effect<A, ErasureRefused | SqlError.SqlError, R>): Effect.Effect<A, ErasureRefused | PassagesUnavailable, R> =>
  Effect.mapError(call, (error) => (isSqlError(error) ? unavailableOf(what, error) : error))

/** Rows decoded, or the store's defect: a row the store wrote that does not read back is no medium's failure. */
const decoded = <A>(rows: ReadonlyArray<unknown>, decode: (row: unknown) => Result.Result<A, unknown>, what: string) =>
  Effect.orDie(Effect.fromResult(Result.mapError(Result.all(rows.map(decode)), () => new Error(`${what} does not read back as the store wrote it`))))

/**
 * Passages in a schema of a Postgres database (ADR 0047), over the `SqlClient` the host provides and pgvector:
 * `PassageStore`. Node 24 and Bun alike: it imports no driver.
 *
 * - Two tables in the schema (`efferent_passages` unless the host names another): `store`, its one row
 *   (`POSTGRES_PASSAGES_STORE`, `POSTGRES_PASSAGES_LAYOUT`), and `passages`, a row a passage (its owner's hash, source,
 *   place, where it sits in its source's text, ADR 0049, model, text and vector, the vector's length, and the text's
 *   words as a `tsvector` of Postgres's `simple`
 *   configuration, kept beside it). Made as `postgresVectors` makes its own, under the same rules. An owner is keyed
 *   by their hash (`ownerKeyOf`) in every row, lock and generation: no owner's name is stored.
 * - A put is one transaction at READ COMMITTED (a savepoint of the host's, when it is in one) under a lock of its
 *   owner: the owner's generation row (`generations`, as `postgresVectors` counts a space's) locked and checked, as
 *   the database holds it now, against the one the put carries (ADR 0048), the length of the owner's other vectors of
 *   the model checked, the source's rows deleted, its passages inserted at length 1 (`unitVector`); whole or nothing.
 *   An erasure counts one more generation, locking its row, and deletes the rows, in one transaction under the same
 *   lock; inside a host's transaction above READ COMMITTED it is refused, with nothing changed (`ErasureRefused`, ADR
 *   0048), since its delete could not see a row put since the snapshot. A model none of whose rows the owner holds
 *   after an erasure, or after a put replaced a source's, takes any length again (a put inside a host's transaction
 *   above READ COMMITTED keeps the lengths it replaced: its snapshot may not see another connection's rows).
 * - A search by meaning is exact, as `postgresVectors`' is, among the owner's rows of the model, its length checked
 *   and its rows scored in one transaction under a shared lock of the owner; a search by words is
 *   one `OR` of the words (`plainto_tsquery` of `simple`, its `&`s made `|`), the rows it matches ranked by
 *   `ts_rank`. Both read the rows at or above the `limit`-th score and order them in code, ties by source in
 *   code-unit order, then place.
 *
 * A database that fails is `PassagesUnavailable`, with its words.
 *
 * @public
 */
const BIND_CHUNK = 10_000

export const postgresPassages = (options: PostgresIndexOptions = {}): Layer.Layer<PassageStore, IndexOpenFailed, SqlClient.SqlClient> =>
  Layer.effect(PassageStore, Effect.gen(function* () {
    const index = yield* openIndex(options.schema ?? DEFAULT_PASSAGES_SCHEMA, POSTGRES_PASSAGES_STORE, POSTGRES_PASSAGES_LAYOUT, (index) =>
      Effect.asVoid(index.sql`CREATE TABLE ${index.table("passages")} (
        owner text NOT NULL,
        source text NOT NULL,
        place integer NOT NULL,
        text_offset integer NOT NULL,
        text_length integer NOT NULL,
        model text NOT NULL,
        text text NOT NULL,
        dims integer NOT NULL,
        vector ${index.vector} NOT NULL,
        words tsvector GENERATED ALWAYS AS (to_tsvector('simple', text)) STORED,
        CONSTRAINT index_passage PRIMARY KEY (owner, source, place)
      )`))
    const { sql, table, vector, distance, norm, own } = index
    const passages = table("passages")
    /** The length of an owner's vectors of a model, when the owner holds any. */
    const dimensionOf = (owner: string, model: string) => Effect.flatMap(
      sql`SELECT dims FROM ${passages} WHERE owner = ${owner} AND model = ${model} LIMIT 1`,
      (rows) => Effect.map(decoded(rows, decodeDims, "a vector's length"), (read) => Option.map(Arr.head(read), (row) => row.dims)),
    )
    /** The lengths of the models the owner still holds vectors of kept; a model none is left of takes any again. */
    const releaseLengths = (owner: string) => sql`UPDATE ${index.table("generations")} SET dims = coalesce(
      (SELECT jsonb_object_agg(model, dims) FROM (SELECT DISTINCT ON (model) model, dims FROM ${passages} WHERE owner = ${owner}) AS held),
      '{}'::jsonb) WHERE name = ${owner}`
    /** The rows at or above the `limit`-th score of `scored`, ordered here, the first `limit`. */
    const best = (rows: ReadonlyArray<unknown>, search: PassageSearch) =>
      Effect.map(decoded(rows, decodeFound, "a found passage"), (found) => Arr.sort(found, passageOrder).slice(0, search.limit))
    const overSources = (
      search: PassageSearch,
      queryChunk: (clause: ReturnType<typeof sql.literal> | ReturnType<typeof sql.in>) => Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
    ) => Effect.gen(function* () {
      if (search.sources === undefined) return yield* best(yield* queryChunk(sql.literal("TRUE")), search)
      const unique = Arr.dedupe(search.sources)
      if (unique.length === 0) return []
      const chunks = yield* Effect.forEach(Arr.chunksOf(unique, BIND_CHUNK), (chunk) => queryChunk(sql.in("source", chunk)), { concurrency: 1 })
      return yield* best(chunks.flat(), search)
    })
    // The shared owner lock in nearest lasts to the end of the enclosing transaction. For a hybrid
    // search this covers the dimension check and both rankings, even under READ COMMITTED.
    const nearest = Effect.fnUntraced(function* (named: OwnerId, model: string, searched: Vector, search: PassageSearch) {
      const owner = ownerKeyOf(named)
      yield* index.lock(owner, false)
      yield* Option.match(refusedNearest(yield* dimensionOf(owner, model), searched, search), { onNone: () => Effect.void, onSome: Effect.fail })
      const asked = vectorText(unitVector(searched))
      return yield* overSources(search, (sourceClause) => sql`
        WITH scored AS (
          SELECT source, place, text_offset AS "offset", text_length AS length, text, CASE WHEN ${norm}(vector) = 0 OR ${norm}(${asked}::${vector}) = 0 THEN 0::float8
            ELSE 1 - (vector ${distance} ${asked}::${vector}) END AS score
          FROM ${passages} WHERE owner = ${owner} AND model = ${model} AND ${sourceClause}
        )
        SELECT source, place, "offset", length, text, score FROM scored
        WHERE score >= coalesce((SELECT score FROM scored ORDER BY score DESC LIMIT 1 OFFSET ${search.limit - 1}), '-Infinity'::float8)`)
    })
    const matching = Effect.fnUntraced(function* (named: OwnerId, words: string, search: PassageSearch) {
      const owner = ownerKeyOf(named)
      yield* Option.match(refusedLimit(search), { onNone: () => Effect.void, onSome: Effect.fail })
      return yield* overSources(search, (sourceClause) => sql`
        WITH asked AS (
          SELECT coalesce(string_agg(quote_literal(lexeme), ' | '), '')::tsquery AS query
          FROM unnest(tsvector_to_array(to_tsvector('simple', ${words}))) AS lexeme
        ),
        scored AS (
          SELECT source, place, text_offset AS "offset", text_length AS length, text, ts_rank(words, asked.query)::float8 AS score
          FROM ${passages}, asked WHERE owner = ${owner} AND ${sourceClause} AND words @@ asked.query
        )
        SELECT source, place, "offset", length, text, score FROM scored
        WHERE score >= coalesce((SELECT score FROM scored ORDER BY score DESC LIMIT 1 OFFSET ${search.limit - 1}), '-Infinity'::float8)`)
    })
    const searching = unavailable("the owner's passages could not be searched")
    // Every row, lock and generation of an owner is keyed by the owner's hash (`ownerKeyOf`): no owner's name is stored.
    const store = PassageStore.of({
      generation: (owner) => medium("the generation of the owner's passages could not be read")(Effect.map(index.generationOf(ownerKeyOf(owner)), Generation.make)),
      put: (named, source, model, entries, at) => unavailable(`the passages of ${source} could not be put`)(own(Effect.gen(function* () {
        const owner = ownerKeyOf(named)
        yield* index.lock(owner, true)
        // The owner's generation row is locked until the put commits, and read as the database holds it now (ADR
        // 0048): an erasure waits for the put, and one committed since a host's transaction began is seen.
        const held = yield* index.holdGeneration(owner)
        if (Option.isNone(held) || held.value.generation !== at) {
          return yield* Effect.fail(new PassagesRefused({ reason: "erased", message: `The owner's passages were erased since generation ${at} was read: nothing of this put was kept.` }))
        }
        // The row holds the length of the owner's vectors of each model too, so two puts can never keep two lengths.
        const length = Object.hasOwn(held.value.dims, model) ? Option.fromNullishOr(held.value.dims[model]) : Option.none<number>()
        yield* Option.match(refusedPassagePut(model, length, entries), { onNone: () => Effect.void, onSome: Effect.fail })
        const first = entries[0]
        if (Option.isNone(length) && first !== undefined) yield* index.claimLength(owner, model, first.vector.length)
        const replaced = yield* sql`DELETE FROM ${passages} WHERE owner = ${owner} AND source = ${source} RETURNING model`
        // Each vector is kept at length 1 (or as the zeros it is), so pgvector's cosine never meets a square past a float.
        for (const [place, entry] of entries.entries()) {
          yield* sql`INSERT INTO ${passages} (owner, source, place, text_offset, text_length, model, text, dims, vector)
            VALUES (${owner}, ${source}, ${place}, ${entry.offset}, ${entry.length}, ${model}, ${entry.text}, ${entry.vector.length}, ${vectorText(unitVector(entry.vector))}::${vector})`
        }
        // A model none of whose vectors the owner holds once these are replaced takes any length again, as the store in
        // memory measures it (ADR 0048); the put's own model is held by the rows just inserted. Read at READ COMMITTED
        // alone: a host's snapshot may not see another connection's rows of that model, so there the length is kept,
        // which refuses more and never keeps two.
        const gone = Arr.dedupe((yield* decoded(replaced, decodeModel, "a replaced passage's model")).map((row) => row.model)).filter((one) => entries.length === 0 || one !== model)
        if (gone.length > 0 && (yield* index.readCommitted)) yield* releaseLengths(owner)
      }))),
      nearest: (...args) => searching(own(nearest(...args))),
      matching: (...args) => searching(matching(...args)),
      hybrid: (named, model, vector, words, search) => searching(own(Effect.gen(function* () {
        const meaning = yield* nearest(named, model, vector, search)
        return { meaning, words: yield* matching(named, words, search) }
      }))),
      sources: (named) => medium("the owner's sources could not be listed")(Effect.flatMap(
        sql`SELECT DISTINCT source FROM ${passages} WHERE owner = ${ownerKeyOf(named)}`,
        (rows) => Effect.map(decoded(rows, decodeSource, "a source"), (read) => Arr.sort(read.map((row) => row.source), Order.String)),
      )),
      // Under the locks every put of the owner takes, the generation row first: a put not yet committed is erased with
      // the rest, or waits for the erasure and then finds the generation moved.
      erase: (named, source) => erasing("the owner's passages could not be erased")(own(Effect.gen(function* () {
        const owner = ownerKeyOf(named)
        // In a host's transaction that reads from a snapshot, the delete could not see a passage another connection
        // put since it began: refused, before anything is changed (ADR 0048).
        yield* index.refuseSnapshot("The erasure of the owner's passages")
        yield* index.lock(owner, true)
        yield* index.countErased(owner)
        if (source === undefined) {
          yield* sql`DELETE FROM ${passages} WHERE owner = ${owner}`
          return
        }
        yield* sql`DELETE FROM ${passages} WHERE owner = ${owner} AND source = ${source}`
        yield* releaseLengths(owner)
      }))),
    })
    // Each call is one span, `postgres_passages.<call>`.
    return PassageStore.of({
      generation: (owner) => store.generation(owner).pipe(Effect.withSpan("postgres_passages.generation")),
      put: (owner, source, model, entries, at) => store.put(owner, source, model, entries, at).pipe(Effect.withSpan("postgres_passages.put")),
      nearest: (owner, model, vector, search) => store.nearest(owner, model, vector, search).pipe(Effect.withSpan("postgres_passages.nearest")),
      matching: (owner, words, search) => store.matching(owner, words, search).pipe(Effect.withSpan("postgres_passages.matching")),
      hybrid: (...args) => store.hybrid(...args).pipe(Effect.withSpan("postgres_passages.hybrid")),
      sources: (owner) => store.sources(owner).pipe(Effect.withSpan("postgres_passages.sources")),
      erase: (owner, source) => store.erase(owner, source).pipe(Effect.withSpan("postgres_passages.erase")),
    })
  }))
