import { describe, expect, test } from "bun:test"
import { Array as Arr, Context, Effect, Layer, Order, Ref } from "effect"
import { makeModelSpendMemory, makeScopedModelSpend, modelSpendMemory, withSpendCap } from "./model-spend.adapter.js"
import { modelSpendConformance } from "./model-spend.conformance.js"
import type { ModelSpendSubject } from "./model-spend.conformance.js"
import { ModelSpendExceeded, ModelSpendUnavailable, SpendHoldId } from "./model-spend.entity.js"
import type { SpendHold } from "./model-spend.entity.js"
import { ModelSpend } from "./model-spend.port.js"

/*
 * The kit over the kernel's ledger in memory, which passes it, and over careless ledgers, each failing the checks of
 * the promise it breaks and no other.
 */

const honest: ModelSpendSubject = { open: makeModelSpendMemory }

/** The honest ledger with some of its methods replaced. */
const changed = (change: (ledger: ModelSpend["Service"]) => Partial<ModelSpend["Service"]>): ModelSpendSubject => ({
  open: Effect.map(makeModelSpendMemory, (ledger) => ModelSpend.of({ ...ledger, ...change(ledger) })),
})

/** A ledger that holds whatever it is asked, whatever the cap. */
const capless = changed((ledger) => ({ reserve: (request) => ledger.reserve({ ...request, caps: {} }) }))

/** A ledger whose settlement counts nothing: a settled hold is released. */
const unsettled = changed((ledger) => ({ settle: (hold) => ledger.release(hold) }))

/** A ledger that silently treats an invalid bill as a free call. */
const freeOnError = changed((ledger) => ({ settle: (hold, cost) => ledger.settle(hold, cost >= 0 ? cost : 0) }))

/** A ledger with a ceiling of its own: it refuses any reservation over 100, whatever the request's caps say. */
const ceiling = changed((ledger) => ({ reserve: (request) => ledger.reserve({ ...request, caps: { total: Math.min(request.caps.total ?? 100, 100) } }) }))

/** A ledger whose release settles the amount held, as if the call had cost it all. */
const billing = changed((ledger) => ({ release: (hold) => ledger.settle(hold, hold.amount) }))

/** A ledger that settles a hold each time it is told to, closed or not. */
const repeating: ModelSpendSubject = {
  open: Effect.gen(function* () {
    const ledger = yield* makeModelSpendMemory
    const extra = yield* Ref.make(0)
    const closed = yield* Ref.make<ReadonlySet<string>>(new Set())
    const totals = Effect.zipWith(ledger.totals, Ref.get(extra), (totals, more) => ({ ...totals, settled: totals.settled + more }))
    return ModelSpend.of({
      ...ledger,
      settle: (hold, cost) => Effect.flatMap(Ref.get(closed), (done) => done.has(hold.id)
        ? Ref.update(extra, (more) => more + cost)
        : Effect.andThen(ledger.settle(hold, cost), Ref.update(closed, (all) => new Set([...all, hold.id])))),
      release: (hold) => Effect.andThen(ledger.release(hold), Ref.update(closed, (all) => new Set([...all, hold.id]))),
      totals,
    })
  }),
}

/** A ledger that reads its holds, waits, then writes: two reservations at once can both pass the cap. */
const racy: ModelSpendSubject = {
  open: Effect.gen(function* () {
    const holds = yield* Ref.make<ReadonlyArray<SpendHold>>([])
    const settled = yield* Ref.make(0)
    const minted = yield* Ref.make(0)
    const totals = Effect.zipWith(Ref.get(settled), Ref.get(holds), (done, open) => ({ settled: done, reserved: open.reduce((sum, hold) => sum + hold.amount, 0) }))
    return ModelSpend.of({
      reserve: (request) => Effect.gen(function* () {
        const before = yield* totals
        yield* Effect.yieldNow
        const cap = request.caps.total
        if (cap !== undefined && before.settled + before.reserved + request.amount > cap) {
          return yield* Effect.fail(new ModelSpendExceeded({ reason: "total", cap, committed: before.settled + before.reserved, requested: request.amount, message: "past the cap" }))
        }
        const id = SpendHoldId.make(`h${yield* Ref.updateAndGet(minted, (n) => n + 1)}`)
        const hold = { id, amount: request.amount }
        yield* Ref.update(holds, (open) => [...open, hold])
        return hold
      }),
      settle: (hold, cost) => Effect.flatMap(Ref.get(holds), (open) => open.some((one) => one.id === hold.id)
        ? Effect.andThen(Ref.update(holds, (all) => all.filter((one) => one.id !== hold.id)), Ref.update(settled, (done) => done + cost))
        : Effect.void),
      release: (hold) => Ref.update(holds, (all) => all.filter((one) => one.id !== hold.id)),
      totals,
    })
  }),
}

