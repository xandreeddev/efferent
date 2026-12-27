import { Context } from "effect"
import type { Effect } from "effect"

export class CanvasDoc extends Context.Service<
  CanvasDoc,
  {
    readonly checkpoint: (docId: string, label: string) => Effect.Effect<{ readonly id: string }>
    readonly patch: (nodeId: string, fillHex: string) => Effect.Effect<string>
    readonly rollback: (docId: string, checkpointId: string) => Effect.Effect<void>
  }
>()("@xandreed/sdk/test/CanvasDoc") {}

export class LookupPort extends Context.Service<
  LookupPort,
  { readonly read: (key: string) => Effect.Effect<string, Error> }
>()("@xandreed/sdk/test/LookupPort") {}

export class AuditSink extends Context.Service<
  AuditSink,
  { readonly record: (entry: string) => Effect.Effect<void> }
>()("@xandreed/sdk/test/AuditSink") {}

export class FindingsPort extends Context.Service<
  FindingsPort,
  {
    readonly count: () => Effect.Effect<number>
    readonly add: (finding: string) => Effect.Effect<void>
  }
>()("@xandreed/sdk/test/FindingsPort") {}

export class PiiScrubber extends Context.Service<
  PiiScrubber,
  { readonly scrub: (text: string) => Effect.Effect<string> }
>()("@xandreed/sdk/test/PiiScrubber") {}
