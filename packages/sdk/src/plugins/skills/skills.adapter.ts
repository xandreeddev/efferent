import { Effect, Layer, Option, Predicate, Result, Schema } from "effect"
import { Tool, Toolkit } from "effect/ai"
import type { StoredEvent } from "@xandreed/core"
import type { AgentFreerSkillSource } from "../../contracts/engine/engine.entity.js"
import {
  bindSingleFreerEntry,
  defineTool,
  materializeFreerToolkit,
} from "../../contracts/engine/freer.entity.functions.js"
import type {
  BoundErasedTool,
  DefinedFreerTool,
  FreerReqCarrier,
  FreerToolsMap,
  FreerToolsReq,
} from "../../contracts/engine/freer.entity.js"
import { Memory } from "../../contracts/memory/memory.port.js"
import { catalogue, defineSkill, instructionsIn, loadedOf, noSkillNamed, offeredBy, rankOf, reloadNote, skillsProblem } from "../../contracts/skill/skill.entity.functions.js"
import { LOAD_SKILL, LoadedSkill } from "../../contracts/skill/skill.entity.js"
import type { Offered, OwnSkills } from "../../contracts/skill/skill.entity.functions.js"
import type { Skill, SkillId } from "../../contracts/skill/skill.entity.js"
import { SentWhole } from "../../contracts/turn/sent-whole.port.js"

const LOAD_SKILL_DESCRIPTION = "Load a skill: returns the skill's instructions, and from your next step its tools are yours to call. Load a skill before you do what it covers. Loading one again returns its instructions again."

const LoadSkillParameters = Schema.Struct({
  skill: Schema.String.annotate({ description: "The skill's name." }),
})

/**
 * The tool that loads a skill (ADR 0013). Its result is the skill's instructions, sent whole (`SentWhole`) in every
 * later prompt: loading is a call and its stored result, and nothing else. `skills(…)` puts it in its toolkit and
 * gives its handler.
 *
 * @public
 */
export const LoadSkill = Tool.make(LOAD_SKILL, {
  description: LOAD_SKILL_DESCRIPTION,
  parameters: LoadSkillParameters,
  success: LoadedSkill,
  failure: Schema.String,
  failureMode: "return",
}).annotate(SentWhole, true)

const loader = Toolkit.make(LoadSkill)

/**
 * The tools of a host with skills: its base toolkit's, `loadSkill`, and every skill's.
 *
 * @public
 */
export type SkillTools<Base extends Toolkit.Any, Skills extends ReadonlyArray<Skill>> =
  Toolkit.MergedTools<readonly [Base, typeof loader, ...ReadonlyArray<Skills[number]["tools"]>]>

/**
 * A host's skills with its tools, as one value (ADR 0013): everything a loop needs of them comes from here, so the
 * skills and the tools cannot disagree.
 *
 * @public
 */
export interface SkillSet<Tools extends Record<string, Tool.Any>> {
  /** Every tool there is: the base's, `loadSkill`, and each skill's. Its handlers are the host's layers and `handlers`. */
  readonly toolkit: Toolkit.Toolkit<Tools>
  /** Identifiers of the skills registered in this set, in registration order. */
  readonly skillIds: ReadonlyArray<SkillId>
  /** What the model reads of the skills before it loads any: for the host's system text, the same in every request. */
  readonly catalogue: string
  /** What `loadSkill` does: the handler of that one tool, to merge with the host's own handlers. */
  readonly handlers: Layer.Layer<Tool.HandlersFor<typeof loader.tools>>
  /**
   * The toolkit to offer and to call for one step, given the journal: the tools no skill owns, then each loaded
   * skill's in the order the skills were loaded. A load adds its skill's tools after those already offered, and
   * none is taken away. A call of a tool whose skill is not loaded fails as a call of an unknown tool does.
   */
  readonly offered: (journal: ReadonlyArray<StoredEvent>) => Offered<Tools>
  /**
   * A wrapper of `Memory` (ADR 0005): when a loaded skill's instructions are no longer in the context the memory
   * below returned (a compaction folded them, a memory of the host's left them out), it adds one note for the request, last,
   * naming those skills and how to read them again. It stores nothing and holds no instructions.
   */
  readonly withReloadNote: <E, R>(memory: Layer.Layer<Memory, E, R>) => Layer.Layer<Memory, E, R>
}

