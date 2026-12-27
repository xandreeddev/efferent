// Every lesson the workbench can run, by its page slug.
import { Option } from "effect"
import type { Lesson } from "../lesson.ts"
import { approvals } from "./approvals/lesson.ts"
import { backgroundTasks } from "./background-tasks/lesson.ts"
import { branches } from "./branches/lesson.ts"
import { compaction } from "./compaction/lesson.ts"
import { connectedMemory } from "./connected-memory/lesson.ts"
import { enterpriseSdk } from "./enterprise-sdk/lesson.ts"
import { evalsLesson } from "./evals/lesson.ts"
import { gradeTheGrader } from "./grade-the-grader/lesson.ts"
import { keepTheConversation } from "./keep-the-conversation/lesson.ts"
import { modelFailures } from "./model-failures/lesson.ts"
import { pointers } from "./pointers/lesson.ts"
import { portableAgents } from "./portable-agents/lesson.ts"
import { recallByMeaning } from "./recall-by-meaning/lesson.ts"
import { remember } from "./remember/lesson.ts"
import { render } from "./render/lesson.ts"
import { skillsLesson } from "./skills/lesson.ts"
import { subAgents } from "./sub-agents/lesson.ts"
import { testYourAgent } from "./test-your-agent/lesson.ts"
import { tools } from "./tools/lesson.ts"
import { workspace } from "./workspace/lesson.ts"
import { yourOwnPlugin } from "./your-own-plugin/lesson.ts"
import { yourFirstAgent } from "./your-first-agent/lesson.ts"

const lessons: ReadonlyArray<Lesson> = [yourFirstAgent, tools, yourOwnPlugin, subAgents, compaction, render, keepTheConversation, pointers, approvals, skillsLesson, remember, testYourAgent, evalsLesson, modelFailures, branches, workspace, backgroundTasks, connectedMemory, gradeTheGrader, recallByMeaning, portableAgents, enterpriseSdk]

/** Every lesson's slug, in the order of the track. */
export const lessonSlugs: ReadonlyArray<string> = lessons.map((lesson) => lesson.slug)

export const lessonOf = (slug: string): Option.Option<Lesson> => Option.fromNullishOr(lessons.find((lesson) => lesson.slug === slug))
