import { relative } from 'node:path'
import type { RuleTester } from 'oxlint/plugins-dev'
import { type InternalTerm, internalTerm } from './model-text-terms.ts'

type Rule = Parameters<RuleTester['run']>[1]
type Visitor = ReturnType<Extract<Rule, { createOnce: unknown }>['createOnce']>
type NodeOf<K extends keyof Visitor> = Parameters<NonNullable<Visitor[K]>>[0]
type Call = NodeOf<'CallExpression'>
type Construction = NodeOf<'NewExpression'>
type Import = NodeOf<'ImportDeclaration'>

const WAIT_MODULE = 'tests/wait.ts'
const TIMER_MODULES = new Set(['node:timers/promises', 'timers/promises'])
const EFFECT_MODULES = new Set(['effect', 'effect/Effect'])
const FS_MODULES = new Set(['node:fs', 'fs', 'node:fs/promises', 'fs/promises'])
const FS_READ_FUNCTIONS = new Set(['readFile', 'readFileSync'])
const FUNCTION_OR_CLASS = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'ClassDeclaration',
  'ClassExpression',
])
const DIRECTIVE = /^\s*(?:oxlint|eslint)-(?:disable|enable)/
const SELECT_CHANGES = /\bSELECT\s+changes\s*\(\)/i
const QUERY_LANGUAGE =
  /^\s*(?:SELECT\b[\s\S]*\bFROM\b|INSERT\s+(?:OR\s+\w+\s+)?INTO\b|UPDATE\s+\w+\s+SET\b|DELETE\s+FROM\b|CREATE\s+(?:TABLE|INDEX|UNIQUE\s+INDEX|TRIGGER)\b|PRAGMA\s+\w+|(?:BEGIN(?:\s+(?:EXCLUSIVE|IMMEDIATE))?|COMMIT|ROLLBACK(?:\s+TO\s+SAVEPOINT\s+\w+)?|(?:RELEASE\s+)?SAVEPOINT\s+\w+)\s*$|query\()/
const PROSE = /\S\s+\S/
const MESSAGE_LABEL = /^dev\/[a-z0-9-]+$/
const WORDS = /[A-Za-z]{2}/
const CONSTANT_SHAPES = new Set(['ObjectExpression', 'TSAsExpression', 'TSSatisfiesExpression'])
const GIT_DISCOVERY_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
] as const
const GIT_DISCOVERY_ENV_SET = new Set<string>(GIT_DISCOVERY_ENV_VARS)
const FILE_START = { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } }

const importedName = (specifier: Import['specifiers'][number]): string | undefined => {
  if (specifier.type !== 'ImportSpecifier') return undefined
  const { imported } = specifier
  return imported.type === 'Identifier' ? imported.name : imported.value
}

const objectPath = (object: Call['callee']): string[] | undefined => {
  if (object.type === 'Identifier') return [object.name]
  if (
    object.type === 'MemberExpression' &&
    !object.computed &&
    object.object.type === 'Identifier' &&
    object.property.type === 'Identifier'
  )
    return [object.object.name, object.property.name]
  return undefined
}

const memberOf = (callee: Call['callee']): { object: string[]; property: string } | undefined => {
  if (callee.type !== 'MemberExpression' || callee.computed) return undefined
  if (callee.property.type !== 'Identifier') return undefined
  const object = objectPath(callee.object)
  return object && { object, property: callee.property.name }
}

const callsName = (node: unknown, name: string): boolean =>
  typeof node === 'object' &&
  node !== null &&
  'type' in node &&
  node.type === 'CallExpression' &&
  'callee' in node &&
  typeof node.callee === 'object' &&
  node.callee !== null &&
  'type' in node.callee &&
  node.callee.type === 'Identifier' &&
  'name' in node.callee &&
  node.callee.name === name

const onlyCalls = (callback: Call['arguments'][number] | undefined, name: string): boolean => {
  if (callback === undefined) return false
  if (callback.type === 'Identifier') return callback.name === name
  if (callback.type !== 'ArrowFunctionExpression' && callback.type !== 'FunctionExpression')
    return false
  const { body } = callback
  if (body === null) return false
  if (body.type !== 'BlockStatement') return callsName(body, name)
  const [statement, ...rest] = body.body
  return rest.length === 0 && statement?.type === 'ExpressionStatement'
    ? callsName(statement.expression, name)
    : false
}