/**
 * A host's base toolkit and its skills, as one value (ADR 0013). The base's tools are always offered, and so is
 * `loadSkill`; a skill's tools are offered once the journal holds the result of the call that loaded it. Refused
 * here, where it is written, as a definition is: no skill at all, a skill that is none, two skills with one name,
 * or a tool that two of the base, the kernel and the skills have. Each argument keeps its own type (`OwnSkills`):
 * one typed as any toolkit has lost its tools, and is a compile error.
 *
 * @public
 */
export const skills = <Base extends Toolkit.Any, const Skills extends ReadonlyArray<Skill>>(base: Base & OwnSkills<Base, Skills>, ...list: Skills): SkillSet<SkillTools<Base, Skills>> => {
  Result.getOrThrowWith(skillsProblem(base, list), (problem) => new Error(problem))
  const kits: ReadonlyArray<Skills[number]["tools"]> = list.map((skill) => skill.tools)
  // The type is written out: left to infer, `merge` takes the skills' toolkits as any toolkit, and their tools are lost.
  const toolkit = Toolkit.merge<readonly [Base, typeof loader, ...ReadonlyArray<Skills[number]["tools"]>]>(base, loader, ...kits)
  const skillIds = list.map((skill) => skill.id)
  const known = (id: SkillId) => skillIds.includes(id)
  return {
    toolkit,
    skillIds,
    catalogue: catalogue(list),
    handlers: loader.toLayer({
      loadSkill: ({ skill }) => Option.match(Option.fromNullishOr(list.find((one) => one.id === skill)), {
        onNone: () => Effect.fail(noSkillNamed(skill, list)),
        onSome: (found) => Effect.succeed({ skill: found.id, instructions: found.instructions }),
      }),
    }),
    offered: (journal) => offeredBy<SkillTools<Base, Skills>>(toolkit, rankOf(list, loadedOf(journal))),
    withReloadNote: (below) => Layer.effect(Memory, Effect.map(Memory, (memory) => Memory.of({
      context: Effect.fnUntraced(function* (session) {
        const context = yield* memory.context(session)
        const held = instructionsIn(context)
        const gone = loadedOf(yield* session.journal).filter((id) => known(id) && !held.includes(id))
        return gone.length === 0 ? context : [...context, { role: "user" as const, content: reloadNote(gone) }]
      }),
    }))).pipe(Layer.provide(below)),
  }
}

/**
 * Options passed to `defineFreerSkill({ id, summary, instructions, tools? })`.
 *
 * @public
 */
export interface FreerSkillOptions<
  List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>> = readonly [],
> {
  readonly id: string
  readonly summary: string
  readonly instructions: string
  readonly tools?: List
}

/**
 * Progressive skill carrying portable `defineTool(...)` Freer tools and their generator implementations directly
 * (`defineFreerSkill`), requiring zero `freerToolkit(...)` or separate handler `Layer`s when used with `freerSkills`.
 *
 * @public
 */
export interface FreerSkill<
  List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>> = ReadonlyArray<
    DefinedFreerTool<string, any, any, any, any>
  >,
> extends FreerReqCarrier<FreerToolsReq<List>> {
  readonly _tag: "FreerSkill"
  readonly id: SkillId
  readonly summary: string
  readonly instructions: string
  readonly freerTools: List
  readonly skill: Skill<Toolkit.Toolkit<FreerToolsMap<List>>>
}

type ErasedFreerTool = DefinedFreerTool<string, any, any, any, never>

/**
 * Define a progressive skill (`ADR 0013` + `ADR 0053`) over portable `defineTool(...)` Freer tools (`tools` optional
 * for instructions-only skills), checked identically to `defineSkill`.
 *
 * @public
 */
export function defineFreerSkill(options: {
  readonly id: string
  readonly summary: string
  readonly instructions: string
  readonly tools?: undefined
}): FreerSkill<readonly []>
export function defineFreerSkill<
  const List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