/** A ledger that names a hold by its amount, so two holds of one amount share an id, and closing one closes both. */
const byAmount: ModelSpendSubject = {
  open: Effect.gen(function* () {
    const holds = yield* Ref.make<ReadonlyArray<SpendHold>>([])
    const settled = yield* Ref.make(0)
    const totals = Effect.zipWith(Ref.get(settled), Ref.get(holds), (done, open) => ({ settled: done, reserved: open.reduce((sum, hold) => sum + hold.amount, 0) }))
    const close = (hold: SpendHold, cost: number) => Effect.flatMap(Ref.modify(holds, (open) => [open.some((one) => one.id === hold.id), open.filter((one) => one.id !== hold.id)] as const),
      (had) => had ? Ref.update(settled, (done) => done + cost) : Effect.void)
    return ModelSpend.of({
      reserve: (request) => Effect.flatMap(Ref.get(settled), (done) => Effect.flatten(Ref.modify(holds, (open): readonly [Effect.Effect<SpendHold, ModelSpendExceeded>, ReadonlyArray<SpendHold>] => {
        const committed = done + open.reduce((sum, hold) => sum + hold.amount, 0)
        const cap = request.caps.total
        if (cap !== undefined && committed + request.amount > cap) return [Effect.fail(new ModelSpendExceeded({ reason: "total", cap, committed, requested: request.amount, message: "past the cap" })), open] as const
        const hold = { id: SpendHoldId.make(`h${request.amount}`), amount: request.amount }
        return [Effect.succeed(hold), [...open, hold]] as const
      }))),
      settle: close,
      release: (hold) => close(hold, 0),
      totals,
    })
  }),
}

/** The ids of the checks that fail; a failure that names another check than the one it came from is told apart. */
const failedChecks = (subject: ModelSpendSubject) => Effect.runPromise(Effect.forEach(modelSpendConformance(subject), (check) =>
  Effect.result(check.run).pipe(Effect.map((result) => result._tag === "Failure" ? [result.failure.check === check.id ? check.id : `${check.id} reported as ${result.failure.check}`] : [])),
{ concurrency: 1 })).then((failed) => Arr.sort(failed.flat(), Order.String))