const resolvesOnTimer = (node: Construction): boolean => {
  if (node.callee.type !== 'Identifier' || node.callee.name !== 'Promise') return false
  const [executor] = node.arguments
  if (executor?.type !== 'ArrowFunctionExpression' && executor?.type !== 'FunctionExpression')
    return false
  const [resolve] = executor.params
  if (resolve?.type !== 'Identifier' || executor.body === null) return false
  const calls =
    executor.body.type === 'BlockStatement'
      ? executor.body.body.flatMap(statement =>
          statement.type === 'ExpressionStatement' ? [statement.expression] : []
        )
      : [executor.body]
  return calls.some(
    call =>
      call.type === 'CallExpression' &&
      callsName(call, 'setTimeout') &&
      onlyCalls(call.arguments[0], resolve.name)
  )
}

const written = (template: NodeOf<'TemplateLiteral'>): string =>
  template.quasis.map(quasi => quasi.value.cooked ?? '').join('…')

type Node = NonNullable<NodeOf<'Identifier'>['parent']>

const parentOf = (node: Node): Node | undefined => node.parent ?? undefined

const joins = (node: Node | undefined): node is NodeOf<'BinaryExpression'> =>
  node?.type === 'BinaryExpression' && node.operator === '+'

const writtenWords = (node: Node, except: Node): boolean => {
  if (node === except) return false
  if (node.type === 'Literal') return typeof node.value === 'string' && WORDS.test(node.value)
  if (node.type === 'TemplateLiteral') return WORDS.test(written(node))
  return joins(node) && (writtenWords(node.left, except) || writtenWords(node.right, except))
}

const sentenceAround = (node: Node): boolean => {
  let outer = parentOf(node)
  while (
    outer !== undefined &&
    (outer.type === 'ConditionalExpression' ||
      outer.type === 'LogicalExpression' ||
      outer.type === 'CallExpression' ||
      (joins(outer) && joins(parentOf(outer))))
  )
    outer = parentOf(outer)
  if (outer?.type === 'TemplateLiteral') {
    const text = written(outer)
    return WORDS.test(text) || /\S +\S/.test(text)
  }
  return joins(outer) && writtenWords(outer, node)
}

type Key = string | undefined

const staticKey = (key: Node, computed: boolean): Key => {
  if (!computed && key.type === 'Identifier') return key.name
  return key.type === 'Literal' ? String(key.value) : undefined
}

interface HeldValue {
  readonly constant: NodeOf<'VariableDeclarator'>
  readonly keys: readonly Key[]
}

const constantHolding = (node: Node): HeldValue | undefined => {
  const keys: Key[] = []
  let value = node
  for (;;) {
    const holder = parentOf(value)
    if (holder === undefined) return undefined
    if (holder.type === 'VariableDeclarator') {
      const declaration = parentOf(holder)
      return holder.init === value &&
        declaration?.type === 'VariableDeclaration' &&
        declaration.kind === 'const'
        ? { constant: holder, keys: holder.id.type === 'Identifier' ? keys : [] }
        : undefined
    }
    if (holder.type === 'Property') {
      if (holder.value !== value) return undefined
      keys.unshift(staticKey(holder.key, holder.computed))
    } else if (holder.type === 'ArrayExpression') {
      const elements: readonly unknown[] = holder.elements
      const index = elements.indexOf(value)
      const shifted = holder.elements
        .slice(0, index)
        .some(element => element?.type === 'SpreadElement')
      keys.unshift(shifted ? undefined : String(index))
    } else if (!CONSTANT_SHAPES.has(holder.type)) return undefined
    value = holder
  }
}

const readFrom = (reference: Node): { readonly read: Node; readonly keys: readonly Key[] } => {
  const keys: Key[] = []
  let read = reference
  for (;;) {
    const member = parentOf(read)
    if (member?.type !== 'MemberExpression' || member.object !== read) return { read, keys }
    keys.push(staticKey(member.property, member.computed))
    read = member
  }
}

const mayRead = (read: readonly Key[], held: readonly Key[]): boolean =>
  read.every((key, depth) => key === undefined || held[depth] === undefined || key === held[depth])

