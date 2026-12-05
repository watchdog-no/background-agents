import { mcpConnectionRoutes } from "./mcp-connections";
import { mcpProxyRoutes } from "./mcp-proxy";
import { hostedMcpRoutes } from "./hosted-mcp";
import { oauthRoutes } from "./oauth";
/**
 * Canonical control-plane HTTP route catalog.
 *
 * Registration order is part of the routing contract for overlapping static
 * and parameterized paths.
 */

import type { RouteModule } from "../routing/hono-env";
import { webhookRoutes } from "../webhooks";
import { actorRoutes } from "./actors";
import { analyticsRoutes } from "./analytics";
import { auditEventRoutes } from "./audit-events";
import { autofixRoutes } from "./autofix";
import { automationRoutes } from "./automations";
import { browserAuthRoutes } from "./browser-auth";
import { channelBindingRoutes } from "./channel-bindings";
import { commitSigningRoutes } from "./commit-signing";
import { environmentSecretsRoutes } from "./environment-secrets";
import { environmentRoutes } from "./environments";
import { githubReviewerTokenRoutes } from "./github-reviewer-token";
import { githubReviewSupersessionRoutes } from "./github-review-supersession";
import { githubRoutingRoutes } from "./github-route";
import { healthRoutes } from "./health";
import { imageBuildRoutes } from "./image-builds";
import { integrationClassifyRoutes } from "./integration-classify";
import { integrationSettingsRoutes } from "./integration-settings";
import { keyboardShortcutRoutes } from "./keyboard-shortcuts";
import { mcpServerRoutes } from "./mcp-servers";
import { personalAccessTokenAdminRoutes } from "./personal-access-token-admin";
import { personalAccessTokenRoutes } from "./personal-access-tokens";
import { memoryRoutes } from "./memories";
import { modelPreferencesRoutes } from "./model-preferences";
import { modelProviderAccountRoutes } from "./model-provider-accounts";
import { modelProviderRoutes } from "./model-providers";
import { modelProviderSecretMigrationRoutes } from "./model-provider-secret-migration";
import { providerRuntimeCredentialRoutes } from "./provider-runtime-credentials";
import { rbacRoutes } from "./rbac";
import { reposRoutes } from "./repos";
import { scmSettingsRoutes } from "./scm-settings";
import { secretsRoutes } from "./secrets";
import { sessionRoutes } from "./sessions";
import { slackNotifyRoutes } from "./slack-notify";
import { signInProviderRoutes } from "./sign-in-providers";
import { skillRoutes } from "./skills";
import { teamRoutes } from "./teams";
import { teamChannelBindingRoutes } from "./team-channel-bindings";
import { teamSecretsRoutes } from "./team-secrets";
import { teamSettingsRoutes } from "./settings-teams";
import { admissionPolicyRoutes } from "./settings-admission-policy";

/** Registration order is the precedence order: each module is mounted where it appears. */
export const catalog: readonly RouteModule[] = [
  healthRoutes,

  browserAuthRoutes,
  signInProviderRoutes,

  teamChannelBindingRoutes,
  teamRoutes,
  teamSettingsRoutes,
  channelBindingRoutes,

  // Session management, then the agent-initiated Slack notification
  sessionRoutes,
  slackNotifyRoutes,

  // Repository management
  reposRoutes,

  // Secrets
  secretsRoutes,

  // Environments (Phase-2 session target; internal-HMAC only, web BFF proxied)
  environmentRoutes,
  environmentSecretsRoutes,

  // Image builds (scope-generic)
  imageBuildRoutes,

  // Model preferences
  modelPreferencesRoutes,

  // Subscription provider account management and sandbox access broker
  modelProviderAccountRoutes,
  // Read-only provider connection status
  modelProviderRoutes,
  // One-time move of scoped provider secrets into the provider store
  modelProviderSecretMigrationRoutes,
  // Delivery of stored provider secrets to sandboxes (Anthropic)
  providerRuntimeCredentialRoutes,

  // Reviewer GitHub App installation token brokered to review sandboxes
  githubReviewerTokenRoutes,

  // Integration settings, then the bot-only classify routes
  integrationSettingsRoutes,
  integrationClassifyRoutes,

  // Deployment-wide commit signing identity
  commitSigningRoutes,

  // SCM (source-control) settings
  scmSettingsRoutes,

  // Automations
  automationRoutes,

  // MCP servers
  mcpServerRoutes,
  mcpConnectionRoutes,
  mcpProxyRoutes,
  // The hosted MCP server, over personal access tokens
  hostedMcpRoutes,
  // OAuth sign-in for MCP clients, which issues them personal access tokens
  oauthRoutes,

  // Analytics
  analyticsRoutes,

  // Workspace audit log
  auditEventRoutes,

  // Pull request feedback Autofix activity
  autofixRoutes,

  // Installation-wide managed skills and personal profiles
  skillRoutes,

  // Personal keyboard shortcuts
  keyboardShortcutRoutes,

  // Personal and shared memories, preferences, and new-session previews
  memoryRoutes,

  // Workspace roles, members, and current-user authorization
  rbacRoutes,

  // Team secrets
  teamSecretsRoutes,

  // Webhooks (public routes — auth handled per-route)
  webhookRoutes,

  // Read-only GitHub bot routing hints, then review supersession
  githubRoutingRoutes,
  githubReviewSupersessionRoutes,

  // Bot actor enrollment with an attested profile
  actorRoutes,

  // Deployment-additive browser sign-in rules
  admissionPolicyRoutes,

  // Personal access tokens: human-only issuance, listing, and revocation
  personalAccessTokenRoutes,

  // Workspace governance of personal access tokens: policy, every member's tokens, revocation
  personalAccessTokenAdminRoutes,
];
