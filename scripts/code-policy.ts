import { posix, relative } from 'node:path'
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
const HTTP_MODULES = new Set(['node:http', 'http', 'node:https', 'https'])
const CHILD_PROCESS_MODULES = new Set(['node:child_process', 'child_process'])
const CHILD_PROCESS_SPAWN_FUNCTIONS = new Set(['spawnSync', 'execFileSync', 'spawn', 'execFile'])
const ASSERT_MODULES = new Set(['node:assert', 'node:assert/strict', 'assert', 'assert/strict'])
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
const PRAGMA_USER_VERSION = /\bPRAGMA\s+user_version\b/i
const SCHEMA_VERSION_NAME = /^schema_?version$/i
const MIGRATION_NAME =
  /^(?:migrate(?:Schema|State|Db|Database|Storage|Store|Format|Data)|schemaMigration)$/i
const UNLINK_FUNCTIONS = new Set(['unlink', 'unlinkSync', 'rm', 'rmSync'])
const LOCK_SUFFIX = /\.lock$/
const REAL_PROFILES_LITERAL = /(?:^|\/)\.\.\/profiles(?:\/|$)/
const REPO_ROOT_IDENTIFIERS = new Set([
  'checkout',
  'devRoot',
  'repoRoot',
  'installationRoot',
  'INSTALLATION_ROOT',
])
const MAX_MODULE_LINES = 1000
const PI_SUBPATH_ALLOWLIST = new Set(['src/core/pi-runtime.ts', 'src/core/pi-internals.ts'])
const isPrivatePiPath = (source: string): boolean =>
  /(?:^|\/)node_modules\/@earendil-works\//.test(source) ||
  /(?:^|\/)vendor\/dev-foundation\//.test(source) ||
  /(?:^|\/)\.dev\/pi-release\//.test(source) ||
  /@earendil-works\/[^/]+\/dist\//.test(source)
