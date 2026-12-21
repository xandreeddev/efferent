import { Option } from "effect"

const validGrade = (grade: number) => Number.isFinite(grade) && grade >= 0

/**
 * Unknown relevance remains unavailable. Duplicate hits retain rank but gain no credit.
 * Observations may lower the relevance of a hit, e.g. to suppress aliases. They must line up with the
 * full ranking and cannot grant more credit than the labels. Invalid inputs leave all scores unavailable.
 *
 * @public
 */
export const rankingMetrics = (retrieved: ReadonlyArray<string>, labels: Readonly<Record<string, number>>, k: number, observedGrades?: ReadonlyArray<number>) => {
  const label = (id: string) => Object.hasOwn(labels, id) ? labels[id]! : 0
  const relevance = Object.values(labels)
  const validLimit = Number.isSafeInteger(k) && k > 0
  const valid = validLimit && relevance.every(validGrade) && (observedGrades === undefined ||
    (observedGrades.length === retrieved.length && retrieved.every((id, i) =>
      validGrade(observedGrades[i]!) && observedGrades[i]! <= label(id))))
  const hits = validLimit ? retrieved.slice(0, k) : []
  const seen = new Set<string>()
  const grades = hits.map((id, index) => {
    if (seen.has(id)) return 0
    seen.add(id)
    return observedGrades?.[index] ?? label(id)
  })
  const positives = relevance.filter((grade) => grade > 0).sort((a, b) => b - a)
  const matched = grades.filter((grade) => grade > 0).length
  // Scale numerator and denominator by 2^(-max) so even a large, finite relevance label cannot overflow.
  const maximum = positives[0] ?? 0
  const dcg = (values: ReadonlyArray<number>) => values.reduce((sum, grade, index) =>
    sum + 2 ** (grade - maximum) * -Math.expm1(-grade * Math.LN2) / Math.log2(index + 2), 0)
  const ideal = dcg(positives.slice(0, k))
  const normalized = valid && ideal > 0 ? Option.some(Math.min(1, dcg(grades) / ideal)) : Option.none<number>()
  const first = grades.findIndex((grade) => grade > 0)
  const unjudged = hits.filter((id) => !Object.hasOwn(labels, id)).length
  const available = valid && positives.length > 0
  return {
    hit: available ? Option.some(matched > 0 ? 1 : 0) : Option.none<number>(),
    precision: valid && !unjudged && hits.length ? Option.some(matched / hits.length) : Option.none<number>(),
    recall: available ? Option.some(matched / positives.length) : Option.none<number>(),
    mrr: available ? Option.some(first < 0 ? 0 : 1 / (first + 1)) : Option.none<number>(),
    ndcg: unjudged ? Option.none<number>() : normalized,
    anchorNdcg: normalized,
    unjudged,
    duplicates: hits.length - seen.size,
  }
}
