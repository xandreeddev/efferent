/**
 * Average precision over the observed relevant passages, preserving retrieval order.
 *
 * @public
 */
export const contextualPrecision = (relevant: ReadonlyArray<boolean>): number => {
  let hits = 0
  let sum = 0
  for (let index = 0; index < relevant.length; index += 1) {
    if (relevant[index] === true) {
      hits += 1
      sum += hits / (index + 1)
    }
  }
  return hits > 0 ? sum / hits : 0
}
