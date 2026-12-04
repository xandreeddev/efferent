import { Effect, Exit, Option } from "effect"
import type { Context, Scope } from "effect"
import { JOURNAL_FORMAT, Owner, Seq, SessionId } from "@xandreed/core"
import type { ConformanceCheck, ConformanceFailure, JournalStorage, SessionHeader } from "@xandreed/core"
import { expect, show, unexpected } from "../conformance.entity.functions.js"
import { SESSION_PAGE } from "./session-index.entity.js"
import type { SessionCursor, SessionPage } from "./session-index.entity.js"
import type { SessionIndex } from "./session-index.port.js"

type StorageShape = Context.Service.Shape<typeof JournalStorage>
type IndexShape = Context.Service.Shape<typeof SessionIndex>

/**
 * A store as the kit opens it: its `JournalStorage` and its `SessionIndex` over one fresh, empty store per check,
 * released with its scope.
 *
 * @public
 */
export interface SessionIndexSubject {
  readonly open: Effect.Effect<{ readonly storage: StorageShape; readonly index: IndexShape }, never, Scope.Scope>
}

const ana = Owner.make("kit-ana")
const bruno = Owner.make("kit-bruno")
const helper = Owner.make("plugin.helper")
const nobody = Owner.make("kit-nobody")

/** A session made in the store as a host's `Sessions.create` makes one, created at `createdAt`. */
const made = (storage: StorageShape, id: string, owner: Owner, createdAt: number, extra: { readonly parent?: SessionId; readonly branchOf?: SessionId } = {}) => Effect.as(
  storage.create({
    id: SessionId.make(id),
    owner,
    createdAt,
    format: JOURNAL_FORMAT,
    ...(extra.parent === undefined ? {} : { parent: extra.parent }),
    ...(extra.branchOf === undefined ? {} : { branch: { of: extra.branchOf, through: Seq.make(0) } }),
  } satisfies SessionHeader),
  id,
)
const ids = (page: SessionPage) => page.sessions.map((header) => header.id)
const cursor = (page: SessionPage) => Option.match(page.next, { onNone: () => "none", onSome: (next) => `${next.createdAt} ${next.id}` })