describe("the model spend kit", () => {
  test("its checks have the ids its doc comment lists, in that order", () => {
    expect(modelSpendConformance(honest).map((check) => check.id)).toEqual(["reserve", "total-cap", "settle", "release", "repeat", "concurrent", "uncapped", "invalid-amount"])
  })

  test("the ledger kept in memory passes every check", async () => {
    expect(await failedChecks(honest)).toEqual([])
  })

  test("an uncapped scoped child ledger passes every check", async () => {
    const scopedSubject: ModelSpendSubject = {
      open: Effect.flatMap(makeModelSpendMemory, (parent) => makeScopedModelSpend(parent)),
    }
    expect(await failedChecks(scopedSubject)).toEqual([])
  })

  test("a ledger that ignores the cap fails the checks of the cap, of settled spend under it and of reservations made at once", async () => {
    expect(await failedChecks(capless)).toEqual(["concurrent", "settle", "total-cap"])
  })

  test("a ledger with a ceiling of its own fails the check of no cap", async () => {
    expect(await failedChecks(ceiling)).toEqual(["uncapped"])
  })

  test("a ledger whose settlement counts nothing also accepts invalid bills", async () => {
    expect(await failedChecks(unsettled)).toEqual(["invalid-amount", "repeat", "settle"])
  })

  test("an invalid bill cannot close a hold as if the call were free", async () => {
    expect(await failedChecks(freeOnError)).toEqual(["invalid-amount"])
  })

  test("a ledger whose release settles what was held fails the checks of a release and of a repeat", async () => {
    expect(await failedChecks(billing)).toEqual(["release", "repeat"])
  })

  test("a ledger that settles a closed hold again fails the check of a repeat", async () => {
    expect(await failedChecks(repeating)).toEqual(["repeat"])
  })

  test("a racy ledger also accepts invalid amounts", async () => {
    expect(await failedChecks(racy)).toEqual(["concurrent", "invalid-amount"])
  })

  // Its repeat check passes: closing either of its two holds of one amount closes both, which leaves the same totals.
  test("a ledger naming holds by their amount accepts invalid amounts and collides on equal ones", async () => {
    expect(await failedChecks(byAmount)).toEqual(["concurrent", "invalid-amount", "reserve"])
  })
})

test("the ledger refuses invalid caps and arithmetic overflow without poisoning later reservations", async () => {
  const result = await Effect.runPromise(Effect.gen(function* () {
    const ledger = yield* makeModelSpendMemory
    for (const total of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect((yield* Effect.result(ledger.reserve({ amount: 1, caps: { total } })))._tag).toBe("Failure")
    }
    const large = yield* ledger.reserve({ amount: Number.MAX_VALUE, caps: {} })
    expect((yield* Effect.result(ledger.reserve({ amount: Number.MAX_VALUE, caps: {} })))._tag).toBe("Failure")
    yield* ledger.settle(large, Number.MAX_VALUE)
    const small = yield* ledger.reserve({ amount: 1, caps: {} })
    expect((yield* Effect.result(ledger.settle(small, Number.MAX_VALUE)))._tag).toBe("Failure")
    return yield* ledger.totals
  }))
  expect(result).toEqual({ settled: Number.MAX_VALUE, reserved: 1 })
})

test("mutating a returned hold cannot increase the ledger's available budget", async () => {
  const ledger = await Effect.runPromise(makeModelSpendMemory)
  const caps = { total: 1 }
  const hold = await Effect.runPromise(ledger.reserve({ amount: 1, caps }))
  Object.assign(hold, { amount: -1 })
  expect(await Effect.runPromise(ledger.totals)).toEqual({ settled: 0, reserved: 1 })
  expect((await Effect.runPromise(Effect.result(ledger.reserve({ amount: 1, caps }))))._tag).toBe("Failure")
})

