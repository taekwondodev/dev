import type * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  AbsolutePath,
  DevBranchRequestSchema,
  IsolateResultSchema,
  IsolateTargetSchema,
  OrbPresenceRequestSchema,
  OrbPresenceSettlementSchema,
  PausedTaskDecisionSchema,
  PublicationReferenceSchema,
  SweepReceiptSchema,
  SweepRequestSchema,
  TaskTargetSchema,
  WorkspaceAssessmentSchema,
  WorkspaceAuthorizationSchema,
  WorkspaceBindingSchema,
  WorkspaceConversationSchema,
  WorkspaceError,
  WorkspaceExecutionFactSchema,
  WorkspaceExecutionReportSchema,
  WorkspaceGrantSchema,
  WorkspaceHandoffSchema,
  WorkspaceId,
  WorkspaceOperationSchema,
  WorkspaceReleaseResultSchema,
  WorkspaceSelectionSchema,
  WorkspaceViewSchema,
  WriteOperationSchema,
  WriterAdmissionSchema,
} from './workspace-domain.ts'

const RpcId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const AttachmentId = RpcId
const CallbackId = RpcId
const Outcome = WorkspaceError.fields.outcome

const AttachRequestSchema = Schema.Struct({
  op: Schema.Literal('attach'),
  conversation: WorkspaceConversationSchema,
  cwd: AbsolutePath,
  selection: Schema.optional(WorkspaceSelectionSchema),
})
const AuthorizeRequestSchema = Schema.Struct({
  op: Schema.Literal('authorize'),
  attachmentId: AttachmentId,
  operation: WorkspaceOperationSchema,
})
const AuthorizeWriterRequestSchema = Schema.Struct({
  op: Schema.Literal('authorize-writer'),
  attachmentId: AttachmentId,
  operation: WriteOperationSchema,
  paused: PausedTaskDecisionSchema,
})
const SelectRequestSchema = Schema.Struct({
  op: Schema.Literal('select'),
  attachmentId: AttachmentId,
  selection: WorkspaceSelectionSchema,
})
const IsolateRequestSchema = Schema.Struct({
  op: Schema.Literal('isolate'),
  attachmentId: AttachmentId,
  target: Schema.optional(IsolateTargetSchema),
})
const ReportRequestSchema = Schema.Struct({
  op: Schema.Literal('report-execution'),
  attachmentId: AttachmentId,
  grant: WorkspaceGrantSchema,
  fact: WorkspaceExecutionFactSchema,
})
const HandoffRequestSchema = Schema.Struct({
  op: Schema.Literal('handoff'),
  attachmentId: AttachmentId,
  transition: WorkspaceHandoffSchema,
  callbackId: CallbackId,
})
const WithdrawOrbPresenceRequestSchema = Schema.Struct({
  op: Schema.Literal('withdraw-orb-presence'),
  attachmentId: AttachmentId,
  grant: WorkspaceGrantSchema,
})
const CanContinueRequestSchema = Schema.Struct({
  op: Schema.Literal('can-continue'),
  attachmentId: AttachmentId,
})
const CloseAttachmentRequestSchema = Schema.Struct({
  op: Schema.Literal('close-attachment'),
  attachmentId: AttachmentId,
})
const InspectRequestSchema = Schema.Struct({
  op: Schema.Literal('inspect'),
  cwd: Schema.optional(AbsolutePath),
  taskId: Schema.optional(WorkspaceId),
})
const ValidateRequestSchema = Schema.Struct({
  op: Schema.Literal('validate'),
  grant: WorkspaceGrantSchema,
})
const CloseRequestSchema = Schema.Struct({ op: Schema.Literal('close') })
const CheckRequestSchema = Schema.Struct({
  op: Schema.Literal('check'),
  taskId: WorkspaceId,
  ownConversation: Schema.optional(WorkspaceConversationSchema),
})
const ReleaseRequestRpcSchema = Schema.Struct({
  op: Schema.Literal('release'),
  taskId: WorkspaceId,
})
const ReleasePreExistingRequestSchema = Schema.Struct({
  op: Schema.Literal('release-pre-existing'),
  repositoryId: WorkspaceId,
  workspaceIds: Schema.Array(WorkspaceId),
})
const SweepRpcRequestSchema = Schema.Struct({
  op: Schema.Literal('sweep'),
  request: SweepRequestSchema,
})
const RecordTargetRequestSchema = Schema.Struct({
  op: Schema.Literal('record-target'),
  taskId: WorkspaceId,
  target: TaskTargetSchema,
})
const RecordPublicationRequestSchema = Schema.Struct({
  op: Schema.Literal('record-publication'),
  reference: PublicationReferenceSchema,
})
const WriteBranchRequestSchema = Schema.Struct({
  op: Schema.Literal('write-branch'),
  request: DevBranchRequestSchema,
})
const SettleOrbPresenceRequestSchema = Schema.Struct({
  op: Schema.Literal('settle-orb-presence'),
  request: OrbPresenceRequestSchema,
})