>(options: {
  readonly id: string
  readonly summary: string
  readonly instructions: string
  readonly tools: List
}): FreerSkill<List>
export function defineFreerSkill(options: {
  readonly id: string
  readonly summary: string
  readonly instructions: string
  readonly tools?: ReadonlyArray<DefinedFreerTool<string, any, any, any, any>> | undefined
}): {
  readonly _tag: "FreerSkill"
  readonly id: SkillId
  readonly summary: string
  readonly instructions: string
  readonly freerTools: ReadonlyArray<ErasedFreerTool>
  readonly skill: Skill<Toolkit.Toolkit<Record<string, BoundErasedTool>>>
} {
  const freerTools = (options.tools ?? []) as ReadonlyArray<ErasedFreerTool>
  if (!Array.isArray(freerTools) || freerTools.some((entry) => !Predicate.isTagged(entry, "DefinedFreerTool"))) {
    return Result.getOrThrowWith(
      Result.fail(`the skill ${String(options.id)} needs tools made with defineTool(…), or omit tools when it has none`),
      (problem) => new Error(problem),
    )
  }
  const erased: ReadonlyArray<BoundErasedTool> = freerTools.map(
    (entry): BoundErasedTool => entry.tool as BoundErasedTool,
  )
  const kit = Toolkit.make(...erased)
  const skill = defineSkill({
    id: options.id,
    summary: options.summary,
    instructions: options.instructions,
    tools: kit,
  })
  return {
    _tag: "FreerSkill",
    id: skill.id,
    summary: skill.summary,
    instructions: skill.instructions,
    freerTools,
    skill,
  }
}

type ToolsOfFreerSkill<S> = S extends FreerSkill<infer L> ? FreerToolsMap<L> : Record<string, never>