describe("scoped child ledgers and withSpendCap", () => {
  test("enforces both the child sub-budget and the parent total cap while tracking child totals independently", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const parent = yield* makeModelSpendMemory
      const turnA = yield* makeScopedModelSpend(parent, { total: 2 })
      const turnB = yield* makeScopedModelSpend(parent, { total: 3 })

      const holdA = yield* turnA.reserve({ amount: 1.5, caps: { total: 4 } })
      const childCapRefusal = yield* Effect.result(turnA.reserve({ amount: 1, caps: { total: 4 } }))
      expect(childCapRefusal._tag).toBe("Failure")
      expect(yield* turnA.totals).toEqual({ settled: 0, reserved: 1.5 })
      expect(yield* parent.totals).toEqual({ settled: 0, reserved: 1.5 })

      yield* turnA.settle(holdA, 1.25)
      expect(yield* turnA.totals).toEqual({ settled: 1.25, reserved: 0 })
      expect(yield* parent.totals).toEqual({ settled: 1.25, reserved: 0 })

      // Parent cap (4) refuses turnB when combined with turnA's 1.25 settled, rolling back turnB's tentative hold.
      const parentCapRefusal = yield* Effect.result(turnB.reserve({ amount: 3, caps: { total: 4 } }))
      expect(parentCapRefusal._tag).toBe("Failure")
      expect(yield* turnB.totals).toEqual({ settled: 0, reserved: 0 })
      expect(yield* parent.totals).toEqual({ settled: 1.25, reserved: 0 })

      const holdB = yield* turnB.reserve({ amount: 2.5, caps: { total: 4 } })
      expect(yield* turnB.totals).toEqual({ settled: 0, reserved: 2.5 })
      expect(yield* parent.totals).toEqual({ settled: 1.25, reserved: 2.5 })
      yield* turnB.release(holdB)
      expect(yield* parent.totals).toEqual({ settled: 1.25, reserved: 0 })
    }))
  })

  test("a failed parent settlement keeps the child hold open for retry, and withSpendCap composes as a Layer wrapper", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const failNextSettle = yield* Ref.make(true)
      const rawParent = yield* makeModelSpendMemory
      const flakyParent = ModelSpend.of({
        ...rawParent,
        settle: (hold, cost) => Effect.flatMap(Ref.getAndSet(failNextSettle, false), (shouldFail) =>
          shouldFail ? Effect.fail(new ModelSpendUnavailable({ message: "parent transient failure" })) : rawParent.settle(hold, cost)),
      })
      const child = yield* makeScopedModelSpend(flakyParent, { total: 5 })
      const hold = yield* child.reserve({ amount: 2, caps: {} })
      expect((yield* Effect.result(child.settle(hold, 1.5)))._tag).toBe("Failure")
      expect(yield* child.totals).toEqual({ settled: 0, reserved: 2 })
      yield* child.settle(hold, 1.5)
      expect(yield* child.totals).toEqual({ settled: 1.5, reserved: 0 })
      expect(yield* rawParent.totals).toEqual({ settled: 1.5, reserved: 0 })

      const wrapped = Context.get(yield* Layer.build(withSpendCap(1)(modelSpendMemory)), ModelSpend)
      yield* wrapped.reserve({ amount: 0.75, caps: {} })
      expect((yield* Effect.result(wrapped.reserve({ amount: 0.5, caps: {} })))._tag).toBe("Failure")
    })))
  })

  test("rolls back child holds and open state when a custom parent ModelSpend dies with a defect", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const rawParent = yield* makeModelSpendMemory
      const failReserve = yield* Ref.make(true)
      const failSettle = yield* Ref.make(true)
      const dyingParent = ModelSpend.of({
        ...rawParent,
        reserve: (req) =>
          Effect.flatMap(Ref.getAndSet(failReserve, false), (dieNow) =>
            dieNow ? Effect.die(new Error("parent reserve boom")) : rawParent.reserve(req)),
        settle: (hold, cost) =>
          Effect.flatMap(Ref.getAndSet(failSettle, false), (dieNow) =>
            dieNow ? Effect.die(new Error("parent settle boom")) : rawParent.settle(hold, cost)),
      })

      const child = yield* makeScopedModelSpend(dyingParent, { total: 2 })
      const reserveExit = yield* Effect.exit(child.reserve({ amount: 1.5, caps: {} }))
      expect(reserveExit._tag).toBe("Failure")
      // Child hold was rolled back cleanly instead of permanently consuming 1.5 of the 2.0 cap:
      expect(yield* child.totals).toEqual({ settled: 0, reserved: 0 })

      const hold = yield* child.reserve({ amount: 1.5, caps: {} })
      expect(yield* child.totals).toEqual({ settled: 0, reserved: 1.5 })
      const settleExit = yield* Effect.exit(child.settle(hold, 1.0))
      expect(settleExit._tag).toBe("Failure")
      // Child settlement rolled back so hold remains open and retryable:
      expect(yield* child.totals).toEqual({ settled: 0, reserved: 1.5 })
      yield* child.settle(hold, 1.0)
      expect(yield* child.totals).toEqual({ settled: 1.0, reserved: 0 })
    }))
  })
})
