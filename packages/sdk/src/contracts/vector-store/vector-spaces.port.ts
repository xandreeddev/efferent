import { Context } from "effect"
import type { Effect } from "effect"
import type { ErasureRefused, Generation } from "../erasure/erasure.entity.js"
import type { KeyPage, KeysRequest, SpaceName, VectorsRefused, VectorsUnavailable } from "./vector-store.entity.js"
import type { VectorStore } from "./vector-store.port.js"

/**
 * Stores of vectors kept apart by name (ADR 0047): what a host that serves many owners keeps their vectors in, so
 * that each owner's can be dropped and none is found as another's.
 *
 * - `generation(name)`: how many times the space was dropped (`Generation`, 0 for one never dropped).
 * - `space(name, at)`: a `VectorStore` that holds only the vectors put through the space, by the store's contract,
 *   its length its own first vector's. Two spaces never find, have or measure each other's vectors, whatever their
 *   keys. Its put is refused (`VectorsRefused`, `erased`), and keeps nothing, when the space's generation is no
 *   longer `at`: a writer reads the generation before it reads what it embeds from, so nothing a drop erased while it
 *   worked is put back.
 * - `drop(name)`: every vector of the space is removed and its generation is one more, in one step that no put of the
 *   space is decided across; so it finds and has nothing and takes a vector of any length again; every other space is
 *   as it was. A space that holds nothing is dropped as well.
 * - `keys(name, { after?, limit })` (ADR 0049): a page of the keys the space holds, in the order of their code points
 *   (their UTF-8 bytes, which a database compares whatever its collation), those after `after`, at most `limit` (a
 *   whole number of 1 to `KEYS_PAGE_LIMIT`, 1,000, any other refused, `VectorsRefused` `limit`), and the key the next
 *   page starts after, none when no key follows. Only the space's own keys, never another's.
 *
 * A medium that fails is `VectorsUnavailable`, a defect of the caller's call, as `VectorStore` says. A store that
 * cannot drop where it is asked refuses with nothing changed (`ErasureRefused`, ADR 0048: Postgres inside a host's
 * transaction above READ COMMITTED).
 * `vectorSpacesConformance` is the contract as runnable checks.
 *
 * @public
 */
export class VectorSpaces extends Context.Service<VectorSpaces, {
  readonly generation: (name: SpaceName) => Effect.Effect<Generation, VectorsUnavailable>
  readonly space: (name: SpaceName, at: Generation) => Context.Service.Shape<typeof VectorStore>
  readonly drop: (name: SpaceName) => Effect.Effect<void, VectorsUnavailable | ErasureRefused>
  readonly keys: (name: SpaceName, request: KeysRequest) => Effect.Effect<KeyPage, VectorsRefused | VectorsUnavailable>
}>()("@xandreed/sdk/VectorSpaces") {}