type UnionToIntersection<U> =
  (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never

type MergedFreerSkillToolMaps<Skills extends ReadonlyArray<FreerSkill<any>>> =
  [Skills[number]] extends [never]
    ? Record<string, never>
    : UnionToIntersection<ToolsOfFreerSkill<Skills[number]>> extends infer M extends Record<string, Tool.Any>
      ? M
      : Record<string, never>

/**
 * Combined Effect AI `Tools` map of a `freerSkills(baseTools, ...skills)` bundle: every base tool, `loadSkill`, and
 * every skill's tools (for typed `.aroundTool("toolName", ...)` narrowing).
 *
 * @public
 */
export type FreerSkillTools<
  BaseList extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
  Skills extends ReadonlyArray<FreerSkill<any>>,
> = FreerToolsMap<BaseList> & typeof loader.tools & MergedFreerSkillToolMaps<Skills>

/**
 * Union of Effect services `Req` required across all base tools and skills in a `freerSkills(...)` bundle.
 *
 * @public
 */
export type FreerSkillReq<
  BaseList extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
  Skills extends ReadonlyArray<FreerSkill<any>>,
> =
  | FreerToolsReq<BaseList>
  | (Skills[number] extends infer Item
    ? Item extends FreerSkill<infer L>
      ? FreerToolsReq<L>
      : never
    : never)

/**
 * Zero-layer Freer skill bundle returned by `freerSkills(baseTools, ...skills)`: plugs directly into
 * `agent(name).init({ skills })` without separate `freerToolkit(...)` or handler `Layer`s in `main`, while also
 * exposing `toolkit`, `handlers`, `offered`, and `withReloadNote` for raw `modelAnswer` / `callTool` loops.
 *
 * @public
 */
export interface FreerSkillSet<
  Tools extends Record<string, Tool.Any>,
  out Req = never,
> extends AgentFreerSkillSource<Tools, Req> {
  readonly handlers: Layer.Layer<Tool.HandlersFor<Tools>, never, Req>
  readonly offered: (journal: ReadonlyArray<StoredEvent>) => Offered<Tools>
  readonly withReloadNote: <E, R>(memory: Layer.Layer<Memory, E, R>) => Layer.Layer<Memory, E, R>
}

/**
 * Bundle base `defineTool(...)` Freer tools (`[]` when none) with progressive `defineFreerSkill(...)` skills into one
 * zero-layer `FreerSkillSet` (`agent(name).init({ skills: freerSkills(baseTools, ...skills) })`). Checks every ADR 0013
 * skill invariant (`skillsProblem`) at definition time while carrying all tool generators internally.
 *
 * @public
 */
export function freerSkills<
  const BaseList extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
  const Skills extends ReadonlyArray<FreerSkill<any>>,
>(
  baseTools: BaseList,
  ...list: Skills
): FreerSkillSet<FreerSkillTools<BaseList, Skills>, FreerSkillReq<BaseList, Skills>>
export function freerSkills(
  rawBaseTools: ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
  ...rawList: ReadonlyArray<FreerSkill<any>>
): FreerSkillSet<any, never> {
  if (!Array.isArray(rawBaseTools) || rawBaseTools.some((entry) => !Predicate.isTagged(entry, "DefinedFreerTool"))) {
    return Result.getOrThrowWith(
      Result.fail("freerSkills needs an array of defineTool(…) base tools first ([] when it has none)"),
      (problem) => new Error(problem),
    )
  }
  if (rawList.length === 0) {
    return Result.getOrThrowWith(
      Result.fail("freerSkills needs at least one skill: freerSkills(baseTools, defineFreerSkill({ … }))"),
      (problem) => new Error(problem),
    )
  }
  if (rawList.some((item) => !Predicate.isTagged(item, "FreerSkill"))) {
    return Result.getOrThrowWith(
      Result.fail("a Freer skill is made with defineFreerSkill({ id, summary, instructions, tools? })"),
      (problem) => new Error(problem),
    )
  }

  const baseTools = rawBaseTools as ReadonlyArray<ErasedFreerTool>
  const list = rawList as ReadonlyArray<{
    readonly _tag: "FreerSkill"
    readonly id: SkillId
    readonly summary: string
    readonly instructions: string
    readonly freerTools: ReadonlyArray<ErasedFreerTool>
    readonly skill: Skill<Toolkit.Toolkit<Record<string, BoundErasedTool>>>
  }>

  const baseErased: ReadonlyArray<BoundErasedTool> = baseTools.map(
    (entry): BoundErasedTool => entry.tool as BoundErasedTool,
  )
  const baseKit = Toolkit.make(...baseErased)
  const underlyingSkills: ReadonlyArray<Skill<Toolkit.Toolkit<Record<string, BoundErasedTool>>>> = list.map(
    (s) => s.skill,
  )
  const underlying = skills(baseKit, ...underlyingSkills)
  const skillIds = list.map((s) => s.id)
  const baseToolNames: ReadonlyArray<string> = [...baseTools.map((t) => t.name), LOAD_SKILL]

  const loadSkillFreerTool: ErasedFreerTool = defineTool(LOAD_SKILL, {
    description: LOAD_SKILL_DESCRIPTION,
    parameters: LoadSkillParameters,
    success: LoadedSkill,
    failure: Schema.String,
    sentWhole: true,
    execute: function* ({ skill }, ctx) {
      const found = list.find((one) => one.id === skill)
      if (found === undefined) {
        return yield* ctx.fail(noSkillNamed(skill, underlyingSkills))
      }
      return { skill: found.id, instructions: found.instructions }
    },
  })

  const skillById = new Map<SkillId, (typeof list)[number]>(list.map((s) => [s.id, s]))

  const resolveOffered = (journal: ReadonlyArray<StoredEvent>) => {
    const unlocked = loadedOf(journal).flatMap((id) => {
      const found = skillById.get(id)
      return found === undefined ? [] : [found]
    })
    const activeTools: ReadonlyArray<ErasedFreerTool> = [
      ...baseTools,
      loadSkillFreerTool,
      ...unlocked.flatMap((s) => s.freerTools),
    ]
    return materializeFreerToolkit(activeTools)
  }

  const allFreerTools: ReadonlyArray<ErasedFreerTool> = [
    ...baseTools,
    loadSkillFreerTool,
    ...list.flatMap((s) => s.freerTools),
  ]
  const erasedToolkit = Toolkit.make(
    ...allFreerTools.map((entry): BoundErasedTool => entry.tool as BoundErasedTool),
  )
  const handlers = Layer.unwrap(
    Effect.map(Effect.context<never>(), (ambient) => {
      const handlersObj: Record<
        string,
        (params: unknown, context: { readonly toolCallId?: string }) => Effect.Effect<unknown, unknown>
      > = {}
      for (const entry of allFreerTools) {
        handlersObj[entry.name] = bindSingleFreerEntry(entry, ambient)
      }
      return erasedToolkit.toLayer(handlersObj as Toolkit.HandlersFrom<typeof erasedToolkit.tools>)
    }),
  )

  return {
    _tag: "FreerSkillSet",
    catalogue: underlying.catalogue,
    skillIds,
    baseToolNames,
    toolkit: erasedToolkit,
    handlers,
    offered: (journal) => offeredBy<Record<string, BoundErasedTool>>(erasedToolkit, rankOf(underlyingSkills, loadedOf(journal))),
    withReloadNote: underlying.withReloadNote,
    resolveOffered,
  }
}