interface AstNode {
  readonly type: string
  readonly [key: string]: unknown
}

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'

const walkScope = (root: unknown, visit: (node: AstNode) => 'skip' | void): void => {
  const step = (value: unknown, isRoot: boolean): void => {
    if (Array.isArray(value)) {
      for (const item of value) step(item, false)
      return
    }
    if (!isAstNode(value)) return
    if (!isRoot && FUNCTION_OR_CLASS.has(value.type)) return
    if (visit(value) === 'skip') return
    for (const [key, child] of Object.entries(value)) {
      if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens') continue
      step(child, false)
    }
  }
  step(root, true)
}

const astObjectPath = (node: unknown): string[] | undefined => {
  if (!isAstNode(node)) return undefined
  if (node.type === 'Identifier' && typeof node.name === 'string') return [node.name]
  if (
    node.type === 'MemberExpression' &&
    node.computed === false &&
    isAstNode(node.object) &&
    node.object.type === 'Identifier' &&
    typeof node.object.name === 'string' &&
    isAstNode(node.property) &&
    node.property.type === 'Identifier' &&
    typeof node.property.name === 'string'
  )
    return [node.object.name, node.property.name]
  return undefined
}

const astMemberOf = (callee: unknown): { object: string[]; property: string } | undefined => {
  if (!isAstNode(callee) || callee.type !== 'MemberExpression' || callee.computed !== false)
    return undefined
  if (
    !isAstNode(callee.property) ||
    callee.property.type !== 'Identifier' ||
    typeof callee.property.name !== 'string'
  )
    return undefined
  const object = astObjectPath(callee.object)
  return object && { object, property: callee.property.name }
}

const containsStringLiteral = (root: unknown, target: string): boolean => {
  let found = false
  walkScope(root, current => {
    if (current.type === 'Literal' && current.value === target) found = true
  })
  return found
}

const tryCallsRealpath = (node: unknown): boolean => {
  let current = node
  while (isAstNode(current)) {
    if (current.type === 'TryStatement') {
      let callsRealpath = false
      walkScope(current.block, inner => {
        if (
          inner.type === 'CallExpression' &&
          isAstNode(inner.callee) &&
          ((inner.callee.type === 'Identifier' && inner.callee.name === 'realpathSync') ||
            (inner.callee.type === 'MemberExpression' &&
              isAstNode(inner.callee.property) &&
              inner.callee.property.type === 'Identifier' &&
              inner.callee.property.name === 'realpathSync'))
        )
          callsRealpath = true
      })
      return callsRealpath
    }
    current = current.parent
  }
  return false
}

const isProcessArgvOne = (node: unknown): boolean =>
  isAstNode(node) &&
  node.type === 'MemberExpression' &&
  node.computed === true &&
  isAstNode(node.property) &&
  node.property.type === 'Literal' &&
  node.property.value === 1 &&
  isAstNode(node.object) &&
  node.object.type === 'MemberExpression' &&
  node.object.computed === false &&
  isAstNode(node.object.object) &&
  node.object.object.type === 'Identifier' &&
  node.object.object.name === 'process' &&
  isAstNode(node.object.property) &&
  node.object.property.type === 'Identifier' &&
  node.object.property.name === 'argv'

const isInsideTryBlock = (node: unknown): boolean => {
  let child: unknown = node
  let current = isAstNode(node) ? node.parent : undefined
  while (isAstNode(current)) {
    if (
      current.type === 'FunctionDeclaration' ||
      current.type === 'FunctionExpression' ||
      current.type === 'ArrowFunctionExpression'
    )
      return false
    if (
      current.type === 'TryStatement' &&
      current.block === child &&
      current.handler !== null &&
      current.handler !== undefined
    )
      return true
    child = current
    current = current.parent
  }
  return false
}

const HEAVY_LAZY_MODULES = new Set(['node:http', 'node:https', 'linkedom', '@mozilla/readability'])