const WorkspaceRpcInputSchema = Schema.Union([
  AttachRequestSchema,
  AuthorizeRequestSchema,
  AuthorizeWriterRequestSchema,
  SelectRequestSchema,
  IsolateRequestSchema,
  ReportRequestSchema,
  HandoffRequestSchema,
  WithdrawOrbPresenceRequestSchema,
  CanContinueRequestSchema,
  CloseAttachmentRequestSchema,
  InspectRequestSchema,
  ValidateRequestSchema,
  CloseRequestSchema,
  CheckRequestSchema,
  ReleaseRequestRpcSchema,
  ReleasePreExistingRequestSchema,
  SweepRpcRequestSchema,
  RecordTargetRequestSchema,
  RecordPublicationRequestSchema,
  WriteBranchRequestSchema,
  SettleOrbPresenceRequestSchema,
])

export type WorkspaceRpcInput = typeof WorkspaceRpcInputSchema.Type
export type WorkspaceRpcOperation = WorkspaceRpcInput['op']

const RpcReplySchemas = {
  attach: Schema.Struct({ attachmentId: AttachmentId, binding: WorkspaceBindingSchema }),
  authorize: WorkspaceAuthorizationSchema,
  'authorize-writer': WriterAdmissionSchema,
  select: WorkspaceHandoffSchema,
  isolate: IsolateResultSchema,
  'report-execution': WorkspaceExecutionReportSchema,
  handoff: Schema.Null,
  'withdraw-orb-presence': OrbPresenceSettlementSchema,
  'can-continue': Schema.Null,
  'close-attachment': Schema.Null,
  inspect: Schema.Array(WorkspaceViewSchema),
  validate: Schema.Null,
  close: Schema.Null,
  check: Schema.Array(WorkspaceAssessmentSchema),
  release: Schema.Array(WorkspaceReleaseResultSchema),
  'release-pre-existing': Schema.Array(WorkspaceReleaseResultSchema),
  sweep: SweepReceiptSchema,
  'record-target': Schema.Null,
  'record-publication': Schema.Null,
  'write-branch': Schema.Struct({ name: Schema.NonEmptyString }),
  'settle-orb-presence': OrbPresenceSettlementSchema,
} as const satisfies Record<WorkspaceRpcOperation, Schema.Top>

export type WorkspaceRpcResults = {
  readonly [K in WorkspaceRpcOperation]: (typeof RpcReplySchemas)[K]['Type']
}
type ReplyDecoder<K extends WorkspaceRpcOperation> = (
  value: unknown
) => Option.Option<WorkspaceRpcResults[K]>

const lazyReplyDecoder = <K extends WorkspaceRpcOperation>(op: K): ReplyDecoder<K> => {
  let cached: ReplyDecoder<K> | undefined
  return value => {
    cached ??= Schema.decodeUnknownOption(RpcReplySchemas[op]) as ReplyDecoder<K>
    return cached(value)
  }
}

export const decodeWorkspaceRpcReply: {
  readonly [K in WorkspaceRpcOperation]: ReplyDecoder<K>
} = {
  attach: lazyReplyDecoder('attach'),
  authorize: lazyReplyDecoder('authorize'),
  'authorize-writer': lazyReplyDecoder('authorize-writer'),
  select: lazyReplyDecoder('select'),
  isolate: lazyReplyDecoder('isolate'),
  'report-execution': lazyReplyDecoder('report-execution'),
  handoff: lazyReplyDecoder('handoff'),
  'withdraw-orb-presence': lazyReplyDecoder('withdraw-orb-presence'),
  'can-continue': lazyReplyDecoder('can-continue'),
  'close-attachment': lazyReplyDecoder('close-attachment'),
  inspect: lazyReplyDecoder('inspect'),
  validate: lazyReplyDecoder('validate'),
  close: lazyReplyDecoder('close'),
  check: lazyReplyDecoder('check'),
  release: lazyReplyDecoder('release'),
  'release-pre-existing': lazyReplyDecoder('release-pre-existing'),
  sweep: lazyReplyDecoder('sweep'),
  'record-target': lazyReplyDecoder('record-target'),
  'record-publication': lazyReplyDecoder('record-publication'),
  'write-branch': lazyReplyDecoder('write-branch'),
  'settle-orb-presence': lazyReplyDecoder('settle-orb-presence'),
}

