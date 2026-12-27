import { Effect, Match, Option, Result, Schema } from "effect"
import { Toolkit } from "effect/ai"
import { defineTool } from "@xandreed/sdk"
import { Checkout } from "./checkout.port.js"
import type { CheckoutError } from "./checkout.port.js"
import { CurrentReviewed } from "./current-reviewed.port.js"
import { shownPath } from "./diff.entity.functions.js"
import { CLAIM_LIMIT, EVIDENCE_LIMIT, FindingKind, LineNumber, QUOTE_LIMIT, REASON_LIMIT, Severity, VerdictOutcome } from "./finding.entity.js"
import { Findings } from "./findings.port.js"
import type { Reviewed } from "./review-tools.entity.js"
import { DIFF_PAGE, GLOB_LIMIT, LIST_FILES, LIST_LIMIT, PAGE_CHARS, PATTERN_LIMIT, READ_DIFF, READ_FILE_BYTES, READ_LINES, READ_LINES_LIMIT, REPORT_FINDING, SEARCH_CODE, SEARCH_LIMIT, SEARCH_LINE_SHOWN, VERDICT } from "./review-tools.entity.js"
import { checkedReport, diffPage, GIT_FAILED, globRefusal, judgedText, keptReport, keptVerdict, linesPage, listText, NOT_CHECKING_NOW, NOT_FINDING_NOW, NOT_READ_BECAUSE, patternRefusal, recordedText, REGEX_REFUSED, SEARCH_TOO_BIG, SEARCH_TOO_LONG, searchText, tooLarge, treePath } from "./review-tools.entity.functions.js"

/** A git command of a tool's that failed: logged whole for the host, and answered in fixed words, never git's. */
const gitFailed = (error: CheckoutError) => Effect.logWarning("a review tool's git command failed", error).pipe(Effect.andThen(Effect.fail(GIT_FAILED)))

const logGitFailed = (error: CheckoutError) => Effect.logWarning("a review tool's git command failed", error)

const PATH = "A file's path from the repository's root, with / between folders, such as src/index.ts."

const READ_LINES_DESCRIPTION = `Read lines of a file as it is at the commit under review, numbered. Returns at most ${READ_LINES_LIMIT} lines from \`from\` (fewer when they hold more than ${PAGE_CHARS} characters), the file's number of lines, and the call that reads on. Only files of at most ${READ_FILE_BYTES} bytes are read: not a folder, a symbolic link, a submodule or a binary file. To see what the pull request changed in a file, use ${READ_DIFF}.`

const ReadLinesParameters = Schema.Struct({
  path: Schema.String.annotate({ description: PATH }),
  from: Schema.optionalKey(LineNumber.annotate({ description: "The first line to read, from 1. Left out, 1." })),
  count: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: READ_LINES_LIMIT })).annotate({ description: `How many lines to read, at most ${READ_LINES_LIMIT}. Left out, ${READ_LINES_LIMIT}.` })),
})

const SEARCH_CODE_DESCRIPTION = `Search the tracked files at the commit under review for a text. Returns each line that holds it as path:line: text, at most ${SEARCH_LIMIT} lines of at most ${SEARCH_LINE_SHOWN} characters, and how many more there are. The pattern is read as it is written; set regex to true to read it as an extended regular expression. Give path to search one file or folder. Use ${READ_LINES} to read around a line it finds.`

const SearchCodeParameters = Schema.Struct({
  pattern: Schema.String.annotate({ description: `The text to find, at most ${PATTERN_LIMIT} characters, such as a function's name.` }),
  regex: Schema.optionalKey(Schema.Boolean.annotate({ description: "True to read the pattern as an extended regular expression. Left out, false." })),
  path: Schema.optionalKey(Schema.String.annotate({ description: "A file or folder to search in, such as src. Left out, every tracked file." })),
})

