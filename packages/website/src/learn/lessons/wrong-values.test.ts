// What a learner's file made is read as it came and held to a guard: a file
// that makes the wrong kind of thing is refused in words that name the file
// and the name, in every lesson, and nothing is thrown at the page.
import { afterEach, describe, expect, test } from "bun:test"
import { Option } from "effect"
import { loadEcho } from "../models/mock.ts"
import { LessonRuntime } from "../runtime.ts"
import { lessonOf, lessonSlugs } from "./index.ts"

const opened: Array<LessonRuntime> = []
afterEach(async () => { await Promise.all(opened.splice(0).map((runtime) => runtime.dispose())) })

const NO_MEMORY = "memory.ts did not run: flatMemory is not a layer. It should be Layer.succeed(Memory, …)."
const BAD_TOOLS_LIST =
  "tools.ts did not run: tools is not a list of tools. It should be [calculator, remember, recall], each made with defineTool."
const BAD_RENDER_TOOLS_LIST =
  "tools.ts did not run: tools is not a list of tools. It should be [calculator, remember, recall, show], each made with defineTool."
const BAD_APPROVAL_TOOLS_LIST =
  "tools.ts did not run: tools is not a list of tools. It should be [calculator, remember, recall, forget], each made with defineTool."
const BAD_CALC_TOOLS_LIST =
  "tools.ts did not run: tools is not a list of tools. It should be [calculator], made with defineTool."
const NO_PROGRAM = "agent.ts did not run: main is not an Effect. It should be the program, given its modules with Effect.provide."
const NO_EXPORTED_PROGRAM = "agent.ts did not run: program is not an Effect. It should be the program main runs, exported so that checks.ts runs the same one."
const NO_CHECKS = "checks.ts did not run: checks is not a list of checks. It should be an array, each entry made with check(id, name, script, messages, holds)."
const NO_FAILURES = "failures.ts did not run: failures is not a list of failures. It should be an array, each entry { retryable, pieces } or {}."
const NO_KNOWLEDGE_MEMORY = "memory.ts did not run: memory is not a layer. It should be withKnowledge({ limit, walk, speaker, stopWords })(flatMemory)."
const NO_MEANING_MEMORY = "memory.ts did not run: memory is not a layer. It should be withKnowledgeByMeaning({ limit, walk, pool, weights, speaker, stopWords })(flatMemory)."
const NO_DATASET = "evals.ts did not run: dataset is not a dataset. It should be { id, version, input, reference, cases }, with input and reference schemas and cases a list."
const NO_LABELS = "labels.ts did not run: labels is not a list of labelled answers. It should be an array, each entry { id, question, reference, answer, label }, with label true or false."
const NO_GRADERS = 'graders.ts did not run: graders is not a list of graders. It should be an array, each entry { id, version, kind, metrics, run }, kind "code" or "model".'
/** Lesson 13's evals.ts with a dataset of no case: what the cases after it change is held alone. */
const EMPTY_SET = 'const dataset = { id: "d", version: "1", input: Schema.String, reference: Schema.String, cases: [] }'

