import * as ts from "typescript"
import { RuleId } from "../../domain/Brands.js"
import type { IdiomRule, RuleMatch } from "../idiomGate.js"
import { isEffectExport, walk } from "../astWalk.js"

const fileName = (sourceFile: ts.SourceFile): string => sourceFile.fileName.replaceAll("\\", "/")

const isCore = (sourceFile: ts.SourceFile): boolean =>
  /\.(?:entity|entity\.functions|usecase|usecase\.functions)\.ts$/.test(fileName(sourceFile))

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind)

const isExported = (node: ts.Node): boolean => hasModifier(node, ts.SyntaxKind.ExportKeyword)

/** `Effect.run*`, called or passed as a value: every runner of Effect 4 starts with `run`. */
const isEffectRunner = (node: ts.Node): node is ts.PropertyAccessExpression =>
  ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Effect" && node.name.text.startsWith("run")

/** A runner imported by name from `effect/Effect` (`import { runFork } from "effect/Effect"`), aliased or not. */
const isRunnerImport = (node: ts.Node): node is ts.ImportSpecifier =>
  ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text.startsWith("run") &&
  ts.isStringLiteral(node.parent.parent.parent.moduleSpecifier) && node.parent.parent.parent.moduleSpecifier.text === "effect/Effect"

export const noRawPromiseCore: IdiomRule = {
  id: RuleId.make("architecture/no-raw-promise-core"),
  defaultSeverity: "error",
  description: "entity and use-case code is Effect-native; Promise orchestration belongs at adapters",
  fixHint:
    "return and compose Effect values; expose Effect-returning ports and wrap foreign promises in an adapter with Effect.tryPromise",
  check: ({ sourceFile, checker }) => {
    if (!isCore(sourceFile)) return []
    const matches: Array<RuleMatch> = []
    walk(sourceFile, (node) => {
      if (ts.isAwaitExpression(node)) matches.push({ node, message: "await is an adapter concern" })
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node)) &&
        hasModifier(node, ts.SyntaxKind.AsyncKeyword)
      ) {
        matches.push({ node, message: "async functions are banned in the Effect core" })
      }
      if (
        ts.isTypeReferenceNode(node) &&
        ts.isIdentifier(node.typeName) &&
        node.typeName.text === "Promise"
      ) {
        matches.push({ node, message: "Promise types are banned in the Effect core" })
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Promise") {
        matches.push({ node, message: "new Promise is banned in the Effect core" })
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const owner = node.expression.expression
        const method = node.expression.name.text
        if (ts.isIdentifier(owner) && owner.text === "Promise") {
          matches.push({ node, message: `Promise.${method} is banned; use Effect concurrency` })
        }
        if (method === "then" || (method === "catch" && !isEffectExport(checker, node.expression))) {
          matches.push({ node, message: `.${method}() is banned in the Effect core` })
        }
      }
      if (isEffectRunner(node)) matches.push({ node, message: `Effect.${node.name.text} belongs at a runtime edge` })
      if (isRunnerImport(node)) matches.push({ node, message: `Effect.${(node.propertyName ?? node.name).text} belongs at a runtime edge` })
    })
    return matches
  },
}

export const noRuntimeImportsCore: IdiomRule = {
  id: RuleId.make("architecture/no-runtime-imports-core"),
  defaultSeverity: "error",
  description: "the inner core does not import runtimes, providers, UI frameworks, or concrete SDKs",
  fixHint: "move the integration behind a Context.Service port and implement it in a .adapter.ts file",
  check: ({ sourceFile }) => {
    if (!isCore(sourceFile)) return []
    const banned = ["node:", "bun", "@xandreed/providers", "playwright", "@opentui/", "solid-js"]
    return sourceFile.statements.flatMap((statement): ReadonlyArray<RuleMatch> => {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return []
      const specifier = statement.moduleSpecifier.text
      return banned.some((prefix) => specifier === prefix || specifier.startsWith(prefix))
        ? [{ node: statement, message: `runtime import "${specifier}" in the inner core` }]
        : []
    })
  },
}

const isEffectFnCall = (expr: ts.Expression): boolean =>
  ts.isCallExpression(expr) &&
  ((ts.isPropertyAccessExpression(expr.expression) &&
    ts.isIdentifier(expr.expression.expression) &&
    expr.expression.expression.text === "Effect" &&
    (expr.expression.name.text === "fn" || expr.expression.name.text === "fnUntraced")) ||
    isEffectFnCall(expr.expression))