const LIST_FILES_DESCRIPTION = `List the tracked files at the commit under review whose paths match a glob. Returns at most ${LIST_LIMIT} paths, in order, and how many more match. In a glob, * matches any characters but /, ** any characters, and ? one character but /: src/**/*.ts lists the TypeScript files under src.`

const ListFilesParameters = Schema.Struct({
  glob: Schema.String.annotate({ description: `The glob, at most ${GLOB_LIMIT} characters, such as src/**/*.ts.` }),
})

const READ_DIFF_DESCRIPTION = `Read what the pull request changes in one file, written as the diff you were given is: each line with its number in the new file and + for an added line, a removed line with - and no number. Returns one page of at most ${DIFF_PAGE} lines (fewer when they hold more than ${PAGE_CHARS} characters) and the call that reads the next. Every changed file can be read, those left out of the diff you were given included.`

const ReadDiffParameters = Schema.Struct({
  path: Schema.String.annotate({ description: `${PATH} The pull request must change it.` }),
  page: Schema.optionalKey(LineNumber.annotate({ description: "The page to read, from 1. Left out, 1." })),
})

const REPORT_FINDING_DESCRIPTION = "Report one problem the pull request brings in on lines it changes: a bug, a security problem, or a broken rule of the repository's. Give the file and its lines as they are at the commit under review, and quote those lines as the evidence. Returns the finding's number. Report each problem once."

const ReportFindingParameters = Schema.Struct({
  path: Schema.String.annotate({ description: PATH }),
  line: LineNumber.annotate({ description: "The first line of the problem, numbered as at the commit under review." }),
  endLine: Schema.optionalKey(LineNumber.annotate({ description: "The last line, when the problem spans more than one. Left out, line." })),
  kind: FindingKind.annotate({ description: "bug, security or rule (a rule the repository's instructions state)." }),
  severity: Severity.annotate({ description: "high, medium or low: how much harm the problem does if it is merged." }),
  claim: Schema.String.check(Schema.isMinLength(1)).annotate({ description: `What is wrong and what it causes, in one to three sentences; past ${CLAIM_LIMIT} characters it is cut.` }),
  evidence: Schema.String.annotate({ description: `The lines the claim rests on, quoted exactly from the file; past ${EVIDENCE_LIMIT} characters only the first whole lines are kept.` }),
})

const VERDICT_DESCRIPTION = `Give your verdict on the finding you were asked to check, once, after reading the lines you need. Only when you check a finding; to report a problem, use ${REPORT_FINDING}.`

const VerdictParameters = Schema.Struct({
  outcome: VerdictOutcome.annotate({ description: "confirmed: the problem is real and the pull request brings it in; refuted: it is not; unsure: you cannot tell from what you read." }),
  reason: Schema.String.check(Schema.isMinLength(1)).annotate({ description: `Why, in one to three sentences; past ${REASON_LIMIT} characters it is cut.` }),
  quote: Schema.String.annotate({ description: `The lines of the file the finding cites that your verdict rests on, quoted exactly as they are at the commit under review, without line numbers; past ${QUOTE_LIMIT} characters only the first whole lines are kept.` }),
})