/** Each lesson's files, each made to give the wrong kind of thing: `[file, its text, what the build says]`. */
const WRONG: Record<string, ReadonlyArray<readonly [string, string, string]>> = {
  "your-first-agent": [
    ["memory", "42", NO_MEMORY],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  tools: [
    ["memory", "42", NO_MEMORY],
    ["tools", "const tools = 42", BAD_TOOLS_LIST],
    ["tools", "const tools = [1]", BAD_TOOLS_LIST],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  "your-own-plugin": [
    ["memory", "42", NO_MEMORY],
    ["tools", "const tools = 42", BAD_TOOLS_LIST],
    ["plugin", "const meter = 1\nconst withClock = 2", "plugin.ts did not run: meter is not a layer. It should be Layer.effectDiscard(…)."],
    ["plugin", "const meter = Layer.empty\nconst withClock = 2", "plugin.ts did not run: withClock is not a function. It should take the memory it wraps and return a layer."],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  "sub-agents": [
    ["memory", "42", NO_MEMORY],
    ["loop", "const runAgent = 1", "loop.ts did not run: runAgent is not a function. It should take an agent and return its turn."],
    ["tools", "const Helper = 1, helperTools = [], tools = []", 'tools.ts did not run: Helper is not a service contract. It should be class Helper extends Context.Service()("lesson/Helper") {}.'],
    ["tools", 'class Helper extends Context.Service()("lesson/Helper") {}\nconst helperTools = 1, tools = 2', "tools.ts did not run: helperTools and tools should be lists of tools, each made with defineTool."],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  compaction: [
    ["memory", "42", "memory.ts did not run: memory is not a layer. It should be summaryMemory({ … })."],
    ["summarizer", "42", "summarizer.ts did not run: summarizerLive is not a layer. It should be Layer.effect(Summarizer, …)."],
    ["tools", "const tools = 42", BAD_TOOLS_LIST],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  render: [
    ["memory", "42", NO_MEMORY],
    ["tools", "const tools = 42", BAD_RENDER_TOOLS_LIST],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  "keep-the-conversation": [
    ["memory", "42", NO_MEMORY],
    ["tools", "const tools = [1]", BAD_TOOLS_LIST],
    ["store", "const store = 1", "store.ts did not run: store is not a function. It should take the storage and its options, and give a layer."],
    ["chat", "42", "chat.ts did not run: resume is not an Effect. It should give the conversation to go on with."],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  pointers: [
    ["memory", "const flatMemory = 42", NO_MEMORY],
    ["tools", "const tools = 1", "tools.ts did not run: tools is not a list of tools. It should be [lookup], made with defineTool."],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  approvals: [
    ["memory", "42", NO_MEMORY],
    ["tools", "const tools = 42", BAD_APPROVAL_TOOLS_LIST],
    ["tools", "const tools = [42]", BAD_APPROVAL_TOOLS_LIST],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  skills: [
    ["memory", "42", NO_MEMORY],
    ["tools", "const tools = 42", BAD_TOOLS_LIST],
    // A skill written by hand, never through defineSkill, that is none: `skills` checks it, and refuses in the kernel's words.
    [
      "skills",
      'const base = freerToolkit(...tools), baseLive = base.handlers\nconst units = { id: "Units", summary: "Convert.", instructions: "Convert.", tools: Toolkit.empty }, haiku = { id: "haiku", summary: "Answer in a haiku.", instructions: "Three lines.", tools: Toolkit.empty }, unitsLive = 3\nconst skillSet = skills(base.toolkit, units, haiku)',
      'skills.ts did not run: a skill\'s id is lower-case words joined by hyphens, at most 64 characters, such as "unit-converter": "Units" is none',
    ],
    [
      "skills",
      "const base = freerToolkit(...tools), baseLive = base.handlers, units = 1, haiku = 2, unitsLive = 3\nconst skillSet = skills(base.toolkit, units, haiku)",
      "skills.ts did not run: a skill is made with defineSkill({ id, summary, instructions, tools })",
    ],
    [
      "skills",
      "const baseLive = 1, units = 1, haiku = 2, unitsLive = 3, skillSet = 4",
      "skills.ts did not run: skillSet is not a skill set. It should be skills(base.toolkit, units, haiku).",
    ],
    [
      "skills",
      'const base = freerToolkit(...tools), baseLive = 1\nconst units = defineSkill({ id: "units", summary: "Convert.", instructions: "Convert.", tools: Toolkit.empty })\nconst haiku = defineSkill({ id: "haiku", summary: "Answer in a haiku.", instructions: "Three lines.", tools: Toolkit.empty })\nconst unitsLive = base.handlers\nconst skillSet = skills(base.toolkit, units, haiku)',
      "skills.ts did not run: baseLive is not a layer. It should be base.handlers, from freerToolkit(...tools).",
    ],
    [
      "skills",
      'const base = freerToolkit(...tools), baseLive = base.handlers\nconst units = defineSkill({ id: "units", summary: "Convert.", instructions: "Convert.", tools: Toolkit.empty })\nconst haiku = defineSkill({ id: "haiku", summary: "Answer in a haiku.", instructions: "Three lines.", tools: Toolkit.empty })\nconst unitsLive = 3\nconst skillSet = skills(base.toolkit, units, haiku)',
      "skills.ts did not run: unitsLive is not a layer. It should be unitTools.handlers, from freerToolkit(convert).",
    ],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  remember: [
    ["memory", "const memory = 42", "memory.ts did not run: memory is not a layer. It should be withFacts({ limit: 5 })(flatMemory)."],
    // The wrapper made and never given a memory is a function, not a layer.
    ["memory", "const memory = withFacts({ limit: 5 })", "memory.ts did not run: memory is not a layer. It should be withFacts({ limit: 5 })(flatMemory)."],
    // A limit the kernel refuses is refused as the file runs, in the kernel's words: none, a fraction, and a memory where the options go.
    ["memory", "const memory = withFacts({ limit: 0 })(flatMemory)", "memory.ts did not run: withFacts needs a limit, a whole number of at least 1: the most facts a request is sent. It was given 0"],
    ["memory", "const memory = withFacts({ limit: 1.5 })(flatMemory)", "memory.ts did not run: withFacts needs a limit, a whole number of at least 1: the most facts a request is sent. It was given 1.5"],
    ["memory", "const memory = withFacts(flatMemory)", "memory.ts did not run: withFacts needs a limit, a whole number of at least 1: the most facts a request is sent. It was given undefined"],
    ["tools", "const tools = 1", BAD_CALC_TOOLS_LIST],
    ["tools", "const tools = [1]", BAD_CALC_TOOLS_LIST],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  "test-your-agent": [
    ["memory", "42", NO_MEMORY],
    ["tools", "const tools = [1]", BAD_TOOLS_LIST],
    ["agent", "const main = 42", NO_PROGRAM],
    // agent.ts makes two names, and checks.ts runs the second: a `program` that is no Effect, or that the file no longer makes, is refused too.
    ["agent", "const program = 42\nconst main = Effect.void", NO_EXPORTED_PROGRAM],
    ["agent", "const main = Effect.void", NO_EXPORTED_PROGRAM],
    ["checks", "const checks = 42", NO_CHECKS],
    // The function that makes a check, never called, is no list.
    ["checks", "const checks = () => []", NO_CHECKS],
    ["checks", "const checks = [1]", "checks.ts did not run: entry 1 of checks is not a check. It should be { id, name, run }, as check(id, name, script, messages, holds) makes it."],
    [
      "checks", 'const checks = [{ id: "sum", name: "a sum", run: Effect.void }, { id: "other", name: "another", run: () => 1 }]',
      'checks.ts did not run: the run of the check "other" is not an Effect. It should be the program run for the check, as check(id, name, script, messages, holds) makes it.',
    ],
  ],
  evals: [
    ["tools", "const tools = [1]", BAD_TOOLS_LIST],
    // evals.ts makes four names, each held to its kind before anything of the eval runs.
    ["evals", "const dataset = 1, evaluators = [], repetitions = 5, gates = []", NO_DATASET],
    ["evals", "const dataset = { id: \"d\", version: \"1\", input: 1, reference: 2, cases: [] }, evaluators = [], repetitions = 5, gates = []", NO_DATASET],
    [
      "evals", "const dataset = { id: \"d\", version: \"1\", input: Schema.String, reference: Schema.String, cases: [1] }, evaluators = [], repetitions = 5, gates = []",
      "evals.ts did not run: case 1 of the dataset is not a case. It should be { id, family, split, review, input, reference, provenance }.",
    ],
    ["evals", `${EMPTY_SET}, evaluators = [{ id: "answer" }], repetitions = 5, gates = []`, "evals.ts did not run: evaluators is not a list of graders. It should be an array, each entry { id, version, metrics, run }."],
    ["evals", `${EMPTY_SET}, evaluators = [], repetitions = 0, gates = []`, "evals.ts did not run: repetitions is not a whole number of at least 1."],
    ["evals", `${EMPTY_SET}, evaluators = [], repetitions = 2.5, gates = []`, "evals.ts did not run: repetitions is not a whole number of at least 1."],
    [
      "evals", `${EMPTY_SET}, evaluators = [], repetitions = 5, gates = {}`,
      "evals.ts did not run: gates is not a list of gates. It should be an array, each entry { grader, metric, minimum } or { grader, metric, maximum }, each bound a number; aggregate (\"passRate\" or \"mean\"), mode (\"blocking\" or \"diagnostic\") and requiresReviewedReference (true or false) may be given too.",
    ],
    // A gate with no bound, and one written as a suite holds it (each bound an Option), are refused at the build.
    ["evals", `${EMPTY_SET}, evaluators = [], repetitions = 5, gates = [{ grader: "answer@1", metric: "holds" }]`, "evals.ts did not run: gates is not a list of gates. It should be an array, each entry { grader, metric, minimum } or { grader, metric, maximum }, each bound a number; aggregate (\"passRate\" or \"mean\"), mode (\"blocking\" or \"diagnostic\") and requiresReviewedReference (true or false) may be given too."],
    ["evals", `${EMPTY_SET}, evaluators = [], repetitions = 5, gates = [{ grader: "answer@1", metric: "holds", minimum: { _tag: "Some", value: 0.8 } }]`, "evals.ts did not run: gates is not a list of gates. It should be an array, each entry { grader, metric, minimum } or { grader, metric, maximum }, each bound a number; aggregate (\"passRate\" or \"mean\"), mode (\"blocking\" or \"diagnostic\") and requiresReviewedReference (true or false) may be given too."],
    // A misspelt mode or aggregate would be passed over silently by the run: the build refuses it.
    ["evals", `${EMPTY_SET}, evaluators = [], repetitions = 5, gates = [{ grader: "answer@1", metric: "holds", minimum: 0.8, mode: "blocked" }]`, "evals.ts did not run: gates is not a list of gates. It should be an array, each entry { grader, metric, minimum } or { grader, metric, maximum }, each bound a number; aggregate (\"passRate\" or \"mean\"), mode (\"blocking\" or \"diagnostic\") and requiresReviewedReference (true or false) may be given too."],
    ["evals", `${EMPTY_SET}, evaluators = [], repetitions = 5, gates = [{ grader: "answer@1", metric: "holds", minimum: 0.8, aggregate: "average" }]`, "evals.ts did not run: gates is not a list of gates. It should be an array, each entry { grader, metric, minimum } or { grader, metric, maximum }, each bound a number; aggregate (\"passRate\" or \"mean\"), mode (\"blocking\" or \"diagnostic\") and requiresReviewedReference (true or false) may be given too."],
  ],
  "model-failures": [
    ["memory", "42", NO_MEMORY],
    ["tools", "const tools = 42", BAD_TOOLS_LIST],
    ["tools", "const tools = [42]", BAD_TOOLS_LIST],
    ["agent", "const main = 42", NO_PROGRAM],
    // failures.ts is one list, of entries each with retryable, pieces, both or neither.
    ["failures", "{ retryable: true }", NO_FAILURES],
    ["failures", '"[{ retryable: true }]"', NO_FAILURES],
    ["failures", "[true]", "failures.ts did not run: entry 1 of failures is not a failure. It should be an object, such as { retryable: true }."],
    ["failures", "[{}, { retriable: true }]", "failures.ts did not run: entry 2 of failures has a field a failure does not have: retriable. A failure has retryable, pieces, both or neither."],
    ["failures", '[{ retryable: "yes" }]', "failures.ts did not run: entry 1 of failures has a retryable that is not true or false."],
    ["failures", '[{ pieces: "Half " }]', 'failures.ts did not run: entry 1 of failures has pieces that are not a list of words, such as ["Half "].'],
    ["failures", "[{ pieces: [1] }]", 'failures.ts did not run: entry 1 of failures has pieces that are not a list of words, such as ["Half "].'],
  ],
  branches: [
    ["memory", "42", NO_MEMORY],
    ["tools", "const tools = [1]", BAD_TOOLS_LIST],
    ["agent", "const main = 42", NO_PROGRAM],
    ["chat", "42", "chat.ts did not run: resume is not an Effect. It should give the conversation to go on with."],
    // branch.ts makes one function, which the page calls when a branch is asked for: a value that is none refuses the build.
    ["branch", "const branchFrom = 1", "branch.ts did not run: branchFrom is not a function. It should take the conversation and a turn, and give the branch Sessions.fork makes."],
    ["branch", "const branchFrom = Effect.void", "branch.ts did not run: branchFrom is not a function. It should take the conversation and a turn, and give the branch Sessions.fork makes."],
  ],
  workspace: [
    ["agent", "const main = 42", NO_PROGRAM],
    // workspace.ts makes one function, which the page calls with its files: a value that is none, a function that
    // throws, and one that gives no layer each refuse the build in words that name the file.
    ["workspace", "const workspace = 1", "workspace.ts did not run: workspace is not a function. It should take the page's files, and give them as a layer."],
    ["workspace", "const workspace = (files) => 42", "workspace.ts did not run: workspace(files) is not a layer. It should give the page's files, or a layer over them."],
    ["workspace", 'const workspace = (files) => { throw new Error("no files today") }', "workspace.ts did not run: workspace(files) threw: no files today"],
    ["workspace", "const workspace = (files) => Files", "workspace.ts did not run: workspace(files) is not a layer. It should give the page's files, or a layer over them."],
  ],
  "background-tasks": [
    ["agent", "const main = 42", NO_PROGRAM],
    // helper.ts makes one function, the work of a task, which the tasks plugin calls: a value that is none refuses the build.
    ["helper", "const helper = 42", "helper.ts did not run: helper is not a function. It should take the task's session and its text, and give the task's answer."],
    ["helper", "const helper = Effect.succeed(\"done\")", "helper.ts did not run: helper is not a function. It should take the task's session and its text, and give the task's answer."],
  ],
  "connected-memory": [
    ["memory", "const memory = 42", NO_KNOWLEDGE_MEMORY],
    // The wrapper made and never given a memory is a function, not a layer.
    ["memory", "const memory = withKnowledge({ limit: 8 })", NO_KNOWLEDGE_MEMORY],
    // Options the kernel refuses are refused as the file runs, in the kernel's words: no place for a memory, a walk
    // too long, a speaker's word of two words, and stop words that are no list.
    ["memory", "const memory = withKnowledge({ limit: 0 })(flatMemory)", "memory.ts did not run: withKnowledge's limit is a whole number from 1 to 50: the places for the memories ranked first. It was given 0"],
    ["memory", "const memory = withKnowledge({ walk: 11 })(flatMemory)", "memory.ts did not run: withKnowledge's walk is a whole number from 0 to 10: how many more places the walk by subject may add. It was given 11"],
    ["memory", 'const memory = withKnowledge({ speaker: ["my name"] })(flatMemory)', 'memory.ts did not run: withKnowledge\'s speaker is a list of words, each one word such as "me": the words with which a person names themself'],
    ["memory", 'const memory = withKnowledge({ stopWords: "the a" })(flatMemory)', 'memory.ts did not run: withKnowledge\'s stopWords is a list of words, each one word such as "the": the words the keyword ranking passes over'],
    // curator.ts makes the curator, over the page's curator model, and keep: each the wrong kind of thing is refused.
    ["curator", "const curatorOn = 42\nconst keep = Effect.void", "curator.ts did not run: curatorOn is not a function. It should be (model) => Layer.effect(Curator, …).pipe(Layer.provide(model))."],
    ["curator", "const curatorOn = (model) => model.name\nconst keep = Effect.void", "curator.ts did not run: curatorOn(model) is not a layer. It should be Layer.effect(Curator, …).pipe(Layer.provide(model))."],
    ["curator", "const curatorOn = (model) => model\nconst keep = () => 1", "curator.ts did not run: keep is not an Effect. It should be Effect.gen(function* () { … })."],
    ["tools", "const tools = 1", BAD_CALC_TOOLS_LIST],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  "grade-the-grader": [
    // labels.ts makes one list, each entry a labelled answer, held to its fields before anything is checked.
    ["labels", "export const labels = 42", NO_LABELS],
    ["labels", "export const labels = { id: \"1\" }", NO_LABELS],
    [
      "labels", "export const labels = [{ id: \"1\", question: \"What is 2 + 3?\", reference: \"5\", answer: \"5\", label: \"yes\" }]",
      "labels.ts did not run: entry 1 of labels is not a labelled answer. It should be { id, question, reference, answer, label }, with id, question, reference and answer text, and label true or false.",
    ],
    // graders.ts makes one list of graders, each with an Evaluator's fields.
    ["graders", "export const graders = 42", NO_GRADERS],
    ["graders", "export const graders = [{ id: \"text\", version: \"1\", metrics: [\"correct\"] }]", NO_GRADERS],
    // The judge is read inside a grader's run: read at the top of the file, the build says why.
    ["graders", "const key = SemanticJudge.key\nexport const graders = []", "graders.ts did not run: SemanticJudge is given when Check the graders is pressed, not when the program is built: read it inside a grader's run, as the starter does."],
    // A grader says what it is: a kind other than "code" or "model" is refused.
    ["graders", "export const graders = [{ id: \"text\", version: \"1\", kind: \"human\", metrics: [\"correct\"], run: () => 1 }]", NO_GRADERS],
  ],
  "recall-by-meaning": [
    ["memory", "const memory = 42", NO_MEANING_MEMORY],
    // The wrapper made and never given a memory is a function, not a layer.
    ["memory", "const memory = withKnowledgeByMeaning({ limit: 8 })", NO_MEANING_MEMORY],
    // The options of the list by meaning the kernel refuses, in its words: no text to rank, a weight past 10, every list
    // off, and a floor past the most a cosine can be.
    ["memory", "const memory = withKnowledgeByMeaning({ pool: 0 })(flatMemory)", "memory.ts did not run: withKnowledgeByMeaning's pool is a whole number from 1 to 100: how many texts the list by meaning ranks. It was given 0"],
    ["memory", "const memory = withKnowledgeByMeaning({ weights: { meaning: 11 } })(flatMemory)", "memory.ts did not run: withKnowledgeByMeaning's weights.meaning is a number from 0 to 10, 0 turning its list off. It was given 11"],
    ["memory", "const memory = withKnowledgeByMeaning({ weights: { seed: 0, words: 0, meaning: 0 } })(flatMemory)", "memory.ts did not run: withKnowledgeByMeaning's weights turn every list off: give one of seed, words and meaning a weight above 0"],
    ["memory", "const memory = withKnowledgeByMeaning({ floor: 1.5 })(flatMemory)", "memory.ts did not run: withKnowledgeByMeaning's floor is a number from 0 to 1: the least cosine a memory needs to be in the list by meaning. It was given 1.5"],
    // The other files are lesson 18's, refused as there.
    ["curator", "const curatorOn = 42\nconst keep = Effect.void", "curator.ts did not run: curatorOn is not a function. It should be (model) => Layer.effect(Curator, …).pipe(Layer.provide(model))."],
    ["tools", "const tools = 1", BAD_CALC_TOOLS_LIST],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  "portable-agents": [
    ["memory", "42", NO_MEMORY],
    ["tools", "const tools = 42", BAD_RENDER_TOOLS_LIST],
    [
      "skills",
      "const units = 1, haiku = 2, skillSet = 4",
      "skills.ts did not run: skillSet is not a skill set. It should be freerSkills(tools, units, haiku).",
    ],
    [
      "skills",
      'const units = defineFreerSkill({ id: "Units", summary: "Convert.", instructions: "Convert." })\nconst skillSet = freerSkills(tools, units)',
      'skills.ts did not run: a skill\'s id is lower-case words joined by hyphens, at most 64 characters, such as "unit-converter": "Units" is none',
    ],
    [
      "definition",
      "const assistant = 42",
      'definition.ts did not run: assistant is not an agent specification. It should be agent("assistant").system(…).use(…).',
    ],
    [
      "definition",
      'const assistant = agent("   ").use(reactLoop())',
      "definition.ts did not run: agent(name) requires a non-empty agent name",
    ],
    [
      "definition",
      'const assistant = agent("assistant").use(reactLoop({ maxSteps: 0 }))',
      "definition.ts did not run: reactLoop.maxSteps must be a positive integer (>= 1); received 0",
    ],
    [
      "engine",
      "const backendLive = 42\nconst makeBackend = () => backendLive",
      "engine.ts did not run: backendLive is not a layer. It should be makeBackend(), or nativeStepBackend.",
    ],
    [
      "engine",
      "const backendLive = nativeStepBackend\nconst makeBackend = 42",
      "engine.ts did not run: makeBackend is not a function. It should be () => nativeStepBackend.",
    ],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
  "enterprise-sdk": [
    ["memory", "42", NO_MEMORY],
    [
      "tools",
      "const lookupCharge = 1, issueRefund = 2",
      "tools.ts did not run: lookupCharge and issueRefund must both be tools made with defineTool.",
    ],
    [
      "capability",
      "const pciGuard = 42",
      'capability.ts did not run: pciGuard is not a capability definition. It should be defineCapability({ id: "billing.pci-guard", … }).',
    ],
    [
      "capability",
      'const pciGuard = defineCapability({ id: "BillingGuard", description: "Bad id.", schema: Schema.Struct({ blockCardDigits: Schema.Boolean }), build: (c) => ({ meta: c }) })',
      'capability.ts did not run: defineCapability id must match /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/ (<= 80 chars); received "BillingGuard"',
    ],
    [
      "flow",
      "const triageFlow = 42",
      'flow.ts did not run: triageFlow is not a flow specification. It should be flow.loop("billing-triage", …).',
    ],
    [
      "flow",
      'const triageFlow = flow.loop("BillingFlow", { maxSteps: 5 }, (s) => s.otherwise((_e, ctx) => ctx.deliverOnce("ok")).exhaustive())',
      'flow.ts did not run: flow id must match /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/ (<= 80 chars); received "BillingFlow"',
    ],
    [
      "flow",
      'const triageFlow = flow.loop("billing-triage", { maxSteps: 0 }, (s) => s.otherwise((_e, ctx) => ctx.deliverOnce("ok")).exhaustive())',
      'flow.ts did not run: stage("main").maxSteps must be a positive integer (>= 1); received 0',
    ],
    [
      "sdk",
      "const billingSdk = 42",
      'sdk.ts did not run: billingSdk is not an agent SDK. It should be createAgentSdk({ namespace: "billing-sdk", … }).',
    ],
    [
      "sdk",
      'const billingSdk = createAgentSdk({ namespace: "   " })',
      "sdk.ts did not run: createAgentSdk namespace must be a non-empty string (<= 120 chars)",
    ],
    ["agent", "const main = 42", NO_PROGRAM],
  ],
}

describe("a learner's file that makes the wrong kind of thing", () => {
  test("every lesson of the site has its cases here, and every file a learner can edit has at least one", () => {
    // The table against the lesson list: a lesson added to the site and not here fails, and so does a case for no lesson.
    expect(Object.keys(WRONG)).toEqual([...lessonSlugs])
    for (const slug of lessonSlugs) {
      const lesson = Option.getOrThrow(lessonOf(slug))
      const editable = lesson.files.filter((file) => !file.readOnly).map((file) => file.id)
      const covered = new Set((WRONG[slug] ?? []).map(([file]) => file))
      expect({ slug, without: editable.filter((file) => !covered.has(file)) }).toEqual({ slug, without: [] })
    }
  })

  for (const [slug, cases] of Object.entries(WRONG)) {
    test(`${slug}: each file is refused in words that name it, and the lesson's own files build`, async () => {
      const lesson = Option.getOrThrow(lessonOf(slug))
      const runtime = await LessonRuntime.create(lesson)
      opened.push(runtime)
      runtime.setModel(loadEcho())
      const sources: Record<string, string> = Object.fromEntries(lesson.files.map((file) => [file.id, file.defaultText]))
      for (const [file, text, message] of cases) {
        // The file is one of the lesson's, so the case replaces a text the page runs.
        expect({ slug, file, known: file in sources }).toEqual({ slug, file, known: true })
        expect({ slug, file, text, result: await runtime.start({ ...sources, [file]: text }) }).toEqual({ slug, file, text, result: { _tag: "Refused", message } })
      }
      // The same runtime builds the lesson's own files afterwards: a refused build broke nothing.
      expect(await runtime.start(sources)).toEqual({ _tag: "Built" })
    })
  }
})