export const EFFECT_BOUNDARY_ALLOWLIST = new Map<string, ReadonlySet<string>>([
  ['node:http', new Set(['src/lavagna/server.ts'])],
  ['http', new Set(['src/lavagna/server.ts'])],
  ['node:https', new Set()],
  ['https', new Set()],
  ['node:worker_threads', new Set()],
  ['worker_threads', new Set()],
  [
    'node:sqlite',
    new Set([
      'src/workspace/sqlite.ts',
      'src/work/store/sqlite.ts',
      'src/launcher/cleanup-runtime.ts',
    ]),
  ],
  [
    'sqlite',
    new Set([
      'src/workspace/sqlite.ts',
      'src/work/store/sqlite.ts',
      'src/launcher/cleanup-runtime.ts',
    ]),
  ],
  [
    'node:child_process',
    new Set([
      'src/core/git-discovery.ts',
      'src/core/teca-client.ts',
      'src/launcher/cleanup-launch.ts',
      'src/work/controller/launch.ts',
      'src/work/pi-child/process-tracker.ts',
      'src/launcher/update-check.ts',
      'src/web/browser/launch.ts',
      'src/workspace/git.ts',
      'src/workspace/shell.ts',
      'src/workspace/tool-execute.ts',
      'src/ui/footer/repo.ts',
      'src/lavagna/git.ts',
      'src/lavagna/rex-pane.ts',
    ]),
  ],
  [
    'child_process',
    new Set([
      'src/core/git-discovery.ts',
      'src/core/teca-client.ts',
      'src/launcher/cleanup-launch.ts',
      'src/work/controller/launch.ts',
      'src/work/pi-child/process-tracker.ts',
      'src/launcher/update-check.ts',
      'src/web/browser/launch.ts',
      'src/workspace/git.ts',
      'src/workspace/shell.ts',
      'src/workspace/tool-execute.ts',
      'src/ui/footer/repo.ts',
      'src/lavagna/git.ts',
      'src/lavagna/rex-pane.ts',
    ]),
  ],
])
const DOMAIN_DEPENDENCIES = new Map<string, ReadonlySet<string>>([
  ['(root)', new Set(['core', 'launcher'])],
  ['core', new Set(['core'])],
  ['compaction', new Set(['core'])],
  ['lavagna', new Set(['core'])],
  ['web', new Set(['core'])],
  ['workspace', new Set(['core'])],
  ['work', new Set(['core', 'compaction', 'web', 'workspace', 'launcher'])],
  ['ui', new Set(['core', 'web', 'work', 'workspace'])],
  ['launcher', new Set(['core', 'compaction', 'lavagna', 'ui', 'web', 'work', 'workspace'])],
])
const DOMAIN_PUBLIC_SURFACES = new Map<string, ReadonlySet<string>>([
  ['compaction', new Set(['src/compaction/index.ts'])],
  ['lavagna', new Set(['src/lavagna/index.ts'])],
  ['ui', new Set(['src/ui/index.ts'])],
  ['web', new Set(['src/web/index.ts', 'src/web/reader.ts', 'src/web/session-renderer.ts'])],
  [
    'work',
    new Set([
      'src/work/index.ts',
      'src/work/domain.ts',
      'src/work/dispatch.ts',
      'src/work/store.ts',
      'src/work/view.ts',
      'src/work/child-activity.ts',
    ]),
  ],
  [
    'launcher',
    new Set([
      'src/launcher/preferences.ts',
      'src/launcher/profiles.ts',
      'src/launcher/codemode-output-limit.ts',
    ]),
  ],
  [
    'workspace',
    new Set([
      'src/workspace/index.ts',
      'src/workspace/domain.ts',
      'src/workspace/command.ts',
      'src/workspace/lifecycle.ts',
      'src/workspace/authority-root.ts',
      'src/workspace/retention.ts',
      'src/workspace/paths.ts',
      'src/workspace/native-write.ts',
      'src/workspace/model-text.ts',
      'src/workspace/runtime-coordination.ts',
    ]),
  ],
])
const DOMAIN_BOUNDARY_EXCEPTIONS = new Map<string, ReadonlySet<string>>([
  ['src/launcher.mjs', new Set(['src/launcher/cli.ts'])],
])
const srcDomain = (rel: string): string | undefined => {
  if (!rel.startsWith('src/')) return undefined
  const segments = rel.slice('src/'.length).split('/')
  return segments.length === 1 ? '(root)' : segments[0]
}
const resolveSrcImport = (file: string, specifier: string): string | undefined => {
  if (!specifier.startsWith('.')) return undefined
  const resolved = posix.normalize(posix.join(posix.dirname(file), specifier))
  return resolved.startsWith('src/') ? resolved : undefined
}
const QUERY_LANGUAGE =
  /^\s*(?:SELECT\b[\s\S]*\bFROM\b|INSERT\s+(?:OR\s+\w+\s+)?INTO\b|UPDATE\s+\w+\s+SET\b|DELETE\s+FROM\b|CREATE\s+(?:TABLE|INDEX|UNIQUE\s+INDEX|TRIGGER)\b|PRAGMA\s+\w+|(?:BEGIN(?:\s+(?:EXCLUSIVE|IMMEDIATE))?|COMMIT|ROLLBACK(?:\s+TO\s+SAVEPOINT\s+\w+)?|(?:RELEASE\s+)?SAVEPOINT\s+\w+)\s*$|query\()/
const PROSE = /\S\s+\S/
const PAGE_SCRIPT = /^\(\(\) => \{[\s\S]*\}\)\(\)$/
const codeText = (text: string): boolean => QUERY_LANGUAGE.test(text) || PAGE_SCRIPT.test(text)
const MESSAGE_LABEL = /^dev\/[a-z0-9-]+$/
const WORDS = /[A-Za-z]{2}/
const CONSTANT_SHAPES = new Set(['ObjectExpression', 'TSAsExpression', 'TSSatisfiesExpression'])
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

const AST_METADATA_KEYS = new Set([
  'parent',
  'loc',
  'range',
  'start',
  'end',
  'raw',
  'tokens',
  'comments',
])

const sameAst = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    return left.every((item, index) => sameAst(item, right[index]))
  }
  if (Array.isArray(left) || Array.isArray(right)) return false
  if (left instanceof RegExp || right instanceof RegExp)
    return (
      left instanceof RegExp &&
      right instanceof RegExp &&
      left.source === right.source &&
      left.flags === right.flags
    )
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null)
    return false
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord).filter(key => !AST_METADATA_KEYS.has(key))
  const rightKeys = Object.keys(rightRecord).filter(key => !AST_METADATA_KEYS.has(key))
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightRecord, key)) return false
    if (!sameAst(leftRecord[key], rightRecord[key])) return false
  }
  return true
}

const normalizeBranch = (node: unknown): AstNode | undefined => {
  if (!isAstNode(node)) return undefined
  if (node.type === 'BlockStatement' && Array.isArray(node.body)) {
    const body = node.body as readonly unknown[]
    if (body.length === 1 && isAstNode(body[0])) return body[0]
  }
  return node
}

const isBooleanLiteralExpression = (node: unknown): boolean => {
  if (!isAstNode(node)) return false
  if (node.type === 'Literal' && typeof node.value === 'boolean') return true
  if (node.type === 'ConditionalExpression')
    return isBooleanLiteralExpression(node.consequent) && isBooleanLiteralExpression(node.alternate)
  return false
}