/** Zero-layer Freer `readLines` tool (`risk: "read"`) over `CurrentReviewed` and `Checkout`. */
export const readLinesTool = defineTool(READ_LINES, {
  description: READ_LINES_DESCRIPTION,
  parameters: ReadLinesParameters,
  success: Schema.String,
  failure: Schema.String,
  risk: "read",
  execute: function* ({ path, from, count }, ctx) {
    const { repo, at } = yield* ctx.port(CurrentReviewed, Effect.succeed)
    const tracked = yield* ctx.fromResult(treePath(path))
    const entryRes = yield* ctx.portResult(Checkout, (checkout) => checkout.entry(repo, at, tracked))
    if (Result.isFailure(entryRes)) {
      yield* ctx.effect(logGitFailed(entryRes.failure), "review_tools.git_failed")
      return yield* ctx.fail(GIT_FAILED)
    }
    const shown = shownPath(tracked)
    const blob = yield* ctx.fromResult(
      Match.valueTags(entryRes.success, {
        File: ({ blob, bytes }) => (bytes > READ_FILE_BYTES ? Result.fail(tooLarge(tracked, bytes)) : Result.succeed(blob)),
        Link: () => Result.fail(NOT_READ_BECAUSE.Link(shown)),
        Submodule: () => Result.fail(NOT_READ_BECAUSE.Submodule(shown)),
        Folder: () => Result.fail(NOT_READ_BECAUSE.Folder(shown)),
        Missing: () => Result.fail(NOT_READ_BECAUSE.Missing(shown)),
      }),
    )
    const blobRes = yield* ctx.portResult(Checkout, (checkout) => checkout.blob(repo, blob))
    if (Result.isFailure(blobRes)) {
      yield* ctx.effect(logGitFailed(blobRes.failure), "review_tools.git_failed")
      return yield* ctx.fail(GIT_FAILED)
    }
    return yield* ctx.fromResult(linesPage(tracked, blobRes.success, from ?? 1, count ?? READ_LINES_LIMIT))
  },
})

/** Zero-layer Freer `searchCode` tool (`risk: "read"`) over `CurrentReviewed` and `Checkout`. */
export const searchCodeTool = defineTool(SEARCH_CODE, {
  description: SEARCH_CODE_DESCRIPTION,
  parameters: SearchCodeParameters,
  success: Schema.String,
  failure: Schema.String,
  risk: "read",
  execute: function* ({ pattern, regex, path }, ctx) {
    const { repo, at } = yield* ctx.port(CurrentReviewed, Effect.succeed)
    yield* ctx.fromResult(patternRefusal(pattern))
    const within = path === undefined ? Option.none<string>() : Option.some(yield* ctx.fromResult(treePath(path)))
    const maxPerFile = SEARCH_LIMIT + 1
    const grepRes = yield* ctx.portResult(Checkout, (checkout) =>
      checkout.grep(repo, at, { pattern, regex: regex ?? false, path: within, maxPerFile }),
    )
    if (Result.isFailure(grepRes)) {
      const failure = Match.valueTags(grepRes.failure, {
        PatternRefused: () => ({ text: REGEX_REFUSED, log: Option.none<CheckoutError>() }),
        OutputCut: () => ({ text: SEARCH_TOO_BIG, log: Option.none<CheckoutError>() }),
        CommandFailed: (error) =>
          error.reason === "timed-out"
            ? { text: SEARCH_TOO_LONG, log: Option.none<CheckoutError>() }
            : { text: GIT_FAILED, log: Option.some<CheckoutError>(error) },
        CommitMissing: (error) => ({ text: GIT_FAILED, log: Option.some<CheckoutError>(error) }),
      })
      if (Option.isSome(failure.log)) {
        yield* ctx.effect(logGitFailed(failure.log.value), "review_tools.git_failed")
      }
      return yield* ctx.fail(failure.text)
    }
    const hits = grepRes.success
    const perFile = new Map<string, number>()
    for (const hit of hits) perFile.set(hit.path, (perFile.get(hit.path) ?? 0) + 1)
    return searchText(pattern, Option.getOrNull(within), hits, [...perFile.values()].some((count) => count >= maxPerFile))
  },
})

/** Zero-layer Freer `listFiles` tool (`risk: "read"`) over `CurrentReviewed` and `Checkout`. */
export const listFilesTool = defineTool(LIST_FILES, {
  description: LIST_FILES_DESCRIPTION,
  parameters: ListFilesParameters,
  success: Schema.String,
  failure: Schema.String,
  risk: "read",
  execute: function* ({ glob }, ctx) {
    const { repo, at } = yield* ctx.port(CurrentReviewed, Effect.succeed)
    yield* ctx.fromResult(globRefusal(glob))
    const filesRes = yield* ctx.portResult(Checkout, (checkout) => checkout.files(repo, at))
    if (Result.isFailure(filesRes)) {
      yield* ctx.effect(logGitFailed(filesRes.failure), "review_tools.git_failed")
      return yield* ctx.fail(GIT_FAILED)
    }
    return listText(glob, filesRes.success)
  },
})

