import { Effect, Option, Schema } from "effect"
import { EvaluationError } from "./domain/identity.entity.js"

const normalizeArgv = (argv: ReadonlyArray<string>): ReadonlyArray<string> =>
  argv.flatMap((token) => {
    if (!token.startsWith("--")) return [token]
    const eq = token.indexOf("=")
    return eq < 0 ? [token] : [token.slice(0, eq), token.slice(eq + 1)]
  })

/**
 * Flag parsing shared by eval command lines; `argv` defaults to the process arguments.
 *
 * @public
 */
export const argValue = (name: string, argv: ReadonlyArray<string> = process.argv): Option.Option<string> => {
  const tokens = normalizeArgv(argv)
  const at = tokens.indexOf(name)
  return Option.fromNullishOr(at < 0 ? undefined : tokens[at + 1]).pipe(
    Option.filter((value) => !value.startsWith("--")),
  )
}

/** @public */
export const hasFlag = (name: string, argv: ReadonlyArray<string> = process.argv): boolean =>
  normalizeArgv(argv).includes(name)

/** @public */
export const csv = (name: string, fallback: ReadonlyArray<string>, argv: ReadonlyArray<string> = process.argv): ReadonlyArray<string> =>
  Option.match(argValue(name, argv), {
    onNone: () => fallback,
    onSome: (value) => value.split(",").map((entry) => entry.trim()).filter(Boolean),
  })

const PositiveInt = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0))

/**
 * A positive whole-number flag: `fallback` when the flag is absent, and a
 * usage error (`invalid`) when it is given without a positive integer, never
 * a silent fallback.
 */
export const positiveInt = (name: string, fallback: number, argv: ReadonlyArray<string> = process.argv): Effect.Effect<number, EvaluationError> =>
  Option.match(argValue(name, argv), {
    onNone: () => hasFlag(name, argv)
      ? Effect.fail(new EvaluationError({ code: "invalid", message: `${name} needs a positive integer` }))
      : Effect.succeed(fallback),
    onSome: (value) => Schema.decodeUnknownEffect(PositiveInt)(value).pipe(
      Effect.mapError(() => new EvaluationError({ code: "invalid", message: `${name} needs a positive integer, not ${JSON.stringify(value)}` })),
    ),
  })

const PositiveAmount = Schema.NumberFromString.check(Schema.isFinite(), Schema.isGreaterThan(0))

/**
 * A positive amount flag (a budget): none when the flag is absent, and a
 * usage error (`invalid`) when it is given without a positive finite
 * number, never a silent default.
 */
export const positiveAmount = (name: string, argv: ReadonlyArray<string> = process.argv): Effect.Effect<Option.Option<number>, EvaluationError> =>
  Option.match(argValue(name, argv), {
    onNone: () => hasFlag(name, argv)
      ? Effect.fail(new EvaluationError({ code: "invalid", message: `${name} needs a positive number` }))
      : Effect.succeed(Option.none()),
    onSome: (value) => Schema.decodeUnknownEffect(PositiveAmount)(value).pipe(
      Effect.map(Option.some),
      Effect.mapError(() => new EvaluationError({ code: "invalid", message: `${name} needs a positive number, not ${JSON.stringify(value)}` })),
    ),
  })