const checks: ReadonlyArray<readonly [string, string, (subject: { readonly storage: StorageShape; readonly index: IndexShape }) => Effect.Effect<void, ConformanceFailure>]> = [
  ["alone", "an owner's sessions are listed alone, each header as stored, and an owner with none lists none", ({ storage, index }) => Effect.gen(function* () {
    yield* made(storage, "kit-mine", ana, 10)
    yield* made(storage, "kit-other", bruno, 20)
    yield* made(storage, "kit-also", ana, 30)
    const page = yield* index.owned(ana, { limit: 10 })
    const headers = page.sessions.map((header) => `${header.id} ${header.owner} ${header.createdAt}`)
    yield* expect("alone", show(headers) === show([`kit-mine ${ana} 10`, `kit-also ${ana} 30`]) && Option.isNone(page.next),
      `the first owner's sessions were listed as ${show(headers)} with the next page after ${cursor(page)}`)
    const none = yield* index.owned(nobody)
    yield* expect("alone", none.sessions.length === 0 && Option.isNone(none.next), `an owner with no session listed ${show(ids(none))} with the next page after ${cursor(none)}`)
  }).pipe(unexpected("alone"))],
  ["order", "an owner's sessions are listed by when each was created, then by id in code points", ({ storage, index }) => Effect.gen(function* () {
    yield* made(storage, "kit-late", ana, 30)
    yield* made(storage, "kit-first", ana, 10)
    // Two made at one time: by their ids' code points, U+E000 before U+10000, which code units order the other way.
    yield* made(storage, "kit-\u{10000}", ana, 20)
    yield* made(storage, "kit-\u{E000}", ana, 20)
    const page = yield* index.owned(ana, { limit: 10 })
    yield* expect("order", show(ids(page)) === show(["kit-first", "kit-\u{E000}", "kit-\u{10000}", "kit-late"]), `the owner's sessions were listed as ${show(ids(page))}`)
  }).pipe(unexpected("order"))],
  ["paged", "pages of a limit list every session of the owner once, each after the cursor of the one before, and the last says none follows", ({ storage, index }) => Effect.gen(function* () {
    for (const at of [1, 2, 3, 4, 5]) yield* made(storage, `kit-${at}`, ana, at * 10)
    yield* made(storage, "kit-theirs", bruno, 25)
    const first = yield* index.owned(ana, { limit: 2 })
    // A session made between two pages, after the cursor: found on a later page. One made before it is not.
    yield* made(storage, "kit-between", ana, 35)
    yield* made(storage, "kit-behind", ana, 5)
    const second = yield* index.owned(ana, { limit: 2, ...Option.match(first.next, { onNone: () => ({}), onSome: (after) => ({ after }) }) })
    const third = yield* index.owned(ana, { limit: 2, ...Option.match(second.next, { onNone: () => ({}), onSome: (after) => ({ after }) }) })
    const pages = [first, second, third].map((page) => `${show(ids(page))} then ${cursor(page)}`)
    yield* expect("paged", show(pages) === show([`${show(["kit-1", "kit-2"])} then 20 kit-2`, `${show(["kit-3", "kit-between"])} then 35 kit-between`, `${show(["kit-4", "kit-5"])} then none`]),
      `pages of two were ${show(pages)}`)
  }).pipe(unexpected("paged"))],
  ["ties", "sessions made at one time are paged by id: a page that ends inside them starts the next after its last id, never after its time", ({ storage, index }) => Effect.gen(function* () {
    for (const id of ["kit-t3", "kit-t1", "kit-\u{10000}", "kit-t2", "kit-\u{E000}"]) yield* made(storage, id, ana, 7)
    const pages: Array<string> = []
    let after = Option.none<SessionCursor>()
    for (let read = 0; read < 6; read++) {
      const page = yield* index.owned(ana, { limit: 2, ...Option.match(after, { onNone: () => ({}), onSome: (cursor) => ({ after: cursor }) }) })
      pages.push(`${show(ids(page))} then ${cursor(page)}`)
      after = page.next
      if (Option.isNone(after)) break
    }
    const expected = [`${show(["kit-t1", "kit-t2"])} then 7 kit-t2`, `${show(["kit-t3", "kit-\u{E000}"])} then 7 kit-\u{E000}`, `${show(["kit-\u{10000}"])} then none`]
    yield* expect("ties", show(pages) === show(expected), `pages of two of five sessions made at one time were ${show(pages)}`)
  }).pipe(unexpected("ties"))],
  ["limit", "a limit that is no whole number of 1 to 500 is a defect of the call", ({ storage, index }) => Effect.gen(function* () {
    yield* made(storage, "kit-one", ana, 1)
    for (const limit of [0, 1.5, 501]) {
      const exit = yield* Effect.exit(index.owned(ana, { limit }))
      yield* expect("limit", Exit.isFailure(exit) && Exit.hasDies(exit), `a page of the limit ${limit} gave ${show(exit)}, not a defect`)
    }
  }).pipe(unexpected("limit"))],
  ["default", "a page asked for with no limit holds 100 sessions at most, and says where the next starts", ({ storage, index }) => Effect.gen(function* () {
    for (let at = 1; at <= SESSION_PAGE + 1; at++) yield* made(storage, `kit-${String(at).padStart(3, "0")}`, ana, at)
    const page = yield* index.owned(ana)
    yield* expect("default", page.sessions.length === SESSION_PAGE && cursor(page) === `${SESSION_PAGE} kit-${String(SESSION_PAGE).padStart(3, "0")}`,
      `a page with no limit held ${page.sessions.length} sessions with the next page after ${cursor(page)}`)
  }).pipe(unexpected("default"))],
  ["children", "a session's direct children are listed alone whatever owner each bears, never branches or grandchildren, and a parent with none lists none", ({ storage, index }) => Effect.gen(function* () {
    const root = SessionId.make("kit-root")
    const other = SessionId.make("kit-other-root")
    yield* made(storage, root, ana, 5)
    yield* made(storage, other, ana, 6)
    yield* made(storage, "kit-child-same", ana, 10, { parent: root })
    yield* made(storage, "kit-child-plugin", helper, 20, { parent: root })
    yield* made(storage, "kit-child-other-owner", bruno, 30, { parent: root })
    yield* made(storage, "kit-grandchild", helper, 40, { parent: SessionId.make("kit-child-plugin") })
    yield* made(storage, "kit-branch", ana, 50, { branchOf: root })
    yield* made(storage, "kit-sibling", helper, 15, { parent: other })
    const page = yield* index.children(root, { limit: 10 })
    const headers = page.sessions.map((header) => `${header.id} ${header.owner} ${header.parent ?? "-"} ${header.createdAt}`)
    yield* expect("children",
      show(headers) === show([`kit-child-same ${ana} ${root} 10`, `kit-child-plugin ${helper} ${root} 20`, `kit-child-other-owner ${bruno} ${root} 30`]) && Option.isNone(page.next),
      `the parent's children were listed as ${show(headers)} with the next page after ${cursor(page)}`)
    const none = yield* index.children(SessionId.make("kit-no-such-parent"))
    yield* expect("children", none.sessions.length === 0 && Option.isNone(none.next), `a parent with no children listed ${show(ids(none))} with the next page after ${cursor(none)}`)
  }).pipe(unexpected("children"))],
  ["children-paged", "a session's children are paged in creation and code-point order, default to 100, and refuse an invalid limit as a defect", ({ storage, index }) => Effect.gen(function* () {
    const root = SessionId.make("kit-parent")
    yield* made(storage, "kit-c-late", helper, 30, { parent: root })
    yield* made(storage, "kit-c-\u{10000}", helper, 20, { parent: root })
    yield* made(storage, "kit-c-\u{E000}", ana, 20, { parent: root })
    yield* made(storage, "kit-c-first", helper, 10, { parent: root })
    const first = yield* index.children(root, { limit: 2 })
    const second = yield* index.children(root, { limit: 2, ...Option.match(first.next, { onNone: () => ({}), onSome: (after) => ({ after }) }) })
    const pages = [first, second].map((page) => `${show(ids(page))} then ${cursor(page)}`)
    yield* expect("children-paged",
      show(pages) === show([`${show(["kit-c-first", "kit-c-\u{E000}"])} then 20 kit-c-\u{E000}`, `${show(["kit-c-\u{10000}", "kit-c-late"])} then none`]),
      `pages of two children were ${show(pages)}`)
    for (const limit of [0, 1.5, 501]) {
      const exit = yield* Effect.exit(index.children(root, { limit }))
      yield* expect("children-paged", Exit.isFailure(exit) && Exit.hasDies(exit), `a children page of limit ${limit} gave ${show(exit)}, not a defect`)
    }
  }).pipe(unexpected("children-paged"))],
]

/**
 * The `SessionIndex` contract as checks (ADRs 0049 and 0051), each on a fresh, empty store: an owner's sessions are
 * listed alone, each header as stored, and an owner with none lists none (`alone`); by when each was created, then by
 * id in code points, U+E000 before U+10000 (`order`); pages of a limit list every session of the owner once, each after
 * the cursor of the one before, a session made after a page's cursor found later and one made before it not, and the
 * last page says none follows (`paged`); sessions made at one time paged by id in code points, a page that ends inside
 * them starting the next after its last id (`ties`); a limit that is no whole number of 1 to 500 is a defect (`limit`);
 * a page with no limit holds `SESSION_PAGE` (100) at most, with its cursor (`default`); a session's direct children are
 * listed alone whatever owner each bears, never branches or grandchildren (`children`), and paged in creation and
 * code-point order under the same limit rule (`children-paged`).
 *
 * @public
 */
export const sessionIndexConformance = (subject: SessionIndexSubject): ReadonlyArray<ConformanceCheck> =>
  checks.map(([id, name, run]) => ({ id, name, run: Effect.scoped(Effect.flatMap(subject.open, run)) }))