/** Zero-layer Freer `readDiff` tool (`risk: "read"`) over `CurrentReviewed`. */
export const readDiffTool = defineTool(READ_DIFF, {
  description: READ_DIFF_DESCRIPTION,
  parameters: ReadDiffParameters,
  success: Schema.String,
  failure: Schema.String,
  risk: "read",
  execute: function* ({ path, page }, ctx) {
    const reviewed = yield* ctx.port(CurrentReviewed, Effect.succeed)
    return yield* ctx.fromResult(diffPage(reviewed.files, path, page ?? 1))
  },
})

/** Zero-layer Freer `reportFinding` tool (`risk: "write"`) over `CurrentReviewed` and `Findings`. */
export const reportFindingTool = defineTool(REPORT_FINDING, {
  description: REPORT_FINDING_DESCRIPTION,
  parameters: ReportFindingParameters,
  success: Schema.String,
  failure: Schema.String,
  risk: "write",
  execute: function* (report, ctx) {
    const reviewed = yield* ctx.port(CurrentReviewed, Effect.succeed)
    const turn = yield* ctx.fromResult(
      Match.valueTags(reviewed.stage, {
        Find: ({ turn }) => Result.succeed(turn),
        Verify: () => Result.fail(NOT_FINDING_NOW),
      }),
    )
    const checked = yield* ctx.fromResult(checkedReport(keptReport(report), reviewed.files))
    const number = yield* ctx.port(Findings, (findings) => findings.record(reviewed.run, turn, checked))
    return recordedText(number)
  },
})

/** Zero-layer Freer `verdict` tool (`risk: "write"`) over `CurrentReviewed` and `Findings`. */
export const verdictTool = defineTool(VERDICT, {
  description: VERDICT_DESCRIPTION,
  parameters: VerdictParameters,
  success: Schema.String,
  failure: Schema.String,
  risk: "write",
  execute: function* (report, ctx) {
    const reviewed = yield* ctx.port(CurrentReviewed, Effect.succeed)
    const check = yield* ctx.fromResult(
      Match.valueTags(reviewed.stage, {
        Find: () => Result.fail(NOT_CHECKING_NOW),
        Verify: ({ check }) => Result.succeed(check),
      }),
    )
    const kept = yield* ctx.port(Findings, (findings) => findings.judge(reviewed.run, check, keptVerdict(report)))
    return judgedText(kept)
  },
})

/** All six review tools as portable zero-layer `DefinedFreerTool`s in canonical wire order. */
export const freerReviewTools = [
  readLinesTool,
  searchCodeTool,
  listFilesTool,
  readDiffTool,
  reportFindingTool,
  verdictTool,
] as const

/** The tool that reads numbered lines of a file at the commit under review. */
export const ReadLines = readLinesTool.tool

/** The tool that searches the tracked files at the commit under review. */
export const SearchCode = searchCodeTool.tool

/** The tool that lists the tracked files at the commit under review that a glob matches. */
export const ListFiles = listFilesTool.tool

/** The tool that reads what the pull request changes in one file. */
export const ReadDiff = readDiffTool.tool

/** The tool the model reports a finding with. */
export const ReportFinding = reportFindingTool.tool

/** The tool the model gives its verdict on a finding with, when it checks one. */
export const Verdict = verdictTool.tool

/**
 * The review's tools: a host offers them to the model and runs the calls with `reviewToolHandlers`. Every stage is
 * offered all of them, so the tools' declarations stay with the prompt's cached prefix.
 */
export const reviewTools = Toolkit.make(ReadLines, SearchCode, ListFiles, ReadDiff, ReportFinding, Verdict)

