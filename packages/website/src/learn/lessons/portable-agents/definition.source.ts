// Lesson 21's definition.ts: Tier 1 Free-Algebra agent specification (`agent`,
// `.system`, `.promptParts`, `.skills`, `.aroundTool`, `.use`) with progressive
// `skills`, progressive `promptParts` (auto-matched on "table" and pulled on
// demand via `loadPromptPart`), and zero-IO static inspection (`inspectAgent`, ADR 0053).

/** Read-only: what the definition imports. */
export const DEFINITION_IMPORTS = `import { agent, definePromptPart, inspectAgent, promptParts, reactLoop } from "@xandreed/sdk"
import { Chat } from "./chat.ts"
import { skillSet } from "./skills.ts"`

/** Everything before the editable part. */
export const DEFINITION_HEADER = `${DEFINITION_IMPORTS}\n\n`

/** What the learner edits: the pure Tier 1 agent specification. */
export const DEFAULT_DEFINITION = `// Progressive prompt sections: matching parts auto-load at the tail from (history, request),
// while unloaded parts show a 1-line index and can be pulled mid-turn via loadPromptPart.
const styleParts = promptParts(
  definePromptPart({
    id: "table-layout",
    summary: "Column guidelines when displaying tables with show.",
    instructions: "Use clear, short headers when presenting a table.",
    match: ({ request }) => /\\btable\\b/i.test(request),
  }),
  definePromptPart({
    id: "concise-bullets",
    summary: "Bullet-point rules for multi-part summaries.",
    instructions: "Group multi-part summaries into short bullet points.",
  }),
)

export const system =
  "You are a helpful assistant. Use a tool when it helps, then answer in one short sentence."

export const MAX_STEPS = 5

// Tier 1: pure Free-Algebra agent specification — zero coupling to storage, LLM client or backend.
export const assistant = agent("assistant")
  .system(system)
  .promptParts(styleParts)
  .skills(skillSet)
  .aroundTool(
    function* (call, next, ctx) {
      yield* ctx.port(Chat, (chat) => chat.status(\`tool: \${call.name}\`))
      return yield* next()
    },
    { label: "status-banner" },
  )
  .use(
    reactLoop({
      maxSteps: MAX_STEPS,
      stepCapNote: "Summarize what ran so far in one short sentence.",
    }),
  )

// Zero-IO static inspection: topology, step bounds, tools, skills, prompt parts and interceptors.
export const profile = inspectAgent(assistant)`

/** The whole file as the learner reads it. */
export const definitionDocumentOf = (definition: string): string => `${DEFINITION_HEADER}${definition}\n`

/** The same file as a module a test can compile: nothing in it needs a type. */
export const definitionModuleOf = (definition: string): string => `${DEFINITION_HEADER}${definition}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const definitionBodyOf = (definition: string): string => definition.replace(/^export /gm, "")