const isBehaviorInitializer = (expr: ts.Expression): boolean =>
  ts.isArrowFunction(expr) || ts.isFunctionExpression(expr) || isEffectFnCall(expr)

export const contractsContainNoBehavior: IdiomRule = {
  id: RuleId.make("architecture/contracts-contain-no-behavior"),
  defaultSeverity: "error",
  description: ".entity.ts files contain schemas and derived types, not behavior",
  fixHint:
    "move exported behavior to the paired .entity.functions.ts file; a use case's main flow belongs in a .usecase.ts file, with its input and output types as entities",
  check: ({ sourceFile }) => {
    if (!/\.entity\.ts$/.test(fileName(sourceFile))) return []
    return sourceFile.statements.flatMap((statement): ReadonlyArray<RuleMatch> => {
      if (ts.isFunctionDeclaration(statement) && isExported(statement)) {
        return [{ node: statement, message: "exported behavior in a schema contract file" }]
      }
      if (ts.isVariableStatement(statement) && isExported(statement)) {
        return statement.declarationList.declarations.flatMap((declaration) =>
          declaration.initializer !== undefined && isBehaviorInitializer(declaration.initializer)
            ? [{ node: declaration, message: "exported behavior in a schema contract file" }]
            : [],
        )
      }
      return []
    })
  },
}

export const contextTagsLiveInPorts: IdiomRule = {
  id: RuleId.make("architecture/context-tags-live-in-ports"),
  defaultSeverity: "error",
  description: "Context.Service contracts live in .port.ts files",
  fixHint: "move the service contract to a .port.ts file; keep implementations in adapters",
  check: ({ sourceFile }) => {
    if (/\.port\.ts$/.test(fileName(sourceFile)) || fileName(sourceFile).includes("/ports/")) return []
    const matches: Array<RuleMatch> = []
    walk(sourceFile, (node) => {
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Context" &&
        // Effect v4 declares contracts with Service; v3's Tag and GenericTag still count.
        (node.name.text === "Service" || node.name.text === "Tag" || node.name.text === "GenericTag")
      ) {
        matches.push({ node, message: `Context.${node.name.text} declared outside a .port.ts file` })
      }
    })
    return matches
  },
}

export const layersLiveAtEdges: IdiomRule = {
  id: RuleId.make("architecture/layers-live-at-edges"),
  defaultSeverity: "error",
  description: "concrete Layers are constructed only by adapters, composition roots, and tests",
  fixHint: "export the concrete Layer from a .adapter.ts file and provide it where the program is composed (another layer, the host's program or a main.ts)",
  check: ({ sourceFile }) => {
    if (!isCore(sourceFile)) return []
    const matches: Array<RuleMatch> = []
    walk(sourceFile, (node) => {
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Layer" &&
        node.name.text !== "isLayer"
      ) {
        matches.push({ node, message: `Layer.${node.name.text} constructed inside the Effect core` })
      }
    })
    return matches
  },
}

/** The file names that state a role: the four core roles and their
 *  functions files, ports, adapters, conformance kits, the public surface,
 *  an entry point, and test code (tests, benches, `testing` modules). */
const ROLE = /(?:\.(?:entity|entity\.functions|usecase|usecase\.functions|port|adapter|conformance|testing)\.ts|\.test\.tsx?|\.bench\.ts|\/(?:index|main|testing)\.ts)$/

export const roleSuffixRequired: IdiomRule = {
  id: RuleId.make("architecture/role-suffix-required"),
  defaultSeverity: "error",
  description: "every source file states its role in its name",
  fixHint:
    "name the file for what it holds: `x.entity.ts` + `x.entity.functions.ts`, `x.usecase.ts` + `x.usecase.functions.ts`, `x.port.ts`, `x.adapter.ts`, `x.conformance.ts`, `index.ts`, `main.ts`, or test code (`x.test.ts`, `testing.ts`, `x.testing.ts`)",
  check: ({ sourceFile }) =>
    ROLE.test(fileName(sourceFile))
      ? []
      : [{ node: sourceFile, message: `\`${fileName(sourceFile).split("/").pop() ?? ""}\` has no role suffix` }],
}

export const effectArchitectureRules: ReadonlyArray<IdiomRule> = [
  noRawPromiseCore,
  noRuntimeImportsCore,
  contractsContainNoBehavior,
  contextTagsLiveInPorts,
  layersLiveAtEdges,
  roleSuffixRequired,
]
