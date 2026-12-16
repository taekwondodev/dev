export {
  currentSourceIdentity,
  currentSource,
  validateGrant,
  validateDurableGrant,
} from './admission/grants.ts'
export {
  authorizeOperation,
  authorizeWriter,
  isolateWorkspace,
  authorizeScopedWithin,
  type AdmittedOperation,
} from './admission/authorize.ts'
export { reportExecutionFact } from './admission/execution.ts'