const EnvelopeSchema = Schema.Struct({ id: RpcId, sentAt: Schema.Finite, request: Schema.Unknown })
const SuccessSchema = Schema.Struct({
  id: RpcId,
  ok: Schema.Literal(true),
  op: Schema.Literals([
    'attach',
    'authorize',
    'authorize-writer',
    'select',
    'isolate',
    'report-execution',
    'handoff',
    'withdraw-orb-presence',
    'can-continue',
    'close-attachment',
    'inspect',
    'validate',
    'close',
    'check',
    'release',
    'release-pre-existing',
    'sweep',
    'record-target',
    'record-publication',
    'write-branch',
    'settle-orb-presence',
  ]),
  value: Schema.Unknown,
})
const FailureSchema = Schema.Struct({
  id: RpcId,
  ok: Schema.Literal(false),
  outcome: Outcome,
  message: Schema.NonEmptyString,
})
const WorkspaceRpcResponseSchema = Schema.Union([SuccessSchema, FailureSchema])

const BindingUpdateSchema = Schema.Struct({
  attachmentId: AttachmentId,
  binding: WorkspaceBindingSchema,
})
const ReadyMessageSchema = Schema.Struct({ type: Schema.Literal('ready') })
const StartupFailureSchema = Schema.Struct({
  type: Schema.Literal('startup-failure'),
  outcome: Outcome,
  message: Schema.NonEmptyString,
})
const HostCallbackSchema = Schema.Struct({
  type: Schema.Literal('host-callback'),
  id: CallbackId,
  attachmentId: AttachmentId,
  transition: WorkspaceHandoffSchema,
})
const BindingsMessageSchema = Schema.Struct({
  type: Schema.Literal('bindings'),
  updates: Schema.Array(BindingUpdateSchema),
})
const SweepReceiptMessageSchema = Schema.Struct({
  type: Schema.Literal('sweep-receipt'),
  attachmentId: AttachmentId,
  receipt: SweepReceiptSchema,
})
const CallbackResultSchema = Schema.Struct({
  type: Schema.Literal('callback-result'),
  id: CallbackId,
  ok: Schema.Boolean,
  outcome: Schema.optional(Schema.Literals(['confirmed', 'cancelled'])),
})

const WorkspaceParentMessageSchema = Schema.Union([EnvelopeSchema, CallbackResultSchema])
export const WorkspaceWorkerMessageSchema = Schema.Union([
  ReadyMessageSchema,
  StartupFailureSchema,
  HostCallbackSchema,
  BindingsMessageSchema,
  SweepReceiptMessageSchema,
  WorkspaceRpcResponseSchema,
])
const WorkspaceWorkerDataSchema = Schema.Struct({
  root: Schema.optional(Schema.NonEmptyString),
})

export type WorkspaceWorkerMessage = typeof WorkspaceWorkerMessageSchema.Type
type WorkspaceParentMessage = typeof WorkspaceParentMessageSchema.Type
type WorkspaceWorkerData = typeof WorkspaceWorkerDataSchema.Type

let cachedParentDecoder: ((value: unknown) => WorkspaceParentMessage) | undefined
let cachedRpcInputDecoder: ((value: unknown) => Option.Option<WorkspaceRpcInput>) | undefined
let cachedWorkerMessageDecoder: ((value: unknown) => WorkspaceWorkerMessage) | undefined
let cachedWorkerDataDecoder: ((value: unknown) => WorkspaceWorkerData) | undefined

export const decodeWorkspaceParentMessage = (value: unknown): WorkspaceParentMessage => {
  cachedParentDecoder ??= Schema.decodeUnknownSync(WorkspaceParentMessageSchema)
  return cachedParentDecoder(value)
}
export const decodeWorkspaceRpcInput = (value: unknown): Option.Option<WorkspaceRpcInput> => {
  cachedRpcInputDecoder ??= Schema.decodeUnknownOption(WorkspaceRpcInputSchema)
  return cachedRpcInputDecoder(value)
}
export const decodeWorkspaceWorkerMessage = (value: unknown): WorkspaceWorkerMessage => {
  cachedWorkerMessageDecoder ??= Schema.decodeUnknownSync(WorkspaceWorkerMessageSchema)
  return cachedWorkerMessageDecoder(value)
}
export const decodeWorkspaceWorkerData = (value: unknown): WorkspaceWorkerData => {
  cachedWorkerDataDecoder ??= Schema.decodeUnknownSync(WorkspaceWorkerDataSchema)
  return cachedWorkerDataDecoder(value)
}
