// Lesson 8, "Pointers": a tool's long answer stays whole in the journal.
// The base program, over lesson 2's flat memory with one function changed
// (`pointed` in place of `messageOf`): the model is sent the start of a long
// result and a pointer, and reads on with the kernel's `ReadResult`.
import { Effect, Layer, Option, Result, Schema, Stream } from "effect"
import { Toolkit } from "effect/ai"
import { CONVERSATION_VOCABULARY, Core, messageOf, readJournal, turnStartedEvent, vocabularyOf } from "@xandreed/core"
import { agent, defineTool, interpretAgent, Memory, nativeStepBackend, paired, pointed, promptMessage, reactLoop, ReadResult, readResult } from "@xandreed/sdk"
import { programOf, runStatements } from "../../evaluate.ts"
import type { Lesson, LessonControl, PageParts, Sources } from "../../lesson.ts"
import { Chat } from "../../page-chat.ts"
import { CHAT } from "../tools/chat.source.ts"
import { isDefinedToolsList } from "../tools/tools.source.ts"
import { DEFAULT_AGENT, documentOf, HEADER, IMPORTS } from "./agent.source.ts"
import { noPointers, noReadResult, olderTurns, readOver, readPreview, TINY_PREVIEW, writeOver, writePreview } from "./config-edit.ts"
import { DEFAULT_MEMORY, MEMORY_HEADER, MEMORY_IMPORTS, memoryBodyOf, memoryDocumentOf } from "./memory.source.ts"
import { DEFAULT_TOOLS, TOOLS_HEADER, TOOLS_IMPORTS, toolsBodyOf, toolsDocumentOf } from "./tools.source.ts"

const memoryNames = { Effect, Layer, Option, CONVERSATION_VOCABULARY, messageOf, vocabularyOf, readJournal, Memory, paired, pointed, promptMessage }
const toolsNames = { Schema, defineTool }

const agentNames = (parts: PageParts, flatMemory: unknown, tools: unknown) => ({
  Effect, Stream, Toolkit,
  Core, turnStartedEvent,
  agent, interpretAgent, nativeStepBackend, reactLoop, ReadResult, readResult,
  Chat,
  kernel: parts.kernel, inProcessJournal: parts.inProcessJournal, sessions: parts.sessions, chatOn: parts.chatOn,
  flatMemory, tools, pane: parts.pane, model: parts.model,
})

export const BAD_LOOKUP_TOOLS = "tools.ts did not run: tools is not a list of tools. It should be [lookup], made with defineTool."

/** memory.ts, tools.ts, then agent.ts, as the page runs them: main, ready to run. */
export const evaluateLesson = (sources: Sources, parts: PageParts): Result.Result<Effect.Effect<unknown, unknown>, string> =>
  // memory.ts is statements: the rule is made as the file runs, so numbers `pointed` refuses are refused here, as the build.
  Result.flatMap(runStatements("memory.ts did not run: ", memoryBodyOf(sources.memory ?? ""), "flatMemory", memoryNames), (memory) => {
    if (!Layer.isLayer(memory)) return Result.fail("memory.ts did not run: flatMemory is not a layer. It should be Layer.succeed(Memory, …).")
    return Result.flatMap(runStatements("tools.ts did not run: ", toolsBodyOf(sources.tools ?? ""), "tools", toolsNames), (tools) => {
      if (!isDefinedToolsList(tools)) return Result.fail(BAD_LOOKUP_TOOLS)
      return Result.flatMap(runStatements("agent.ts did not run: ", sources.agent ?? "", "main", agentNames(parts, parts.watchMemory(memory), tools)), (main) =>
        // The learner's code is untyped JavaScript: what main needs is checked when it runs, a missing module as a defect the page reports.
        programOf(main))
    })
  })

/** The three lookups "Send three at once" sends. */
const THREE = ["Look up tides.", "Look up volcanoes.", "Look up honeybees."]

const control = (file: string, read: LessonControl["read"], write: LessonControl["write"]): LessonControl => ({ file, read, write })

export const pointers: Lesson = {
  slug: "pointers",
  files: [
    {
      id: "memory", label: "memory.ts", defaultText: DEFAULT_MEMORY, documentOf: memoryDocumentOf, editableFrom: MEMORY_HEADER.length, formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: MEMORY_IMPORTS.length }) }], folded: [], readOnly: false,
    },
    {
      id: "tools", label: "tools.ts", defaultText: DEFAULT_TOOLS, documentOf: toolsDocumentOf, editableFrom: TOOLS_HEADER.length, formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: TOOLS_IMPORTS.length }) }], folded: [], readOnly: false,
    },
    {
      id: "agent", label: "agent.ts", defaultText: DEFAULT_AGENT, documentOf, editableFrom: HEADER.length, formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: IMPORTS.length }) }], folded: ["imports"], readOnly: false,
    },
    { id: "chat", label: "chat.ts", defaultText: "", documentOf: () => CHAT, editableFrom: CHAT.length, formatPrefix: "", sections: [], folded: [], readOnly: true },
  ],
  mainFile: "memory",
  chips: ["Look up tides.", "Read more.", "Tell me about volcanoes.", "Look up honeybees."],
  // Sent at once, one turn takes all three and looks each article up in one step.
  three: THREE,
  // No button of the page sends a fill: the type asks for one, and it is the same three.
  fill: THREE,
  controls: {
    over: control("memory", readOver, (source, value) => writeOver(source, Number(value))),
    preview: control("memory", readPreview, (source, value) => writePreview(source, Number(value))),
  },
  experiments: {
    "no-pointers": { file: "memory", apply: noPointers },
    "older-turns": { file: "memory", apply: olderTurns },
    "tiny-preview": { file: "memory", apply: (source) => writePreview(source, TINY_PREVIEW) },
    "no-read-result": { file: "agent", apply: noReadResult },
  },
  evaluate: evaluateLesson,
}
