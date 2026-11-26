import { Context } from "effect"
import type { Effect } from "effect"
import type { SpaceName, VectorsUnavailable } from "./vector-store.entity.js"
import type { VectorStore } from "./vector-store.port.js"

/**
 * Stores of vectors kept apart by name (ADR 0047): what a host that serves many owners keeps their vectors in, so
 * that each owner's can be dropped and none is found as another's.
 *
 * - `space(name)`: a `VectorStore` that holds only the vectors put through it, by the store's contract, its length
 *   its own first vector's. Two spaces never find, have or measure each other's vectors, whatever their keys.
 * - `drop(name)`: every vector of the space is removed, so it finds and has nothing and takes a vector of any length
 *   again; every other space is as it was. A space that holds nothing is dropped as well.
 *
 * A medium that fails is `VectorsUnavailable`, a defect of the caller's call, as `VectorStore` says.
 * `vectorSpacesConformance` is the contract as runnable checks.
 *
 * @public
 */
export class VectorSpaces extends Context.Service<VectorSpaces, {
  readonly space: (name: SpaceName) => Context.Service.Shape<typeof VectorStore>
  readonly drop: (name: SpaceName) => Effect.Effect<void, VectorsUnavailable>
}>()("@xandreed/sdk/VectorSpaces") {}