/**
 * What the tools do, over the clone's objects at the commit under review (`Checkout`; never a folder on disk) and the
 * review's `Findings`. A path that leaves the repository, a folder, a link, a submodule, a binary or missing file, a
 * page past the end, a pattern git refuses, a search too long or too big: each a failed result in words that name
 * what to do. A git command that fails otherwise is logged whole and answered in fixed words (`GIT_FAILED`), never
 * git's own, which may name a host path.
 */
export const reviewToolHandlers = (reviewed: Reviewed) => reviewTools.toLayer(Effect.gen(function* () {
  const checkout = yield* Checkout
  const findings = yield* Findings
  const { repo, at } = reviewed
  return reviewTools.of({
    readLines: Effect.fn("review_tools.read_lines")(function* ({ path, from, count }) {
      const tracked = yield* Effect.fromResult(treePath(path))
      const entry = yield* checkout.entry(repo, at, tracked).pipe(Effect.catch(gitFailed))
      const shown = shownPath(tracked)
      return yield* Match.valueTags(entry, {
        // The size first: a file over READ_FILE_BYTES is refused before a byte of it is read.
        File: ({ blob, bytes }) => bytes > READ_FILE_BYTES
          ? Effect.fail(tooLarge(tracked, bytes))
          : Effect.flatMap(Effect.catch(checkout.blob(repo, blob), gitFailed), (text) => Effect.fromResult(linesPage(tracked, text, from ?? 1, count ?? READ_LINES_LIMIT))),
        Link: () => Effect.fail(NOT_READ_BECAUSE.Link(shown)),
        Submodule: () => Effect.fail(NOT_READ_BECAUSE.Submodule(shown)),
        Folder: () => Effect.fail(NOT_READ_BECAUSE.Folder(shown)),
        Missing: () => Effect.fail(NOT_READ_BECAUSE.Missing(shown)),
      })
    }),
    searchCode: Effect.fn("review_tools.search_code")(function* ({ pattern, regex, path }) {
      yield* Effect.fromResult(patternRefusal(pattern))
      const within = path === undefined ? Option.none<string>() : Option.some(yield* Effect.fromResult(treePath(path)))
      // A file's lines are read up to one past the most shown, so a file that holds more says the counts are at least those.
      const maxPerFile = SEARCH_LIMIT + 1
      const hits = yield* checkout.grep(repo, at, { pattern, regex: regex ?? false, path: within, maxPerFile }).pipe(
        Effect.catchTags({
          PatternRefused: () => Effect.fail(REGEX_REFUSED),
          OutputCut: () => Effect.fail(SEARCH_TOO_BIG),
          CommandFailed: (error) => (error.reason === "timed-out" ? Effect.fail(SEARCH_TOO_LONG) : gitFailed(error)),
          CommitMissing: gitFailed,
        }),
      )
      const perFile = new Map<string, number>()
      for (const hit of hits) perFile.set(hit.path, (perFile.get(hit.path) ?? 0) + 1)
      return searchText(pattern, Option.getOrNull(within), hits, [...perFile.values()].some((count) => count >= maxPerFile))
    }),
    listFiles: Effect.fn("review_tools.list_files")(function* ({ glob }) {
      yield* Effect.fromResult(globRefusal(glob))
      return listText(glob, yield* checkout.files(repo, at).pipe(Effect.catch(gitFailed)))
    }),
    readDiff: ({ path, page }) => Effect.fromResult(diffPage(reviewed.files, path, page ?? 1)),
    reportFinding: (report) => Match.valueTags(reviewed.stage, {
      Find: ({ turn }) => Effect.flatMap(Effect.fromResult(checkedReport(keptReport(report), reviewed.files)), (checked) => Effect.map(findings.record(reviewed.run, turn, checked), recordedText)),
      Verify: () => Effect.fail(NOT_FINDING_NOW),
    }),
    verdict: (report) => Match.valueTags(reviewed.stage, {
      Find: () => Effect.fail(NOT_CHECKING_NOW),
      Verify: ({ check }) => Effect.map(findings.judge(reviewed.run, check, keptVerdict(report)), judgedText),
    }),
  })
}))
