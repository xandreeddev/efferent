// Controls and experiments for lesson 22 ("Capabilities, staged flows, and
// your own SDK"): controls adjust `MAX_STEPS` in `flow.ts` and `system` in
// `agent.ts`, while experiments test the enforced approval floor and break a
// capability law or a flow law so `capabilityConformance` and
// `flowConformance` catch each one.
import { Option, Schema } from "effect"
import { APPROVAL_LINE } from "./agent.source.ts"
import { GUARD_CHECK } from "./capability.source.ts"
import { RUN_TOOLS_ARM } from "./flow.source.ts"

const systemLine = /((?:export )?const system =\s*)("(?:[^"\\\n]|\\.)*")/
const stepsLine = /((?:export )?const MAX_STEPS = )(\d+)/
const quoted = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))

export const readSystem = (source: string): Option.Option<string> =>
  Option.flatMap(Option.fromNullishOr(systemLine.exec(source)?.[2]), quoted)

export const writeSystem = (source: string, next: string): Option.Option<string> =>
  systemLine.test(source)
    ? Option.some(source.replace(systemLine, (_all, head: string) => `${head}${JSON.stringify(next)}`))
    : Option.none()

export const readMaxSteps = (source: string): Option.Option<number> =>
  Option.map(Option.fromNullishOr(stepsLine.exec(source)?.[2]), Number)

export const writeMaxSteps = (source: string, next: number): Option.Option<string> =>
  stepsLine.test(source) && Number.isInteger(next) && next >= 1
    ? Option.some(source.replace(stepsLine, (_all, head: string) => `${head}${next}`))
    : Option.none()

const swap = (from: string, to: string) => (source: string): Option.Option<string> =>
  source.includes(from) ? Option.some(source.replace(from, () => to)) : Option.none()

/** main's line with a host policy answering the enforced floor's critical-tool approval automatically. */
export const POLICY_APPROVAL_LINE =
  "  Effect.provide(autoApprove(() => true)(approvalOn(pane))), // a host policy answers the enforced floor\n"

/** Experiment 1: wrap `approvalOn(pane)` with `autoApprove(() => true)` so critical tools record `Allowed` without waiting. */
export const autoApproveFloor = swap(APPROVAL_LINE, POLICY_APPROVAL_LINE)

/** Experiment 2: skip `pciGuard`'s card-digit refusal in `capability.ts`, caught by `value-refusal-no-throw` in Run kit. */
export const BYPASSED_GUARD_COMMENT =
  "      // Bug: raw card digits are no longer refused here, so tool calls receive them!\n"

export const bypassPciGuard = swap(GUARD_CHECK, BYPASSED_GUARD_COMMENT)

/** Experiment 3: execute tool calls in reverse order in `flow.ts`, caught by `tool-call-result-pairing` in Run kit. */
export const REVERSED_RUN_TOOLS_ARM = `    .when({ type: "tools.requested" }, (ev, ctx) =>
      // Bug: runs tool calls in reverse order, breaking 0..k-1 call/result pairing!
      ctx.runTools([...ev.calls].reverse(), { concurrency: 1 }),
    )`

export const reverseFlowCalls = swap(RUN_TOOLS_ARM, REVERSED_RUN_TOOLS_ARM)