const isInsideEffectSync = (node: unknown): boolean => {
  let current = isAstNode(node) ? node.parent : undefined
  while (isAstNode(current)) {
    if (
      current.type === 'CallExpression' &&
      isAstNode(current.callee) &&
      current.callee.type === 'MemberExpression' &&
      current.callee.computed === false &&
      isAstNode(current.callee.object) &&
      current.callee.object.type === 'Identifier' &&
      current.callee.object.name === 'Effect' &&
      isAstNode(current.callee.property) &&
      current.callee.property.type === 'Identifier' &&
      current.callee.property.name === 'sync'
    )
      return true
    current = current.parent
  }
  return false
}

const isJsonStringifyCall = (node: unknown): boolean =>
  isAstNode(node) &&
  node.type === 'CallExpression' &&
  isAstNode(node.callee) &&
  node.callee.type === 'MemberExpression' &&
  isAstNode(node.callee.object) &&
  node.callee.object.type === 'Identifier' &&
  node.callee.object.name === 'JSON' &&
  isAstNode(node.callee.property) &&
  node.callee.property.type === 'Identifier' &&
  node.callee.property.name === 'stringify'

const plugin = {
  meta: { name: 'dev' },
  rules: {
    'no-source-comments': {
      meta: {
        type: 'suggestion',
        schema: [],
        messages: {
          clarify:
            'Express intent in code; preserve architectural rationale in an ADR before removing this comment.',
          directive:
            'Lint rules cannot be disabled in source. Fix the reported problem; if a rule is wrong, ask the user before changing it in scripts/code-policy.ts.',
        },
      },
      createOnce(context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (comment.type === 'Shebang') continue
              if (DIRECTIVE.test(comment.value))
                context.report({ loc: FILE_START, messageId: 'directive' })
              else context.report({ loc: comment.loc, messageId: 'clarify' })
            }
          },
        }
      },
    } satisfies Rule,
    'no-internal-terms': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          reword:
            'This text uses the dev-internal term "{{term}}", which agents and users reading dev\'s text do not know. Use this wording instead: {{wording}}. This rule has no allowlist.',
          leaveOut:
            'This text names "{{term}}", a skill, workflow or decision record the reader may not have. Leave it out. This rule has no allowlist.',
        },
      },
      createOnce(context) {
        const report = (
          node: NodeOf<'Literal'> | NodeOf<'TemplateLiteral'>,
          { term, replacement }: InternalTerm
        ) => {
          if (replacement.kind === 'leave-out')
            context.report({ node, messageId: 'leaveOut', data: { term } })
          else
            context.report({
              node,
              messageId: 'reword',
              data: { term, wording: replacement.wording },
            })
        }
        const checkWritten = (
          node: NodeOf<'Literal'> | NodeOf<'TemplateLiteral'>,
          text: string
        ) => {
          const found = internalTerm(text)
          if (found === undefined || QUERY_LANGUAGE.test(text)) return
          if (MESSAGE_LABEL.test(text) || PROSE.test(text) || sentenceAround(node))
            return report(node, found)
          const held = constantHolding(node)
          if (
            held !== undefined &&
            context.sourceCode.getDeclaredVariables(held.constant).some(variable =>
              variable.references.some(reference => {
                const { read, keys } = readFrom(reference.identifier)
                return mayRead(keys, held.keys) && sentenceAround(read)
              })
            )
          )
            report(node, found)
        }
        return {
          Literal(node) {
            if (typeof node.value === 'string') checkWritten(node, node.value)
          },
          TemplateLiteral(node) {
            const text = written(node)
            if (node.expressions.length === 0) checkWritten(node, text)
            else if (PROSE.test(text) && !QUERY_LANGUAGE.test(text)) {
              const found = internalTerm(text)
              if (found !== undefined) report(node, found)
            }
          },
        }
      },
    } satisfies Rule,
    'no-fixed-sleep': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          fixedSleep:
            'This test waits a fixed time. Await the event that proves the state instead: a promise, an emitter event, a deferred, or waitFor/waitUntil from tests/wait.ts. To assert that something does not happen, use holdsFor from tests/wait.ts. Delay a fixture action with setTimeout(action, ms) or Effect.delay only when that timing is the behavior under test, such as a slow server or a timeout. A test that works only by giving the code time to reach a state it does not expose needs a redesign or removal; ask the user. This rule has no allowlist.',
        },
      },
      createOnce(context) {
        const delays = new Set<string>()
        const timerModules = new Set<string>()
        const schedulers = new Set<string>()
        const effects = new Set<string>()
        const isDelay = (callee: Call['callee']): boolean => {
          if (callee.type === 'Identifier') return delays.has(callee.name)
          const member = memberOf(callee)
          if (member === undefined) return false
          const [root, nested] = member.object
          if (root === undefined) return false
          if (nested === undefined)
            return (
              (timerModules.has(root) && member.property === 'setTimeout') ||
              (schedulers.has(root) && member.property === 'wait') ||
              (effects.has(root) && member.property === 'sleep')
            )
          return (
            (timerModules.has(root) && nested === 'scheduler' && member.property === 'wait') ||
            (effects.has(root) && nested === 'Effect' && member.property === 'sleep')
          )
        }
        return {
          before() {
            delays.clear()
            timerModules.clear()
            schedulers.clear()
            effects.clear()
            effects.add('Effect')
            return relative(context.cwd, context.filename) !== WAIT_MODULE
          },
          ImportDeclaration(node) {
            const source = node.source.value
            for (const specifier of node.specifiers) {
              const name = importedName(specifier)
              const local = specifier.local.name
              if (TIMER_MODULES.has(source)) {
                if (name === 'setTimeout') delays.add(local)
                else if (name === 'scheduler') schedulers.add(local)
                else if (name === undefined) timerModules.add(local)
              } else if (EFFECT_MODULES.has(source)) {
                if (name === 'sleep' && source === 'effect/Effect') delays.add(local)
                else if (name === undefined || name === 'Effect') effects.add(local)
              }
            }
          },
          CallExpression(node) {
            if (isDelay(node.callee)) context.report({ node, messageId: 'fixedSleep' })
          },
          NewExpression(node) {
            if (resolvesOnTimer(node)) context.report({ node, messageId: 'fixedSleep' })
          },
        }
      },
    } satisfies Rule,
    'no-blind-fs-catch': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          blindFsRethrow:
            'This catch throws a new error after a filesystem call without inspecting the caught error. Preserve OS failures like EACCES, ENOSPC or EIO instead of mapping every error to one fixed failure. This rule has no allowlist.',
          blindFsReadBoolean:
            'This catch returns a boolean after reading a file without inspecting the caught error. Separate ENOENT from read errors like EACCES, ENOTDIR or EIO, or return a three-state result so failures do not fail open. This rule has no allowlist.',
        },
      },
      createOnce(context) {
        const fsFunctions = new Set<string>()
        const fsReadFunctions = new Set<string>()
        const fsNamespaces = new Set<string>()
        const classifyCall = (
          callee: unknown
        ): { readonly fs: boolean; readonly read: boolean } => {
          if (isAstNode(callee) && callee.type === 'Identifier' && typeof callee.name === 'string')
            return { fs: fsFunctions.has(callee.name), read: fsReadFunctions.has(callee.name) }
          const member = astMemberOf(callee)
          if (member === undefined) return { fs: false, read: false }
          const [root, nested] = member.object
          if (root === undefined || !fsNamespaces.has(root)) return { fs: false, read: false }
          if (nested !== undefined && nested !== 'promises') return { fs: false, read: false }
          return { fs: true, read: FS_READ_FUNCTIONS.has(member.property) }
        }
        return {
          before() {
            fsFunctions.clear()
            fsReadFunctions.clear()
            fsNamespaces.clear()
          },
          ImportDeclaration(node) {
            if (!FS_MODULES.has(node.source.value)) return
            for (const specifier of node.specifiers) {
              const name = importedName(specifier)
              const local = specifier.local.name
              if (name === undefined) fsNamespaces.add(local)
              else {
                fsFunctions.add(local)
                if (FS_READ_FUNCTIONS.has(name)) fsReadFunctions.add(local)
              }
            }
          },
          TryStatement(node) {
            const { handler } = node
            if (handler === null) return
            let hasFsCall = false
            let hasFsReadCall = false
            const inspectTryBlock = (block: unknown): void => {
              walkScope(block, current => {
                if (current.type === 'TryStatement' && current.handler !== null) {
                  inspectTryBlock(current.handler)
                  inspectTryBlock(current.finalizer)
                  return 'skip'
                }
                if (current.type === 'CallExpression') {
                  const matched = classifyCall(current.callee)
                  if (matched.fs) hasFsCall = true
                  if (matched.read) hasFsReadCall = true
                }
              })
            }
            inspectTryBlock(node.block)
            if (!hasFsCall && !hasFsReadCall) return
            const ignoresError =
              handler.param === null ||
              (handler.param.type === 'Identifier' &&
                context.sourceCode
                  .getDeclaredVariables(handler)
                  .every(variable => variable.references.length === 0))
            if (!ignoresError) return
            let throwsError = false
            let returnsBoolean = false
            walkScope(handler.body, current => {
              if (current.type === 'ThrowStatement') throwsError = true
              else if (
                current.type === 'ReturnStatement' &&
                isAstNode(current.argument) &&
                current.argument.type === 'Literal' &&
                typeof current.argument.value === 'boolean'
              )
                returnsBoolean = true
            })
            if (hasFsCall && throwsError)
              context.report({ node: handler, messageId: 'blindFsRethrow' })
            if (hasFsReadCall && returnsBoolean)
              context.report({ node: handler, messageId: 'blindFsReadBoolean' })
          },
        }
      },
    } satisfies Rule,
    'no-select-changes': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          useRunChanges:
            'Use StatementSync.run().changes instead of an extra SELECT changes() SQLite query. This rule has no allowlist.',
        },
      },
      createOnce(context) {
        return {
          Literal(node) {
            if (typeof node.value === 'string' && SELECT_CHANGES.test(node.value))
              context.report({ node, messageId: 'useRunChanges' })
          },
          TemplateLiteral(node) {
            if (SELECT_CHANGES.test(written(node)))
              context.report({ node, messageId: 'useRunChanges' })
          },
        }
      },
    } satisfies Rule,
    'no-enotdir-as-missing': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          noEnotdirMissing:
            'Do not treat ENOTDIR as missing alongside ENOENT; ENOTDIR can indicate a regular file or symlink replacing a parent directory.',
        },
      },
      createOnce(context) {
        return {
          LogicalExpression(node) {
            if (node.operator !== '||' && node.operator !== '&&') return
            const combines =
              (containsStringLiteral(node.left, 'ENOENT') &&
                containsStringLiteral(node.right, 'ENOTDIR')) ||
              (containsStringLiteral(node.left, 'ENOTDIR') &&
                containsStringLiteral(node.right, 'ENOENT'))
            if (combines && !tryCallsRealpath(node))
              context.report({ node, messageId: 'noEnotdirMissing' })
          },
        }
      },
    } satisfies Rule,
    'no-unpinned-gh-auth-token': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          pinHostname:
            "Pass '--hostname' when invoking 'gh auth token' so default enterprise host tokens are never sent to github.com.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const [first, second] = node.arguments
            if (
              !isAstNode(first) ||
              first.type !== 'Literal' ||
              first.value !== 'gh' ||
              !isAstNode(second) ||
              second.type !== 'ArrayExpression'
            )
              return
            const elements = second.elements.flatMap(item =>
              isAstNode(item) && item.type === 'Literal' && typeof item.value === 'string'
                ? [item.value]
                : []
            )
            if (
              elements[0] === 'auth' &&
              elements[1] === 'token' &&
              !elements.includes('--hostname') &&
              !elements.includes('-h')
            )
              context.report({ node: second, messageId: 'pinHostname' })
          },
        }
      },
    } satisfies Rule,
    'no-json-stringify-equality': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          avoidStringifyEquality:
            'Compare fields directly instead of allocating with JSON.stringify(a) === JSON.stringify(b).',
        },
      },
      createOnce(context) {
        return {
          BinaryExpression(node) {
            if (
              node.operator !== '===' &&
              node.operator !== '!==' &&
              node.operator !== '==' &&
              node.operator !== '!='
            )
              return
            if (isJsonStringifyCall(node.left) && isJsonStringifyCall(node.right))
              context.report({ node, messageId: 'avoidStringifyEquality' })
          },
        }
      },
    } satisfies Rule,
    'no-unguarded-argv-realpath': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          guardRealpath:
            'Wrap realpathSync(process.argv[1]) in a try/catch so importing this module with a non-file argv[1] does not throw ENOENT.',
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const { callee } = node
            const isRealpath =
              isAstNode(callee) &&
              ((callee.type === 'Identifier' && callee.name === 'realpathSync') ||
                (callee.type === 'MemberExpression' &&
                  callee.computed === false &&
                  isAstNode(callee.property) &&
                  callee.property.type === 'Identifier' &&
                  callee.property.name === 'realpathSync'))
            if (!isRealpath) return
            if (!isProcessArgvOne(node.arguments[0])) return
            if (!isInsideTryBlock(node)) context.report({ node, messageId: 'guardRealpath' })
          },
        }
      },
    } satisfies Rule,
    'no-eager-heavy-import': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          lazyImport:
            'Load "{{source}}" lazily (via process.getBuiltinModule or dynamic import) or use `import type` so launcher startup does not pay its load cost.',
        },
      },
      createOnce(context) {
        return {
          ImportDeclaration(node) {
            if (node.importKind === 'type') return
            const source = typeof node.source.value === 'string' ? node.source.value : ''
            if (HEAVY_LAZY_MODULES.has(source))
              context.report({ node, messageId: 'lazyImport', data: { source } })
          },
        }
      },
    } satisfies Rule,
    'no-void-worker-terminate': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          awaitTerminate:
            'Await worker.terminate() with Effect.promise instead of discarding it with void inside Effect.sync cleanup.',
        },
      },
      createOnce(context) {
        return {
          UnaryExpression(node) {
            if (node.operator !== 'void') return
            const arg = node.argument
            if (
              !isAstNode(arg) ||
              arg.type !== 'CallExpression' ||
              !isAstNode(arg.callee) ||
              arg.callee.type !== 'MemberExpression' ||
              arg.callee.computed !== false ||
              !isAstNode(arg.callee.property) ||
              arg.callee.property.type !== 'Identifier' ||
              arg.callee.property.name !== 'terminate'
            )
              return
            if (isInsideEffectSync(node)) context.report({ node, messageId: 'awaitTerminate' })
          },
        }
      },
    } satisfies Rule,
    'no-import-meta-file-url': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          useInstallationRoot:
            'Use INSTALLATION_ROOT, runtimeEntryUrl, or isMainEntry from ./installation-root.ts instead of fileURLToPath(import.meta.url) so esbuild chunk splitting stays accurate.',
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const rel = relative(context.cwd, context.filename).replaceAll('\\', '/')
            if (rel === 'src/installation-root.ts') return
            const { callee } = node
            const isFileUrlToPath =
              isAstNode(callee) &&
              ((callee.type === 'Identifier' && callee.name === 'fileURLToPath') ||
                (callee.type === 'MemberExpression' &&
                  callee.computed === false &&
                  isAstNode(callee.property) &&
                  callee.property.type === 'Identifier' &&
                  callee.property.name === 'fileURLToPath'))
            if (!isFileUrlToPath) return
            const [arg] = node.arguments
            if (
              !isAstNode(arg) ||
              arg.type !== 'MemberExpression' ||
              arg.computed !== false ||
              !isAstNode(arg.object) ||
              arg.object.type !== 'MetaProperty' ||
              !isAstNode(arg.object.meta) ||
              arg.object.meta.name !== 'import' ||
              !isAstNode(arg.object.property) ||
              arg.object.property.name !== 'meta' ||
              !isAstNode(arg.property) ||
              arg.property.type !== 'Identifier' ||
              arg.property.name !== 'url'
            )
              return
            context.report({ node, messageId: 'useInstallationRoot' })
          },
        }
      },
    } satisfies Rule,
    'no-uninterruptible-acquire-interrupt': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          deadOnInterrupt:
            'Effect.acquireUseRelease and Effect.acquireRelease run acquire uninterruptibly; Effect.onInterrupt here is dead code unless wrapped in Effect.uninterruptibleMask(restore => ...) or Effect.interruptible.',
        },
      },
      createOnce(context) {
        const findDeadOnInterrupt = (value: unknown): AstNode | undefined => {
          if (Array.isArray(value)) {
            for (const item of value) {
              const hit = findDeadOnInterrupt(item)
              if (hit !== undefined) return hit
            }
            return undefined
          }
          if (!isAstNode(value)) return undefined
          if (value.type === 'CallExpression') {
            const call = astMemberOf(value.callee)
            if (call !== undefined && call.object.length === 1 && call.object[0] === 'Effect') {
              if (call.property === 'interruptible' || call.property === 'uninterruptibleMask')
                return undefined
              if (call.property === 'onInterrupt') return value
            }
          }
          for (const [key, child] of Object.entries(value)) {
            if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens') continue
            const hit = findDeadOnInterrupt(child)
            if (hit !== undefined) return hit
          }
          return undefined
        }
        return {
          CallExpression(node) {
            const call = astMemberOf(node.callee)
            if (
              call === undefined ||
              call.object.length !== 1 ||
              call.object[0] !== 'Effect' ||
              (call.property !== 'acquireUseRelease' && call.property !== 'acquireRelease')
            )
              return
            const [acquire] = node.arguments
            if (acquire === undefined) return
            const hit = findDeadOnInterrupt(acquire)
            if (hit !== undefined)
              context.report({ node: hit as unknown as Call, messageId: 'deadOnInterrupt' })
          },
        }
      },
    } satisfies Rule,
    'no-partial-git-env-check': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          partialGitEnv:
            'Inspect all Git discovery variables (missing: {{missing}}) or check startsWith("GIT_") instead of a partial GIT_* subset.',
        },
      },
      createOnce(context) {
        const seen = new Map<string, AstNode>()
        const mark = (name: string, node: AstNode): void => {
          if (!seen.has(name)) seen.set(name, node)
        }
        return {
          Program() {
            seen.clear()
          },
          Literal(node) {
            if (typeof node.value !== 'string' || !GIT_DISCOVERY_ENV_SET.has(node.value)) return
            const parent = node.parent as unknown as AstNode | undefined
            if (parent?.type === 'Property' && parent.key === (node as unknown)) return
            mark(node.value, node as unknown as AstNode)
          },
          MemberExpression(node) {
            if (node.computed) return
            const member = astMemberOf(node)
            if (
              member === undefined ||
              member.object.length !== 2 ||
              member.object[0] !== 'process' ||
              member.object[1] !== 'env' ||
              !GIT_DISCOVERY_ENV_SET.has(member.property)
            )
              return
            mark(member.property, node as unknown as AstNode)
          },
          'Program:exit'() {
            if (seen.size === 0) return
            const missing = GIT_DISCOVERY_ENV_VARS.filter(name => !seen.has(name))
            if (missing.length === 0) return
            const first = seen.values().next().value
            if (first !== undefined)
              context.report({
                node: first as unknown as Call,
                messageId: 'partialGitEnv',
                data: { missing: missing.join(', ') },
              })
          },
        }
      },
    } satisfies Rule,
    'no-multiline-gitdir-regex': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          multilineGitdir:
            'Do not use the /m flag when matching a .git file gitdir: header; Git accepts gitdir: only on the first line.',
        },
      },
      createOnce(context) {
        return {
          Literal(node) {
            const raw = node as unknown as { regex?: { pattern?: string; flags?: string } }
            if (raw.regex === undefined) return
            const { pattern = '', flags = '' } = raw.regex
            if (flags.includes('m') && /gitdir:/i.test(pattern))
              context.report({ node, messageId: 'multilineGitdir' })
          },
        }
      },
    } satisfies Rule,
    'no-unguarded-system-error-name': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          guardSystemErrorName:
            'Wrap getSystemErrorName(...) in a try/catch so an unmapped OS errno never throws RangeError.',
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const { callee } = node
            const isSystemErrorName =
              isAstNode(callee) &&
              ((callee.type === 'Identifier' && callee.name === 'getSystemErrorName') ||
                (callee.type === 'MemberExpression' &&
                  callee.computed === false &&
                  isAstNode(callee.property) &&
                  callee.property.type === 'Identifier' &&
                  callee.property.name === 'getSystemErrorName'))
            if (!isSystemErrorName) return
            if (!isInsideTryBlock(node)) context.report({ node, messageId: 'guardSystemErrorName' })
          },
        }
      },
    } satisfies Rule,
  },
}

export default plugin
