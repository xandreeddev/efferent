// Lesson 6, "Render": an agent shows things, not only text. The base
// program, whose step backend runs each call in its open turn (`CurrentTurn`),
// and a `show` tool that emits a view (a record tagged ui) the chat draws and
// the model never sees.
import { Effect, Layer, Option, Result, Schema, Stream } from "effect"
import { CONVERSATION_VOCABULARY, Core, messageOf, readJournal, turnStartedEvent, vocabularyOf } from "@xandreed/core"
import { agent, defineTool, interpretAgent, Memory, nativeStepBackend, paired, promptMessage, reactLoop, ViewId } from "@xandreed/sdk"
import { programOf, run, runStatements } from "../../evaluate.ts"
import type { Lesson, LessonControl, PageParts, Sources } from "../../lesson.ts"
import { Chat } from "../../page-chat.ts"
import { readSystem, writeSystem } from "../your-first-agent/config-edit.ts"
import { CHAT } from "../tools/chat.source.ts"
import { DEFAULT_MEMORY, MEMORY_INTRO, memoryDocumentOf } from "../tools/memory.source.ts"
import { DEFAULT_AGENT, documentOf, HEADER, IMPORTS } from "./agent.source.ts"
import { slowShow, tableAsResult } from "./config-edit.ts"
import { DEFAULT_TOOLS, isDefinedToolsList, TOOLS_HEADER, TOOLS_IMPORTS, toolsBodyOf, toolsDocumentOf } from "./tools.source.ts"

const memoryNames = { Effect, Layer, Option, CONVERSATION_VOCABULARY, messageOf, vocabularyOf, readJournal, Memory, paired, promptMessage }
const toolsNames = { Effect, Schema, defineTool, ViewId }

const agentNames = (parts: PageParts, flatMemory: unknown, tools: unknown) => ({
  Effect, Stream,
  Core, turnStartedEvent,
  agent, interpretAgent, nativeStepBackend, reactLoop,
  Chat,
  kernel: parts.kernel, inProcessJournal: parts.inProcessJournal, sessions: parts.sessions, chatOn: parts.chatOn,
  flatMemory, tools, pane: parts.pane, model: parts.model,
})

export const BAD_RENDER_TOOLS_LIST = "tools.ts did not run: tools is not a list of tools. It should be [calculator, remember, recall, show], each made with defineTool."

/** memory.ts, tools.ts, then agent.ts, as the page runs them: main, ready to run. */
export const evaluateLesson = (sources: Sources, parts: PageParts): Result.Result<Effect.Effect<unknown, unknown>, string> =>
  Result.flatMap(run("memory.ts did not run: ", sources.memory ?? "", memoryNames), (memory) => {
    if (!Layer.isLayer(memory)) return Result.fail("memory.ts did not run: flatMemory is not a layer. It should be Layer.succeed(Memory, …).")
    return Result.flatMap(runStatements("tools.ts did not run: ", toolsBodyOf(sources.tools ?? ""), "tools", toolsNames), (tools) => {
      if (!isDefinedToolsList(tools)) return Result.fail(BAD_RENDER_TOOLS_LIST)
      return Result.flatMap(runStatements("agent.ts did not run: ", sources.agent ?? "", "main", agentNames(parts, parts.watchMemory(memory), tools)), (main) =>
        programOf(main))
    })
  })

const control = (file: string, read: LessonControl["read"], write: LessonControl["write"]): LessonControl => ({ file, read, write })

export const render: Lesson = {
  slug: "render",
  files: [
    {
      id: "tools", label: "tools.ts", defaultText: DEFAULT_TOOLS, documentOf: toolsDocumentOf, editableFrom: TOOLS_HEADER.length, formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: TOOLS_IMPORTS.length }) }], folded: [], readOnly: false,
    },
    {
      id: "agent", label: "agent.ts", defaultText: DEFAULT_AGENT, documentOf, editableFrom: HEADER.length, formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: IMPORTS.length }) }], folded: ["imports"], readOnly: false,
    },
    { id: "chat", label: "chat.ts", defaultText: "", documentOf: () => CHAT, editableFrom: CHAT.length, formatPrefix: "", sections: [], folded: [], readOnly: true },
    {
      id: "memory", label: "memory.ts", defaultText: DEFAULT_MEMORY, documentOf: memoryDocumentOf, editableFrom: MEMORY_INTRO.length, formatPrefix: "const flatMemory = ",
      sections: [], folded: [], readOnly: false,
    },
  ],
  mainFile: "tools",
  chips: ["Show a table of squares to 5.", "Show a table of squares to 8.", "Show the times table of 7.", "What is 12 * 3?"],
  three: ["Show a table of squares to 4.", "Show a table of cubes to 4.", "What is 6 * 7?"],
  fill: ["Show a table of squares to 3.", "Show a table of cubes to 3.", "Show the times table of 3.", "What is 2 + 2?", "Hello."],
  controls: {
    system: control("agent", readSystem, (source, value) => writeSystem(source, String(value))),
  },
  experiments: {
    "slow-show": { file: "tools", apply: slowShow },
    "table-as-result": { file: "tools", apply: tableAsResult },
  },
  evaluate: evaluateLesson,
}
