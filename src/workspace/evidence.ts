export {
  isUnavailable,
  PROVIDER_BUDGET_MS,
  makeGitHubReader,
  type GitHubPullRequest,
  type CompareStatus,
  type Unavailable,
  type GitHubPullRequestEvidence,
  type GitHubReader,
} from './evidence/github-reader.ts'
export {
  readPreExistingResidueAsync,
  readInventoryAsync,
  createGitObservationCache,
  verifyInventory,
  type CheckoutResidue,
  type Inventory,
  type GitObservationCache,
  type InventoryVerdict,
} from './evidence/inventory.ts'
export {
  deriveTarget,
  describeTarget,
  recordedTarget,
  integrationFacts,
  type DerivedTarget,
  type Siblings,
  type IntegrationInput,
  type IntegrationResult,
} from './evidence/integration.ts'