const collectVacuousTestNodes = (root: unknown): ReadonlySet<AstNode> => {
  const vacuousTests = new Set<AstNode>()
  walkScope(root, current => {
    if (
      current.type === 'ConditionalExpression' &&
      isAstNode(current.test) &&
      sameAst(current.consequent, current.alternate)
    ) {
      vacuousTests.add(current.test)
      return
    }
    if (current.type !== 'BlockStatement' || !Array.isArray(current.body)) return
    const statements = current.body as readonly unknown[]
    let tailTerminal: AstNode | undefined
    for (let index = statements.length - 1; index >= 0; index -= 1) {
      const statement = statements[index]
      if (!isAstNode(statement)) {
        tailTerminal = undefined
        continue
      }
      if (statement.type === 'ReturnStatement' || statement.type === 'ThrowStatement') {
        tailTerminal = statement
        continue
      }
      if (statement.type !== 'IfStatement') {
        tailTerminal = undefined
        continue
      }
      const consequent = normalizeBranch(statement.consequent)
      if (statement.alternate !== null && statement.alternate !== undefined) {
        const alternate = normalizeBranch(statement.alternate)
        if (consequent !== undefined && alternate !== undefined && sameAst(consequent, alternate)) {
          if (isAstNode(statement.test)) vacuousTests.add(statement.test)
          tailTerminal =
            consequent.type === 'ReturnStatement' || consequent.type === 'ThrowStatement'
              ? consequent
              : undefined
        } else {
          tailTerminal = undefined
        }
        continue
      }
      if (
        consequent !== undefined &&
        tailTerminal !== undefined &&
        sameAst(consequent, tailTerminal)
      ) {
        if (isAstNode(statement.test)) vacuousTests.add(statement.test)
      } else {
        tailTerminal = undefined
      }
    }
  })
  return vacuousTests
}

const isDescendantOfAny = (node: unknown, targets: ReadonlySet<AstNode>): boolean => {
  if (targets.size === 0) return false
  let current: unknown = node
  while (isAstNode(current)) {
    if (targets.has(current)) return true
    current = current.parent
  }
  return false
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

const propertyKeyName = (key: Node): string | undefined => {
  if (key.type === 'Identifier') return key.name
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value
  return undefined
}

const hasLockSuffix = (node: unknown): boolean => {
  let matched = false
  walkScope(node, current => {
    if (
      current.type === 'Literal' &&
      typeof current.value === 'string' &&
      LOCK_SUFFIX.test(current.value)
    )
      matched = true
    else if (current.type === 'TemplateLiteral') {
      const quasis = current.quasis as readonly { readonly value: { readonly cooked?: string } }[]
      const last = quasis.at(-1)?.value.cooked ?? ''
      if (LOCK_SUFFIX.test(last)) matched = true
    }
  })
  return matched
}

const containsStringLiteral = (root: unknown, target: string): boolean => {
  let found = false
  walkScope(root, current => {
    if (current.type === 'Literal' && current.value === target) found = true
  })
  return found
}

const isRealpathCallee = (callee: unknown): boolean => {
  if (!isAstNode(callee)) return false
  if (callee.type === 'Identifier' && callee.name === 'realpathSync') return true
  if (
    callee.type === 'MemberExpression' &&
    isAstNode(callee.property) &&
    callee.property.type === 'Identifier'
  ) {
    if (callee.property.name === 'realpathSync') return true
    if (callee.property.name === 'native') return isRealpathCallee(callee.object)
  }
  return false
}

const tryCallsRealpath = (node: unknown): boolean => {
  let current = node
  while (isAstNode(current)) {
    if (current.type === 'TryStatement') {
      let callsRealpath = false
      walkScope(current.block, inner => {
        if (inner.type === 'CallExpression' && isRealpathCallee(inner.callee)) callsRealpath = true
      })
      return callsRealpath
    }
    current = current.parent
  }
  return false
}

const isHttpListenerFunction = (
  node: Call['arguments'][number] | undefined
): node is NodeOf<'ArrowFunctionExpression'> | NodeOf<'FunctionExpression'> =>
  node !== undefined &&
  (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression')

const isCatchCall = (node: AstNode): boolean =>
  node.type === 'CallExpression' &&
  isAstNode(node.callee) &&
  node.callee.type === 'MemberExpression' &&
  node.callee.computed === false &&
  isAstNode(node.callee.property) &&
  node.callee.property.type === 'Identifier' &&
  node.callee.property.name === 'catch'

const isRawGitCommand = (node: Call['arguments'][number] | undefined): boolean => {
  if (node === undefined) return false
  let command: string | undefined
  if (node.type === 'Literal' && typeof node.value === 'string') command = node.value
  else if (node.type === 'TemplateLiteral' && node.expressions.length === 0) command = written(node)
  if (command === undefined) return false
  return command === 'git' || command.endsWith('/git')
}

const isInvalidThrowsMatcher = (node: Call['arguments'][number] | undefined): boolean => {
  if (node === undefined) return true
  if (node.type === 'Literal') return typeof node.value === 'string' || node.value === null
  if (node.type === 'TemplateLiteral') return true
  if (node.type === 'Identifier' && node.name === 'undefined') return true
  return false
}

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
    'max-module-lines': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          tooLong:
            'Module exceeds the {{max}}-line ceiling ({{lines}} lines). Decompose large subsystems into a thin facade (src/<domain>/<subsystem>.ts) plus acyclic internal submodules (src/<domain>/<subsystem>/*.ts) with explicit typed state interfaces.',
        },
      },
      createOnce(context) {
        return {
          Program() {
            const { lines } = context.sourceCode
            const lineCount =
              lines.length > 0 && lines.at(-1) === '' ? lines.length - 1 : lines.length
            if (lineCount > MAX_MODULE_LINES)
              context.report({
                loc: FILE_START,
                messageId: 'tooLong',
                data: { max: String(MAX_MODULE_LINES), lines: String(lineCount) },
              })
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
          if (found === undefined || codeText(text)) return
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
            else if (PROSE.test(text) && !codeText(text)) {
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
            const vacuousTests = collectVacuousTestNodes(handler.body)
            const ignoresError =
              handler.param === null ||
              (handler.param.type === 'Identifier' &&
                context.sourceCode
                  .getDeclaredVariables(handler)
                  .every(variable =>
                    variable.references.every(ref =>
                      isDescendantOfAny(ref.identifier, vacuousTests)
                    )
                  ))
            if (!ignoresError) return
            let throwsError = false
            let returnsBoolean = false
            walkScope(handler.body, current => {
              if (current.type === 'ThrowStatement') throwsError = true
              else if (
                current.type === 'ReturnStatement' &&
                isBooleanLiteralExpression(current.argument)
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
    'no-identical-branches': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          identicalTernary:
            'Both branches of this ternary expression are identical. Remove the dead condition or distinguish the two outcomes.',
          identicalIfElse:
            'Both branches of this if/else statement are identical. Remove the dead condition or distinguish the two outcomes.',
        },
      },
      createOnce(context) {
        return {
          ConditionalExpression(node) {
            if (sameAst(node.consequent, node.alternate))
              context.report({ node, messageId: 'identicalTernary' })
          },
          IfStatement(node) {
            if (node.alternate === null) return
            const consequent = normalizeBranch(node.consequent)
            const alternate = normalizeBranch(node.alternate)
            if (
              consequent !== undefined &&
              alternate !== undefined &&
              sameAst(consequent, alternate)
            )
              context.report({ node, messageId: 'identicalIfElse' })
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
            if (rel === 'src/core/installation-root.ts') return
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
    'no-schema-migrations': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          noMigration:
            'Dev is unreleased and keeps one schema with no versions or migrations. Change formats in place and delete obsolete state instead of adding schema versions or migration code.',
        },
      },
      createOnce(context) {
        const rel = () => relative(context.cwd, context.filename).replaceAll('\\', '/')
        const checkName = (node: Node, name: string | undefined) => {
          if (name === undefined) return
          if (MIGRATION_NAME.test(name)) context.report({ node, messageId: 'noMigration' })
          else if (SCHEMA_VERSION_NAME.test(name) && rel() !== 'src/core/pi-runtime.ts')
            context.report({ node, messageId: 'noMigration' })
        }
        return {
          Literal(node) {
            if (typeof node.value === 'string' && PRAGMA_USER_VERSION.test(node.value))
              context.report({ node, messageId: 'noMigration' })
          },
          TemplateLiteral(node) {
            if (PRAGMA_USER_VERSION.test(written(node)))
              context.report({ node, messageId: 'noMigration' })
          },
          Property(node) {
            if (!node.computed) checkName(node, propertyKeyName(node.key))
          },
          TSPropertySignature(node) {
            if (!node.computed) checkName(node, propertyKeyName(node.key))
          },
          VariableDeclarator(node) {
            if (node.id.type === 'Identifier') checkName(node, node.id.name)
          },
          FunctionDeclaration(node) {
            if (node.id !== null) checkName(node, node.id.name)
          },
        }
      },
    } satisfies Rule,
    'effect-boundary': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          disallowedImport:
            'Direct value import of "{{source}}" is outside the ADR 0009 Effect boundary. Use Effect services (or process.getBuiltinModule for lazy startup modules), or document a deliberate boundary exception in docs/adr/0009-effect-boundary.md and scripts/code-policy.ts.',
        },
      },
      createOnce(context) {
        return {
          ImportDeclaration(node) {
            const allowlist = EFFECT_BOUNDARY_ALLOWLIST.get(node.source.value)
            if (allowlist === undefined) return
            if (node.importKind === 'type') return
            const hasValueSpecifier =
              node.specifiers.length === 0 ||
              node.specifiers.some(
                specifier => !('importKind' in specifier) || specifier.importKind !== 'type'
              )
            if (!hasValueSpecifier) return
            const rel = relative(context.cwd, context.filename).replaceAll('\\', '/')
            if (!allowlist.has(rel))
              context.report({
                node,
                messageId: 'disallowedImport',
                data: { source: node.source.value },
              })
          },
        }
      },
    } satisfies Rule,
    'no-unsafe-workspace-ops': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          noWorkspaceLink:
            'Never hard-link authority files in src/workspace/*.ts; publish atomically with native().renameExclusive instead.',
          noWorktreePrune:
            'Never invoke git worktree prune automatically in src/workspace/*.ts; only explicit release removes checkouts.',
          noDoubleForce:
            'Never pass double --force/-f to git in src/workspace/*.ts; use a single --force so locked worktrees stay protected.',
          noLockUnlink:
            'Never unlink .lock files outside src/workspace/runtime-coordination.ts; unlinking an active flock splits ownership across inodes.',
        },
      },
      createOnce(context) {
        const rel = () => relative(context.cwd, context.filename).replaceAll('\\', '/')
        return {
          ImportDeclaration(node) {
            if (!rel().startsWith('src/workspace/') || !FS_MODULES.has(node.source.value)) return
            for (const specifier of node.specifiers) {
              const name = importedName(specifier)
              if (name === 'link' || name === 'linkSync')
                context.report({ node: specifier, messageId: 'noWorkspaceLink' })
            }
          },
          CallExpression(node) {
            const file = rel()
            const member = memberOf(node.callee)
            const calleeName =
              node.callee.type === 'Identifier' ? node.callee.name : member?.property
            if (
              file.startsWith('src/workspace/') &&
              (calleeName === 'link' || calleeName === 'linkSync')
            )
              context.report({ node, messageId: 'noWorkspaceLink' })
            if (
              file !== 'src/workspace/runtime-coordination.ts' &&
              calleeName !== undefined &&
              UNLINK_FUNCTIONS.has(calleeName) &&
              hasLockSuffix(node.arguments[0])
            )
              context.report({ node, messageId: 'noLockUnlink' })
          },
          ArrayExpression(node) {
            if (!rel().startsWith('src/workspace/')) return
            const strings = node.elements.flatMap(element =>
              element?.type === 'Literal' && typeof element.value === 'string'
                ? [element.value]
                : []
            )
            if (strings.includes('worktree') && strings.includes('prune'))
              context.report({ node, messageId: 'noWorktreePrune' })
            let forceCount = 0
            for (const item of strings) {
              if (item === '--force' || item === '-f') forceCount += 1
              else if (/^-[a-z]*f[a-z]*f[a-z]*$/.test(item)) forceCount += 2
            }
            if (strings.includes('worktree') && forceCount >= 2)
              context.report({ node, messageId: 'noDoubleForce' })
          },
        }
      },
    } satisfies Rule,
    'pure-modules': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          pureWaitGuard:
            'src/work/wait-guard.ts must stay a zero-import, environment-free pure text classifier (ADR 0007).',
        },
      },
      createOnce(context) {
        const rel = () => relative(context.cwd, context.filename).replaceAll('\\', '/')
        return {
          ImportDeclaration(node) {
            if (rel() === 'src/work/wait-guard.ts')
              context.report({ node, messageId: 'pureWaitGuard' })
          },
          Identifier(node) {
            if (rel() !== 'src/work/wait-guard.ts') return
            if (node.name !== 'process' && node.name !== 'globalThis') return
            const parent = parentOf(node)
            if (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed)
              return
            context.report({ node, messageId: 'pureWaitGuard' })
          },
        }
      },
    } satisfies Rule,
    'no-real-profiles-in-tests': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          noRealProfiles:
            "Tests must use disposable profile fixtures (tests/profile-fixture.ts), never the owner's untracked profiles/ directory.",
        },
      },
      createOnce(context) {
        return {
          Literal(node) {
            if (typeof node.value === 'string' && REAL_PROFILES_LITERAL.test(node.value))
              context.report({ node, messageId: 'noRealProfiles' })
          },
          TemplateLiteral(node) {
            if (REAL_PROFILES_LITERAL.test(written(node)))
              context.report({ node, messageId: 'noRealProfiles' })
          },
          CallExpression(node) {
            const member = memberOf(node.callee)
            const name = node.callee.type === 'Identifier' ? node.callee.name : member?.property
            if (name !== 'join' && name !== 'resolve') return
            const [first, second] = node.arguments
            if (
              first?.type === 'Identifier' &&
              REPO_ROOT_IDENTIFIERS.has(first.name) &&
              second?.type === 'Literal' &&
              typeof second.value === 'string' &&
              (second.value === 'profiles' || second.value.startsWith('profiles/'))
            )
              context.report({ node, messageId: 'noRealProfiles' })
          },
        }
      },
    } satisfies Rule,
    'no-js-realpath': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          useNativeRealpath:
            'Use realpathSync.native(...) instead of realpathSync(...) so macOS APFS paths return canonical on-disk case without per-segment JS stat loops.',
        },
      },
      createOnce(context) {
        const realpathNames = new Set<string>()
        const fsNamespaces = new Set<string>()
        return {
          before() {
            realpathNames.clear()
            fsNamespaces.clear()
          },
          ImportDeclaration(node) {
            if (!FS_MODULES.has(node.source.value)) return
            for (const specifier of node.specifiers) {
              const name = importedName(specifier)
              const local = specifier.local.name
              if (name === undefined) fsNamespaces.add(local)
              else if (name === 'realpathSync') realpathNames.add(local)
            }
          },
          CallExpression(node) {
            if (node.callee.type === 'Identifier' && realpathNames.has(node.callee.name)) {
              context.report({ node, messageId: 'useNativeRealpath' })
              return
            }
            const member = memberOf(node.callee)
            if (
              member !== undefined &&
              member.property === 'realpathSync' &&
              member.object.length === 1 &&
              fsNamespaces.has(member.object[0] ?? '')
            )
              context.report({ node, messageId: 'useNativeRealpath' })
          },
        }
      },
    } satisfies Rule,
    'pi-subpath-allowlist': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          disallowedPiSubpath:
            'Path imports into Pi internals hold private module copies or couple directly to Pi dist/ layout (ADR 0002). Route non-root Pi module access through src/core/pi-runtime.ts or src/core/pi-internals.ts.',
        },
      },
      createOnce(context) {
        const rel = () => relative(context.cwd, context.filename).replaceAll('\\', '/')
        return {
          ImportDeclaration(node) {
            if (PI_SUBPATH_ALLOWLIST.has(rel())) return
            if (isPrivatePiPath(node.source.value)) {
              context.report({ node, messageId: 'disallowedPiSubpath' })
              return
            }
            if (node.importKind === 'type') return
            const hasValueSpecifier =
              node.specifiers.length === 0 ||
              node.specifiers.some(
                specifier => !('importKind' in specifier) || specifier.importKind !== 'type'
              )
            if (hasValueSpecifier && /@earendil-works\/[^/]+\/.+/.test(node.source.value)) {
              context.report({ node, messageId: 'disallowedPiSubpath' })
              return
            }
            for (const specifier of node.specifiers) {
              if (
                (!('importKind' in specifier) || specifier.importKind !== 'type') &&
                importedName(specifier) === 'importPiModule'
              )
                context.report({ node: specifier, messageId: 'disallowedPiSubpath' })
            }
          },
          TSImportType(node) {
            if (PI_SUBPATH_ALLOWLIST.has(rel())) return
            if (isPrivatePiPath(node.source.value))
              context.report({ node, messageId: 'disallowedPiSubpath' })
          },
          ExportNamedDeclaration(node) {
            if (PI_SUBPATH_ALLOWLIST.has(rel())) return
            if (node.source === null || node.source === undefined) return
            if (isPrivatePiPath(node.source.value)) {
              context.report({ node, messageId: 'disallowedPiSubpath' })
              return
            }
            if (node.exportKind === 'type') return
            const hasValueSpecifier =
              node.specifiers.length === 0 ||
              node.specifiers.some(
                specifier => !('exportKind' in specifier) || specifier.exportKind !== 'type'
              )
            if (hasValueSpecifier && /@earendil-works\/[^/]+\/.+/.test(node.source.value)) {
              context.report({ node, messageId: 'disallowedPiSubpath' })
              return
            }
            for (const specifier of node.specifiers) {
              if (
                (!('exportKind' in specifier) || specifier.exportKind !== 'type') &&
                ((specifier.local.type === 'Identifier' &&
                  specifier.local.name === 'importPiModule') ||
                  (specifier.local.type === 'Literal' &&
                    specifier.local.value === 'importPiModule'))
              )
                context.report({ node: specifier, messageId: 'disallowedPiSubpath' })
            }
          },
          ExportAllDeclaration(node) {
            if (PI_SUBPATH_ALLOWLIST.has(rel())) return
            if (isPrivatePiPath(node.source.value)) {
              context.report({ node, messageId: 'disallowedPiSubpath' })
              return
            }
            if (node.exportKind !== 'type' && /@earendil-works\/[^/]+\/.+/.test(node.source.value))
              context.report({ node, messageId: 'disallowedPiSubpath' })
          },
          CallExpression(node) {
            if (PI_SUBPATH_ALLOWLIST.has(rel())) return
            const member = memberOf(node.callee)
            if (
              (node.callee.type === 'Identifier' && node.callee.name === 'importPiModule') ||
              member?.property === 'importPiModule'
            )
              context.report({ node, messageId: 'disallowedPiSubpath' })
          },
          ImportExpression(node) {
            if (PI_SUBPATH_ALLOWLIST.has(rel())) return
            const { source } = node
            let text = ''
            if (source.type === 'Literal' && typeof source.value === 'string') text = source.value
            else if (source.type === 'TemplateLiteral') text = written(source)
            if (text.includes('@earendil-works/') || isPrivatePiPath(text))
              context.report({ node, messageId: 'disallowedPiSubpath' })
          },
        }
      },
    } satisfies Rule,
    'no-unhandled-http-handler': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          asyncListener:
            'HTTP request listeners must not be async functions because Node ignores the returned promise. Wrap the async handler in a synchronous listener with .catch(...).',
          unhandledVoidCall:
            'Floating void call inside an HTTP request listener drops rejections. Chain .catch(...) on the handler promise to send a 500 response or handle the error.',
        },
      },
      createOnce(context) {
        const createServerNames = new Set<string>()
        const httpNamespaces = new Set<string>()
        const isCreateServerCall = (callee: Call['callee']): boolean => {
          if (callee.type === 'Identifier') return createServerNames.has(callee.name)
          const member = memberOf(callee)
          return (
            member !== undefined &&
            member.property === 'createServer' &&
            member.object.length === 1 &&
            httpNamespaces.has(member.object[0] ?? '')
          )
        }
        return {
          before() {
            createServerNames.clear()
            httpNamespaces.clear()
          },
          ImportDeclaration(node) {
            if (node.importKind === 'type' || !HTTP_MODULES.has(node.source.value)) return
            for (const specifier of node.specifiers) {
              if ('importKind' in specifier && specifier.importKind === 'type') continue
              const name = importedName(specifier)
              const local = specifier.local.name
              if (name === undefined) httpNamespaces.add(local)
              else if (name === 'createServer') createServerNames.add(local)
            }
          },
          CallExpression(node) {
            if (!isCreateServerCall(node.callee)) return
            let listener:
              | NodeOf<'ArrowFunctionExpression'>
              | NodeOf<'FunctionExpression'>
              | undefined
            if (isHttpListenerFunction(node.arguments[0])) listener = node.arguments[0]
            else if (isHttpListenerFunction(node.arguments[1])) listener = node.arguments[1]
            if (listener === undefined) return
            if (listener.async) {
              context.report({ node: listener, messageId: 'asyncListener' })
              return
            }
            walkScope(listener.body, current => {
              if (current.type !== 'UnaryExpression' || current.operator !== 'void') return
              const inner =
                isAstNode(current.argument) && current.argument.type === 'ChainExpression'
                  ? current.argument.expression
                  : current.argument
              if (isAstNode(inner) && inner.type === 'CallExpression' && !isCatchCall(inner))
                context.report({ node: current as unknown as Node, messageId: 'unhandledVoidCall' })
            })
          },
        }
      },
    } satisfies Rule,
    'no-raw-git-spawn': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          noRawGitSpawn:
            'Never invoke raw git via child_process in src/. Route git spawns through gitExecutable(), gitArguments(...), and gitEnvironment() from src/core/git-env.ts so host GIT_* overrides and macOS xcrun shims do not break or slow git calls.',
        },
      },
      createOnce(context) {
        const spawnNames = new Set<string>()
        const cpNamespaces = new Set<string>()
        const isSpawnCall = (callee: Call['callee']): boolean => {
          if (callee.type === 'Identifier') return spawnNames.has(callee.name)
          const member = memberOf(callee)
          return (
            member !== undefined &&
            CHILD_PROCESS_SPAWN_FUNCTIONS.has(member.property) &&
            member.object.length === 1 &&
            cpNamespaces.has(member.object[0] ?? '')
          )
        }
        return {
          before() {
            spawnNames.clear()
            cpNamespaces.clear()
            return (
              relative(context.cwd, context.filename).replaceAll('\\', '/') !==
              'src/core/git-env.ts'
            )
          },
          ImportDeclaration(node) {
            if (node.importKind === 'type' || !CHILD_PROCESS_MODULES.has(node.source.value)) return
            for (const specifier of node.specifiers) {
              if ('importKind' in specifier && specifier.importKind === 'type') continue
              const name = importedName(specifier)
              const local = specifier.local.name
              if (name === undefined) cpNamespaces.add(local)
              else if (CHILD_PROCESS_SPAWN_FUNCTIONS.has(name)) spawnNames.add(local)
            }
          },
          CallExpression(node) {
            if (isSpawnCall(node.callee) && isRawGitCommand(node.arguments[0]))
              context.report({ node, messageId: 'noRawGitSpawn' })
          },
        }
      },
    } satisfies Rule,
    'require-assert-throws-matcher': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          missingMatcher:
            'assert.throws() and assert.rejects() require an explicit error matcher (RegExp, predicate, Error constructor, or error-property object) as their second argument so setup errors like ENOENT cannot silently satisfy a negative-control assertion.',
        },
      },
      createOnce(context) {
        const throwsNames = new Set<string>()
        const assertNamespaces = new Set<string>()
        const isAssertThrows = (callee: Call['callee']): boolean => {
          if (callee.type === 'Identifier') return throwsNames.has(callee.name)
          const member = memberOf(callee)
          return (
            member !== undefined &&
            (member.property === 'throws' || member.property === 'rejects') &&
            member.object.length === 1 &&
            assertNamespaces.has(member.object[0] ?? '')
          )
        }
        return {
          before() {
            throwsNames.clear()
            assertNamespaces.clear()
          },
          ImportDeclaration(node) {
            if (node.importKind === 'type' || !ASSERT_MODULES.has(node.source.value)) return
            for (const specifier of node.specifiers) {
              if ('importKind' in specifier && specifier.importKind === 'type') continue
              const name = importedName(specifier)
              const local = specifier.local.name
              if (name === undefined) assertNamespaces.add(local)
              else if (name === 'throws' || name === 'rejects') throwsNames.add(local)
            }
          },
          CallExpression(node) {
            if (!isAssertThrows(node.callee)) return
            if (node.arguments.length < 2 || isInvalidThrowsMatcher(node.arguments[1]))
              context.report({ node, messageId: 'missingMatcher' })
          },
        }
      },
    } satisfies Rule,
    'domain-boundaries': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          unknownDomain:
            '{{from}} references unregistered domain "{{domain}}" (via {{target}}). Register {{domain}} in DOMAIN_DEPENDENCIES and DOMAIN_PUBLIC_SURFACES in scripts/code-policy.ts.',
          disallowedDirection:
            '{{from}} cannot import across domains from {{target}} ({{fromDomain}} may only import from: {{allowed}}). Update scripts/code-policy.ts only for a deliberate boundary change.',
          internalModule:
            '{{from}} imports internal module {{target}} directly. Import from {{toDomain}} public surfaces instead ({{surfaces}}), or register a deliberate cold-path surface in scripts/code-policy.ts.',
        },
      },
      createOnce(context) {
        const rel = () => relative(context.cwd, context.filename).replaceAll('\\', '/')
        const checkSpecifier = (node: unknown, specifier: string): void => {
          const from = rel()
          const fromDomain = srcDomain(from)
          if (fromDomain === undefined) return
          const target = resolveSrcImport(from, specifier)
          if (target === undefined) return
          const toDomain = srcDomain(target)
          if (toDomain === undefined || fromDomain === toDomain) return
          if (DOMAIN_BOUNDARY_EXCEPTIONS.get(from)?.has(target)) return
          const allowedDomains = DOMAIN_DEPENDENCIES.get(fromDomain)
          if (allowedDomains === undefined) {
            context.report({
              node: node as Node,
              messageId: 'unknownDomain',
              data: { from, target, domain: fromDomain },
            })
            return
          }
          if (!DOMAIN_DEPENDENCIES.has(toDomain)) {
            context.report({
              node: node as Node,
              messageId: 'unknownDomain',
              data: { from, target, domain: toDomain },
            })
            return
          }
          if (!allowedDomains.has(toDomain)) {
            context.report({
              node: node as Node,
              messageId: 'disallowedDirection',
              data: {
                from,
                target,
                fromDomain,
                allowed: [...allowedDomains].join(', '),
              },
            })
            return
          }
          const publicSurfaces = DOMAIN_PUBLIC_SURFACES.get(toDomain)
          if (publicSurfaces !== undefined && !publicSurfaces.has(target)) {
            context.report({
              node: node as Node,
              messageId: 'internalModule',
              data: {
                from,
                target,
                toDomain,
                surfaces: [...publicSurfaces].join(', '),
              },
            })
          }
        }
        return {
          ImportDeclaration(node) {
            checkSpecifier(node, node.source.value)
          },
          ExportNamedDeclaration(node) {
            if (node.source === null || node.source === undefined) return
            checkSpecifier(node, node.source.value)
          },
          ExportAllDeclaration(node) {
            checkSpecifier(node, node.source.value)
          },
          ImportExpression(node) {
            const { source } = node
            if (source.type === 'Literal' && typeof source.value === 'string')
              checkSpecifier(node, source.value)
            else if (source.type === 'TemplateLiteral' && source.expressions.length === 0)
              checkSpecifier(node, written(source))
          },
          TSImportType(node) {
            checkSpecifier(node, node.source.value)
          },
        }
      },
    } satisfies Rule,
  },
}

export default plugin
