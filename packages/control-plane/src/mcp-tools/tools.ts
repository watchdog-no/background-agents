/**
 * The tool surface.
 *
 * Each tool calls control-plane routes that accept personal access tokens. What a call may do is
 * decided there: the token acts with its owner's permissions narrowed to its grant, so a tool the
 * token was not granted the permissions for fails with the permission it lacks. `requires` names
 * those permissions, so the model can say which grant is missing before it tries.
 */

import { harnessIdSchema } from "@open-inspect/shared/harnesses";
import { automationTriggerTypeSchema, triggerConfigSchema } from "@open-inspect/shared/triggers";
import {
  createAutomationRequestSchema,
  MAX_AUTOMATION_CONCURRENT_RUNS,
  MAX_AUTOMATION_INSTRUCTIONS_LENGTH,
  MAX_AUTOMATION_INVOCATION_LIST_LIMIT,
  MAX_AUTOMATION_LIST_PAGE_SIZE,
  MAX_AUTOMATION_NAME_LENGTH,
  MAX_AUTOMATION_REPOSITORIES,
  sentryClientSecretSchema,
  type CreateAutomationRequest,
} from "@open-inspect/shared/types/automations";
import type {
  importSkillInputSchema,
  reimportSkillInputSchema,
  reimportSkillPreviewInputSchema,
  skillImportPreviewInputSchema,
} from "@open-inspect/shared/types/skills";
import {
  reimportSkillResponseSchema,
  SKILL_LIST_PAGE_SIZE,
  skillImportPreviewResponseSchema,
  skillImportProvenanceSchema,
  skillImportSourceSchema,
  skillImportWarningSchema,
  skillResponseSchema,
  skillSchema,
} from "@open-inspect/shared/types/skills";
import { promptContentSchema } from "@open-inspect/shared/types/prompts";
import {
  ANALYTICS_DAYS,
  ANALYTICS_SCOPES,
  DEFAULT_ANALYTICS_DAYS,
  DEFAULT_ANALYTICS_SCOPE,
} from "@open-inspect/shared/types/analytics";
import {
  DEFAULT_CHILD_TRAJECTORY_EVENT_LIMIT,
  type CreateSessionRequest,
  type SendPromptRequest,
} from "@open-inspect/shared/types/session-api";
import { sessionVisibilitySchema } from "@open-inspect/shared/types/teams";
import type { PermissionId } from "@open-inspect/shared/rbac";
import type { PersonalAccessTokenGrantablePermission } from "@open-inspect/shared/types/personal-access-tokens";
import { z } from "zod";
import { MAX_SESSION_TITLE_LENGTH } from "../session/title";
import { costReport, dashboardSchema, reliabilityReport } from "./analytics";
import { ControlPlaneError, type ControlPlaneClient } from "./client";
import {
  automationTargetsSchema,
  listed,
  NO_FURTHER_NEEDS,
  targetUse,
  type ToolNeeds,
} from "./permissions";

/**
 * Page caps, matching what the control-plane handlers themselves enforce.
 * Asking past a server cap is silently clamped, which reads as a short page
 * and invites the model to conclude there is nothing more.
 */
const MAX_EVENT_LIMIT = 200;
const DEFAULT_EVENT_LIMIT = 100;

const MAX_MESSAGE_LIMIT = 100;

const MAX_SESSION_LIMIT = 100;
const DEFAULT_SESSION_LIMIT = 20;

/** Every paged tool takes the same continuation argument. */
const cursor = z
  .string()
  .optional()
  .describe("Continuation cursor from a previous page of this same call");

/** A tool as the server registers it, whatever the shape of its arguments. */
export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  /** The permissions every call needs. */
  scopes: readonly PersonalAccessTokenGrantablePermission[];
  /** The grant a token needs for this tool, as the tool description states it. */
  requires: string;
  /**
   * What a call with these arguments needs, looked up through `client` with the caller's own
   * token, whose grant is `grant`: what a client signed in with OAuth is asked to step up to when
   * its token lacks it. Null for arguments the tool refuses, which would fail whatever the token
   * held. Where `requires` offers alternatives the call cannot decide (whose automation it is),
   * this names the narrower one, and the route the tool calls names the other if it is needed.
   */
  needs(
    client: ControlPlaneClient,
    args: unknown,
    grant: readonly PermissionId[]
  ): Promise<ToolNeeds | null>;
  /** Drives the MCP `readOnlyHint`, a hint a client may use to decide what to prompt for. */
  readOnly: boolean;
  /**
   * Drives the MCP `destructiveHint`, which means additive-only when false.
   * Set it on a write that replaces something a later reader will act on, even
   * where the previous value remains recoverable. Meaningless on a read tool.
   */
  destructive?: true;
  inputSchema: z.ZodRawShape;
  /** Validates `args` against `inputSchema`, then runs the tool on what that produced. */
  run(client: ControlPlaneClient, args: unknown): Promise<unknown>;
}

/** A tool as it is written: its handler receives exactly what its schema produces. */
interface ToolSpec<Shape extends z.ZodRawShape> extends Omit<
  ToolDefinition,
  "inputSchema" | "run" | "requires" | "needs"
> {
  inputSchema: Shape;
  /** What else a call may need that the tool cannot know in advance, in words. */
  alternatives?: string;
  /**
   * Further permissions a call needs for its targets: those its arguments name, or those the
   * control plane must look up.
   */
  targetNeeds?(
    client: ControlPlaneClient,
    args: z.output<z.ZodObject<Shape>>,
    grant: readonly PermissionId[]
  ): ToolNeeds | Promise<ToolNeeds>;
  run(client: ControlPlaneClient, args: z.output<z.ZodObject<Shape>>): Promise<unknown>;
}

/**
 * The one place a tool's argument type is erased for the registry. Parsing here rather than
 * trusting the caller keeps the handler's type true for every caller: the SDK validates first,
 * but a test or a future caller that does not still cannot hand the handler something else.
 * `needs` parses once, and finds nothing needed of arguments that do not parse.
 */
function defineTool<const Shape extends z.ZodRawShape>(spec: ToolSpec<Shape>): ToolDefinition {
  const schema = z.object(spec.inputSchema);
  const { alternatives, targetNeeds, ...rest } = spec;
  return {
    ...rest,
    requires: alternatives ? `${listed(spec.scopes)}, plus ${alternatives}` : listed(spec.scopes),
    needs: async (client, args, grant) => {
      const parsed = schema.safeParse(args);
      if (!parsed.success) return null;
      const further = targetNeeds
        ? await targetNeeds(client, parsed.data, grant)
        : NO_FURTHER_NEEDS;
      return { needed: [...spec.scopes, ...further.needed], lookUp: further.lookUp };
    },
    run: async (client, args) => spec.run(client, schema.parse(args)),
  };
}

const sessionId = z
  .string()
  .min(1)
  .describe("Session id, as returned by list_sessions or create_session");

const promptContent = promptContentSchema
  // Refused when blank, as the control plane refuses it, but sent as written.
  .refine((content) => content.trim().length > 0, "The prompt is empty")
  .describe("What the agent should do, in the words a person would type into the session");

/**
 * Send one prompt as the token's owner. The control plane names the author from the token, so the
 * body carries only the prompt itself.
 */
function sendPrompt(
  client: ControlPlaneClient,
  session: string,
  prompt: { content: string; model?: string; reasoningEffort?: string }
) {
  return client.post(`/sessions/${encodeURIComponent(session)}/prompt`, {
    content: prompt.content,
    model: prompt.model,
    reasoningEffort: prompt.reasoningEffort,
  } satisfies SendPromptRequest);
}

const automationId = z
  .string()
  .min(1)
  .describe("Automation id, as returned by list_automations or create_automation");

/**
 * The control plane's skill responses, projected from its own schemas onto what these tools read.
 *
 * Unknown keys are stripped at every level rather than refused, since this server is built on a
 * laptop and may talk to a deployment a version ahead; every field the tools do read still has to
 * match its shared contract.
 */
const importPreviewSchema = skillImportPreviewResponseSchema
  .pick({ name: true, nameAvailable: true, revisionSha256: true, totalBytes: true })
  .extend({
    source: skillImportSourceSchema.strip(),
    // Shown to the model and never acted on, so a code a newer deployment adds passes through.
    warnings: z.array(skillImportWarningSchema.extend({ code: z.string() }).strip()),
    // Paths only: the contents are what the report deliberately leaves out.
    files: z.array(
      skillImportPreviewResponseSchema.shape.files.element.pick({ path: true }).strip()
    ),
  })
  .strip();

type ImportPreview = z.output<typeof importPreviewSchema>;

/** A stored skill's identity and recorded provenance, without its body or files. */
const storedSkillSchema = skillSchema
  .pick({
    id: true,
    name: true,
    description: true,
    enabled: true,
    currentRevisionId: true,
    revisionNumber: true,
  })
  .extend({ source: skillImportProvenanceSchema.strip().nullable().optional().default(null) })
  .strip();

type StoredSkill = z.output<typeof storedSkillSchema>;

const skillReadSchema = skillResponseSchema.extend({ skill: storedSkillSchema }).strip();
const reimportResultSchema = reimportSkillResponseSchema
  .extend({ skill: storedSkillSchema })
  .strip();

function parseResponse<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
  what: string
): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Control plane returned an unrecognized ${what}: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * Pin a confirmation to the bytes the preview showed.
 *
 * The control plane re-reads the source when it applies an import and refuses
 * to store anything that no longer matches these digests. Previewing and
 * confirming in one tool call leaves only a race to catch, and a moved source
 * surfaces as a 409 rather than as an unreviewed import.
 */
function confirmation(preview: ImportPreview) {
  return {
    expectedCommitSha: preview.source.commitSha,
    expectedSourceSha256: preview.source.sourceSha256,
    expectedRevisionSha256: preview.revisionSha256,
  };
}

/**
 * What both write tools report back, without the skill body or file contents. Provenance is
 * the skill's as stored: a re-import whose content is unchanged keeps the revision, and the
 * commit, it already had, so the previewed commit would claim a move that never happened.
 */
function importReport(skill: StoredSkill, preview: ImportPreview) {
  const { source, ...identity } = skill;
  return {
    skill: identity,
    source,
    files: preview.files.map((file) => file.path),
    totalBytes: preview.totalBytes,
    warnings: preview.warnings,
  };
}

const repoOwner = z
  .string()
  .min(1)
  .describe(
    "Repository owner. May contain `/` where the provider nests namespaces, as GitLab subgroups do."
  );
const repoName = z.string().min(1).describe("Repository name, a single path segment");
const importRef = z
  .string()
  .min(1)
  .optional()
  .describe("Branch, tag, or commit to read. Defaults to the repository's default branch.");

/** The analytics dashboard's window and scope filters, as the web dashboard offers them. */
const analyticsFilters = {
  days: z
    .literal(ANALYTICS_DAYS)
    .optional()
    .describe(
      `Days the report covers, ending now: ${ANALYTICS_DAYS.join(", ")}. Defaults to ` +
        `${DEFAULT_ANALYTICS_DAYS}.`
    ),
  scope: z
    .enum(ANALYTICS_SCOPES)
    .optional()
    .describe(
      "Which sessions count: human (started by a person, in the app or from Slack, Linear, or " +
        "GitHub), agent (spawned by another session), automation, or all. Sub-session spend " +
        `rolls up to the source that started the work only under all. Defaults to ` +
        `${DEFAULT_ANALYTICS_SCOPE}.`
    ),
};

/** One coherent dashboard snapshot for the filters, read with the token's analytics access. */
async function readDashboard(client: ControlPlaneClient, args: { days?: number; scope?: string }) {
  return parseResponse(
    dashboardSchema,
    await client.get("/analytics/dashboard", { days: args.days, scope: args.scope }),
    "analytics dashboard"
  );
}

export const TOOLS: ToolDefinition[] = [
  defineTool({
    name: "list_sessions",
    scopes: ["sessions.read"],
    title: "List sessions",
    readOnly: true,
    description:
      "List Open-Inspect sessions, newest first. Use to find a session id before reading its " +
      "events or diff. Filter by status to narrow to active or failed work.",
    inputSchema: {
      status: z
        .enum(["created", "active", "completed", "failed", "archived", "cancelled"])
        .optional()
        .describe("Only sessions in this status. In-flight work is `active`, not `running`."),
      limit: z.number().int().min(1).max(MAX_SESSION_LIMIT).optional(),
      offset: z.number().int().min(0).optional(),
    },
    run: (client, args) =>
      client.get("/sessions", {
        status: args.status,
        limit: args.limit ?? DEFAULT_SESSION_LIMIT,
        offset: args.offset,
      }),
  }),
  defineTool({
    name: "get_session",
    scopes: ["sessions.read"],
    title: "Read a session's state",
    readOnly: true,
    description:
      "Read one session's current state: its status, whether the agent is still processing, the " +
      "repository and base branch, the branch the agent works on (branchName), queued prompts, " +
      "and its artifacts, including any pull request it opened. Use to tell whether a session " +
      "is done and which branch to fetch. Omits the timeline; read that with " +
      "get_session_events. Sandbox editor and tunnel URLs are never returned to a token.",
    inputSchema: { session_id: sessionId },
    run: async (client, args) => {
      const snapshot = await client.get(`/sessions/${encodeURIComponent(args.session_id)}`);
      // The snapshot embeds the newest page of the timeline for the web client's first paint.
      // get_session_events pages through it properly, so repeating it here only costs context.
      if (typeof snapshot !== "object" || snapshot === null) return snapshot;
      const { timeline: _timeline, ...state } = snapshot as Record<string, unknown>;
      return state;
    },
  }),
  defineTool({
    name: "get_session_events",
    scopes: ["sessions.read"],
    title: "Read a session timeline",
    readOnly: true,
    description:
      "Read one session's event timeline — tool calls, agent output, errors. This is the " +
      "primary tool for working out what a session actually did and where it went wrong. Returns one page; pass the response's cursor back to continue.",
    inputSchema: {
      session_id: sessionId,
      limit: z.number().int().min(1).max(MAX_EVENT_LIMIT).optional(),
      cursor,
    },
    run: (client, args) =>
      client.get(`/sessions/${encodeURIComponent(args.session_id)}/events`, {
        limit: args.limit ?? DEFAULT_EVENT_LIMIT,
        cursor: args.cursor,
      }),
  }),
  defineTool({
    name: "get_session_messages",
    scopes: ["sessions.read"],
    title: "Read session messages",
    readOnly: true,
    description:
      "Read the prompt/response messages exchanged in one session, without the tool-call " +
      "detail that get_session_events includes.",
    inputSchema: {
      session_id: sessionId,
      limit: z.number().int().min(1).max(MAX_MESSAGE_LIMIT).optional(),
      cursor,
    },
    run: (client, args) =>
      client.get(`/sessions/${encodeURIComponent(args.session_id)}/messages`, {
        limit: args.limit,
        cursor: args.cursor,
      }),
  }),
  defineTool({
    name: "get_session_diff",
    scopes: ["sessions.read"],
    title: "List a session's changed files",
    readOnly: true,
    description:
      "Read the manifest of the latest working-tree diff a session produced: its revisionId " +
      "under current, and per repository the changed files with their id, path, and status. " +
      "The manifest carries no patches; read what changed in a file with get_session_diff_file. " +
      "current is null when the session has captured no diff.",
    inputSchema: { session_id: sessionId },
    run: (client, args) => client.get(`/sessions/${encodeURIComponent(args.session_id)}/diff`),
  }),
  defineTool({
    name: "get_session_diff_file",
    scopes: ["sessions.read"],
    title: "Read one file's patch",
    readOnly: true,
    description:
      "Read the patch for one file in a session's diff. Take revision_id and file_id from " +
      "get_session_diff; a revision the session has since replaced is refused, so read the " +
      "manifest again and use its current ids.",
    inputSchema: {
      session_id: sessionId,
      revision_id: z
        .string()
        .min(1)
        .describe("The diff revision, current.revisionId from get_session_diff"),
      file_id: z
        .string()
        .min(1)
        .describe("The file, current.repositories[].files[].id from get_session_diff"),
    },
    run: (client, args) =>
      client.getText(
        `/sessions/${encodeURIComponent(args.session_id)}/diff` +
          `/${encodeURIComponent(args.revision_id)}/files/${encodeURIComponent(args.file_id)}`
      ),
  }),
  defineTool({
    name: "create_session",
    scopes: ["sessions.create", "sessions.read", "sessions.collaborate"],
    alternatives: "repositories.use or environments.use for its target",
    targetNeeds: (_client, args) => ({
      needed: targetUse({
        repository: args.repo_owner !== undefined,
        environment: args.environment_id !== undefined,
      }),
      lookUp: [],
    }),
    title: "Start a session",
    readOnly: false,
    description:
      "Start a new coding session as the token's owner and send it its first prompt. The agent " +
      "runs in a cloud sandbox and can change code, run commands, push branches, and open pull " +
      "requests in the target repository. To hand off local work, push a branch and pass it as " +
      "branch so the session starts from it. Returns the sessionId; follow progress with " +
      "get_session and get_session_events, and steer with send_prompt. Target one repository " +
      "(repo_owner and repo_name, optionally branch) or one environment, not both; with neither, " +
      "the session has no repository. Not idempotent: if the call fails without returning a " +
      "sessionId, look for the session with list_sessions before creating another.",
    inputSchema: {
      prompt: promptContent,
      repo_owner: repoOwner.optional(),
      repo_name: repoName.optional(),
      branch: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Branch the session checks out and starts from. Defaults to the repository's default " +
            "branch. Needs repo_owner and repo_name."
        ),
      environment_id: z
        .string()
        .min(1)
        .optional()
        .describe("Environment (env_…) whose repositories the session starts with"),
      team_id: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Team (team_…) that will own the session, which the owner must belong to. Required " +
            "where the workspace requires a team on creation; omitted, the session is personal."
        ),
      visibility: sessionVisibilitySchema
        .optional()
        .describe("Who can see the session. Defaults to the team's default, or the workspace."),
      title: z.string().min(1).optional().describe("Display title for the session"),
      harness: harnessIdSchema
        .optional()
        .describe("Agent harness. Defaults to the installation's built-in harness."),
      model: z
        .string()
        .min(1)
        .optional()
        .describe("Model the session uses. Defaults to the installation's default model."),
      reasoning_effort: z
        .string()
        .min(1)
        .optional()
        .describe("Reasoning effort, where the selected model takes one"),
    },
    run: async (client, args) => {
      const created = z.object({ sessionId: z.string().min(1) }).safeParse(
        await client.post("/sessions", {
          repoOwner: args.repo_owner,
          repoName: args.repo_name,
          branch: args.branch,
          environmentId: args.environment_id,
          teamId: args.team_id,
          visibility: args.visibility,
          title: args.title,
          harness: args.harness,
          model: args.model,
          reasoningEffort: args.reasoning_effort,
        } satisfies CreateSessionRequest)
      );
      if (!created.success) {
        throw new Error("Control plane returned an unrecognized session creation response");
      }
      const { sessionId: id } = created.data;
      try {
        const prompt = await sendPrompt(client, id, { content: args.prompt });
        return { sessionId: id, prompt };
      } catch (cause) {
        // The session exists either way. Name it, so the model works with this session rather
        // than starting a second one.
        const reason = cause instanceof Error ? cause.message : String(cause);
        // Only an HTTP answer says the control plane refused the prompt. A timeout or a dropped
        // connection can come after the prompt was queued, and resending it would repeat the work.
        if (cause instanceof ControlPlaneError && cause.status !== null) {
          throw new Error(
            `Session ${id} was created, but its first prompt was not sent: ${reason}. Send it ` +
              "with send_prompt rather than creating another session."
          );
        }
        throw new Error(
          `Session ${id} was created, but whether its first prompt arrived is unknown: ${reason}. ` +
            "It may already be queued, so read the session with get_session before sending it " +
            "again with send_prompt, and do not create another session."
        );
      }
    },
  }),
  defineTool({
    name: "send_prompt",
    scopes: ["sessions.read", "sessions.collaborate"],
    title: "Send a prompt to a session",
    readOnly: false,
    description:
      "Send a follow-up prompt to an existing session as the token's owner, to steer or extend " +
      "its work. It queues behind any prompt the session is already processing. Returns the " +
      "messageId. Works only on sessions the owner may collaborate on.",
    inputSchema: {
      session_id: sessionId,
      content: promptContent,
      model: z
        .string()
        .min(1)
        .optional()
        .describe("Model for this prompt. Defaults to the session's model."),
      reasoning_effort: z
        .string()
        .min(1)
        .optional()
        .describe("Reasoning effort for this prompt, where the model takes one"),
    },
    run: (client, args) =>
      sendPrompt(client, args.session_id, {
        content: args.content,
        model: args.model,
        reasoningEffort: args.reasoning_effort,
      }),
  }),
  // Session lifecycle. Each write changes the session's state in place, where every later reader
  // sees it, so each is marked destructive, though archiving and renaming can be undone.
  defineTool({
    name: "stop_session",
    scopes: ["sessions.read", "sessions.lifecycle"],
    title: "Stop a session's current prompt",
    readOnly: false,
    destructive: true,
    description:
      "Stop the prompt a session is processing, as the web UI's stop button does: the agent is " +
      "interrupted where it stands and that prompt ends unsuccessfully. Prompts queued behind it " +
      "still run, and the session stays open for more. Returns status stopping, whether or not " +
      "anything was running; check with get_session that it is no longer processing.",
    inputSchema: { session_id: sessionId },
    run: (client, args) => client.post(`/sessions/${encodeURIComponent(args.session_id)}/stop`, {}),
  }),
  defineTool({
    name: "archive_session",
    scopes: ["sessions.read", "sessions.lifecycle"],
    title: "Archive a session",
    readOnly: false,
    destructive: true,
    description:
      "Archive a session, moving it out of the active list and shutting down its sandbox with " +
      "its state preserved. Refused with 409 while a prompt is processing or queued, and for a " +
      "cancelled session. stop_session ends only the current prompt and the queue then runs, so " +
      "wait until get_session shows nothing processing or queued before archiving. Returns the " +
      "outcome: archived, or already_archived. Undo with unarchive_session.",
    inputSchema: { session_id: sessionId },
    run: (client, args) =>
      client.post(`/sessions/${encodeURIComponent(args.session_id)}/archive`, {}),
  }),
  defineTool({
    name: "unarchive_session",
    scopes: ["sessions.read", "sessions.lifecycle"],
    title: "Restore an archived session",
    readOnly: false,
    destructive: true,
    description:
      "Restore an archived session to the status its messages imply, such as completed, or " +
      "failed when its last prompt was stopped, so it can be prompted again. Starts no work by " +
      "itself. Refused with 409 when the session is not archived. Returns the restored status.",
    inputSchema: { session_id: sessionId },
    run: (client, args) =>
      client.post(`/sessions/${encodeURIComponent(args.session_id)}/unarchive`, {}),
  }),
  defineTool({
    name: "rename_session",
    scopes: ["sessions.read", "sessions.lifecycle"],
    title: "Rename a session",
    readOnly: false,
    destructive: true,
    description:
      "Replace a session's display title, as everyone who can see the session will read it. " +
      "Returns the stored title.",
    inputSchema: {
      session_id: sessionId,
      title: z
        .string()
        // Trimmed and capped as the control plane stores it, so a bad title fails here.
        .trim()
        .min(1)
        .max(MAX_SESSION_TITLE_LENGTH)
        .describe("The new title"),
    },
    run: (client, args) =>
      client.patch(`/sessions/${encodeURIComponent(args.session_id)}/title`, {
        title: args.title,
      }),
  }),
  // Child sessions: the sessions an agent spawned from a parent session to work in parallel.
  defineTool({
    name: "list_session_children",
    scopes: ["sessions.read"],
    title: "List a session's child sessions",
    readOnly: true,
    description:
      "List the child sessions an agent spawned from a session, with each child's status, " +
      "title, and repository. Lists direct children only, and only those the token's owner can " +
      "see. Read one with get_session_child, or its timeline with get_session_events.",
    inputSchema: { session_id: sessionId },
    run: (client, args) => client.get(`/sessions/${encodeURIComponent(args.session_id)}/children`),
  }),
  defineTool({
    name: "get_session_child",
    scopes: ["sessions.read"],
    title: "Read a child session's progress",
    readOnly: true,
    description:
      "Read one child session of a parent: its status, whether a prompt is unfinished, its " +
      "artifacts, and its last few events. Optionally include the child's final response, and " +
      "a page of its event trajectory: its most recent events, in the order they happened. Pass " +
      "the response's trajectory.cursor back for the events before them.",
    inputSchema: {
      session_id: sessionId.describe("The parent session's id"),
      child_id: z
        .string()
        .min(1)
        .describe("The child session's id, children[].id from list_session_children"),
      include_result: z
        .boolean()
        .optional()
        .describe("Include the child's final response, once it has finished a prompt"),
      include_trajectory: z
        .boolean()
        .optional()
        .describe("Include one page of the child's event trajectory"),
      trajectory_limit: z
        .number()
        .int()
        .min(1)
        // Capped as get_session_events pages are, below what the route serves: a page of events
        // is all context the model has to hold.
        .max(MAX_EVENT_LIMIT)
        .optional()
        .describe(
          `Events per trajectory page, defaulting to ${DEFAULT_CHILD_TRAJECTORY_EVENT_LIMIT}. ` +
            "Implies include_trajectory."
        ),
      trajectory_cursor: z
        .string()
        .min(1)
        .optional()
        .describe("trajectory.cursor from the previous page. Implies include_trajectory."),
    },
    run: (client, args) => {
      // The route ignores a page size or cursor unless the trajectory is included, which would
      // answer a request for the next page with no page at all.
      const trajectory =
        args.include_trajectory ||
        args.trajectory_limit !== undefined ||
        args.trajectory_cursor !== undefined;
      const include = [
        ...(args.include_result ? ["result"] : []),
        ...(trajectory ? ["trajectory"] : []),
      ];
      return client.get(
        `/sessions/${encodeURIComponent(args.session_id)}` +
          `/children/${encodeURIComponent(args.child_id)}`,
        {
          include: include.length > 0 ? include.join(",") : undefined,
          trajectoryLimit: args.trajectory_limit,
          trajectoryCursor: args.trajectory_cursor,
        }
      );
    },
  }),
  defineTool({
    name: "list_automations",
    scopes: ["automations.read"],
    title: "List automations",
    readOnly: true,
    description:
      "List the installation's automations with their trigger, targets, and last few " +
      "invocations. Use to find an automation id before triggering one or reading its runs, and " +
      "to see which automations are enabled. Returns one page; pass the response's nextCursor " +
      "back to continue.",
    inputSchema: {
      search: z
        // Trimmed, and blank refused: the route trims this itself and drops the
        // filter when nothing is left, which would answer a blank search with a
        // full unfiltered page that reads as a filtered one. Capped where the
        // route caps it, so an over-long needle fails here rather than as a 400.
        .string()
        .trim()
        .min(1)
        .max(MAX_AUTOMATION_NAME_LENGTH)
        .optional()
        .describe("Only automations whose name contains this text, case-insensitively"),
      repo_owner: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Only automations targeting this owner. May contain `/` where the provider nests " +
            "namespaces, as GitLab subgroups do."
        ),
      repo_name: z
        .string()
        .min(1)
        .optional()
        .describe("Only automations targeting this repository name. Usable without repo_owner."),
      limit: z.number().int().min(1).max(MAX_AUTOMATION_LIST_PAGE_SIZE).optional(),
      cursor,
    },
    run: (client, args) =>
      client.get("/automations", {
        search: args.search,
        repoOwner: args.repo_owner,
        repoName: args.repo_name,
        limit: args.limit,
        cursor: args.cursor,
      }),
  }),
  defineTool({
    name: "list_automation_invocations",
    scopes: ["automations.read"],
    title: "List automation invocations",
    readOnly: true,
    description:
      "List one automation's recent invocations, newest first: one per firing, each with the " +
      "child runs it launched, one per target. Use to check whether an automation fired, " +
      "skipped, or failed. A skipped invocation launched nothing and has no runs. Read one " +
      "child run with get_automation_run, passing invocations[].runs[].id.",
    inputSchema: {
      automation_id: automationId,
      limit: z.number().int().min(1).max(MAX_AUTOMATION_INVOCATION_LIST_LIMIT).optional(),
    },
    run: (client, args) =>
      client.get(`/automations/${encodeURIComponent(args.automation_id)}/invocations`, {
        limit: args.limit,
      }),
  }),
  defineTool({
    name: "get_automation_run",
    scopes: ["automations.read"],
    title: "Read one automation run",
    readOnly: true,
    description:
      "Read one child run of an automation: a single target's launch within an invocation, " +
      "with its status, failure reason, and the session it ran in. An invocation id is not a " +
      "run id. Pair with get_session_events on the run's sessionId to see what it actually did.",
    inputSchema: {
      automation_id: automationId,
      run_id: z
        .string()
        .min(1)
        .describe(
          "Child run id: invocations[].runs[].id from list_automation_invocations, or runs[].id " +
            "from trigger_automation"
        ),
    },
    run: (client, args) =>
      client.get(
        `/automations/${encodeURIComponent(args.automation_id)}` +
          `/runs/${encodeURIComponent(args.run_id)}`
      ),
  }),
  defineTool({
    name: "create_automation",
    scopes: ["automations.create", "sessions.create"],
    alternatives: "repositories.use or environments.use for its targets",
    targetNeeds: (_client, args) => ({
      needed: targetUse({
        repository: (args.repositories?.length ?? 0) > 0,
        environment: (args.environment_ids?.length ?? 0) > 0,
      }),
      lookUp: [],
    }),
    title: "Create an automation",
    readOnly: false,
    description:
      "Create an automation: saved instructions the installation runs on a cron schedule, or " +
      "when a GitHub, Linear, Slack, Sentry, or webhook event arrives — a sentry trigger " +
      "additionally needs the sentry_client_secret. It is created enabled, " +
      "so a schedule automation starts firing at the next occurrence of its cron — give it the " +
      "schedule it should keep rather than creating it and fixing the cron afterwards, which " +
      "no tool here can do. Returns the stored automation, whose id trigger_automation " +
      "takes, and for a webhook trigger the key that calls it, which is shown this once only. " +
      "Targets have to be repositories and environments the owner may already use.",
    inputSchema: {
      team_id: createAutomationRequestSchema.shape.teamId.describe(
        "Team (team_…) that will own the automation, which the owner must belong to. Required " +
          "where the workspace requires a team on creation; omitted, the automation is personal."
      ),
      name: z
        .string()
        .min(1)
        .max(MAX_AUTOMATION_NAME_LENGTH)
        .describe("Display name, as the dashboard lists it"),
      instructions: z
        .string()
        .min(1)
        .max(MAX_AUTOMATION_INSTRUCTIONS_LENGTH)
        .describe("The prompt every run of this automation executes"),
      trigger_type: automationTriggerTypeSchema
        .optional()
        .describe("What starts a run. Defaults to schedule."),
      schedule_cron: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Five-field cron expression. Required by a schedule trigger and refused on every other."
        ),
      schedule_tz: z
        .string()
        .min(1)
        .optional()
        .describe(
          "IANA timezone the cron is read in, such as Europe/Berlin. Defaults to UTC, which is " +
            "rarely the hour a person means — pass the owner's timezone when the run time matters."
        ),
      event_type: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Event that starts a run, such as pull_request.opened. Required by the event-driven " +
            "trigger types, which name the events they accept when one is wrong."
        ),
      trigger_config: triggerConfigSchema
        .optional()
        .describe("Conditions an event must match to start a run. Event-driven triggers only."),
      sentry_client_secret: sentryClientSecretSchema
        .optional()
        .describe(
          "Sentry's client secret for the webhook it will call, from the Sentry integration " +
            "that sends the events. A sentry trigger is refused without it; every other trigger " +
            "ignores it. Stored encrypted and never read back."
        ),
      repositories: z
        .array(
          z.object({
            repo_owner: repoOwner,
            repo_name: repoName,
            base_branch: z
              .string()
              .min(1)
              .optional()
              .describe("Branch each run starts from. Defaults to the repository's own default."),
          })
        )
        .max(MAX_AUTOMATION_REPOSITORIES)
        .optional()
        .describe(
          "Repositories to run against, one session each. A repository-scoped event trigger " +
            "takes exactly one; fanning out over several requires a schedule trigger."
        ),
      environment_ids: z
        .array(z.string().min(1))
        .optional()
        .describe("Environments (env_…) to fan out over, one workspace session each"),
      harness: harnessIdSchema
        .optional()
        .describe("Agent harness each run uses. Defaults to the installation's built-in harness."),
      model: z
        .string()
        .min(1)
        .optional()
        .describe("Model each run uses. Defaults to the installation's default model."),
      reasoning_effort: z
        .string()
        .min(1)
        .optional()
        .describe("Reasoning effort, where the selected model takes one"),
      max_concurrent_runs: createAutomationRequestSchema.shape.maxConcurrentRuns.describe(
        `Scheduled and manual firings allowed in flight at once (1–${MAX_AUTOMATION_CONCURRENT_RUNS}), ` +
          "counting a firing that fans out over several targets once. At the limit a scheduled " +
          "firing is skipped and trigger_automation is refused. Recurring schedules only; " +
          "defaults to 1, one at a time."
      ),
      cancel_in_progress: createAutomationRequestSchema.shape.cancelInProgress.describe(
        "GitHub event triggers only. When true, an event for a pull request, issue or workflow " +
          "run that already has a run in progress stops that run and starts a new one, instead " +
          "of being skipped. Defaults to false."
      ),
      commit_status_context: createAutomationRequestSchema.shape.commitStatusContext.describe(
        "GitHub PR Opened, PR Updated or PR Ready for Review triggers only. Name of a commit " +
          "status (for example open-inspect) each run posts on the pull request's head commit: " +
          "pending while it runs, then success or failure, so branch protection can require it. " +
          "Omit to post none."
      ),
    },
    run: (client, args) => {
      const triggerType = args.trigger_type;
      const scheduleCron = args.schedule_cron;
      // The control plane demands a timezone alongside a cron and refuses both
      // on an event trigger, so the default applies only where one is required
      // — defaulting unconditionally would turn a missing field into a 400.
      const scheduleTz =
        args.schedule_tz ??
        ((triggerType ?? "schedule") === "schedule" && scheduleCron !== undefined
          ? "UTC"
          : undefined);
      const repositories = args.repositories?.map((repository) => ({
        repoOwner: repository.repo_owner,
        repoName: repository.repo_name,
        baseBranch: repository.base_branch ?? null,
      }));

      // Undefined fields drop out of the serialized body, which is what keeps
      // an omitted argument an omission rather than an explicitly empty value.
      return client.post("/automations", {
        teamId: args.team_id,
        name: args.name,
        instructions: args.instructions,
        triggerType,
        scheduleCron,
        scheduleTz,
        eventType: args.event_type,
        triggerConfig: args.trigger_config,
        sentryClientSecret: args.sentry_client_secret,
        repositories,
        environmentIds: args.environment_ids,
        harness: args.harness,
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        maxConcurrentRuns: args.max_concurrent_runs,
        cancelInProgress: args.cancel_in_progress,
        commitStatusContext: args.commit_status_context,
      } satisfies CreateAutomationRequest);
    },
  }),
  defineTool({
    name: "trigger_automation",
    scopes: ["automations.trigger.own", "sessions.create"],
    targetNeeds: async (client, args, grant) => {
      // Holding both use permissions, whatever the targets are, there is nothing to find out.
      if (grant.includes("repositories.use") && grant.includes("environments.use")) {
        return NO_FURTHER_NEEDS;
      }
      // Without automations.read the automation cannot be read, so ask for that; once granted,
      // the next call reads it and asks for the use permission its targets need.
      if (!grant.includes("automations.read")) {
        return { needed: [], lookUp: ["automations.read"] };
      }
      try {
        const found = automationTargetsSchema.safeParse(
          await client.get(`/automations/${encodeURIComponent(args.automation_id)}`)
        );
        if (!found.success) return NO_FURTHER_NEEDS;
        const needed = targetUse({
          repository: found.data.automation.repositories.length > 0,
          environment: found.data.automation.environmentIds.length > 0,
        });
        return { needed, lookUp: [] };
      } catch {
        // Not readable to this owner, or gone: the trigger route says so.
        return NO_FURTHER_NEEDS;
      }
    },
    alternatives:
      "automations.trigger.any in place of automations.trigger.own for an automation you do not " +
      "run, and repositories.use or environments.use for its targets",
    title: "Run an automation now",
    readOnly: false,
    description:
      "Start one invocation of an automation immediately, outside its schedule. Returns the " +
      "invocationId and its child runs, one per target; read a run with get_automation_run " +
      "using runs[].id, or its session with get_session_events on the run's sessionId. The run " +
      "uses no permission the token was not granted, even where the automation's owner holds " +
      "it. The schedule is untouched — a manual run is an extra run, not a replacement for the " +
      "next scheduled one. Fails with 409 while the automation already has as many firings " +
      "in progress as its concurrent run limit allows (one by default; a firing counts once " +
      "however many child runs it has), and does not queue behind them.",
    inputSchema: { automation_id: automationId },
    run: (client, args) =>
      client.post(`/automations/${encodeURIComponent(args.automation_id)}/trigger`, {}),
  }),
  defineTool({
    name: "list_skills",
    scopes: ["skills.read"],
    title: "List managed skills",
    readOnly: true,
    description:
      "List the installation's managed skills alphabetically. Use to find a skill id before " +
      "updating it, to see which skills are enabled, and to see which repository each was " +
      "imported from. Returns one page; pass the response's nextCursor back to continue.",
    inputSchema: {
      limit: z.number().int().min(1).max(SKILL_LIST_PAGE_SIZE).optional(),
      cursor,
    },
    run: (client, args) =>
      client.get("/skills", {
        limit: args.limit,
        cursor: args.cursor,
      }),
  }),
  defineTool({
    name: "import_skill_from_git",
    scopes: ["skills.read", "skills.manage"],
    title: "Create a skill from a repository",
    readOnly: false,
    description:
      "Create a managed skill from a SKILL.md in a Git repository. Previews the source and " +
      "stores it in one step. Fails if a skill of that name already exists — use " +
      "update_skill_from_git to re-import that one instead. The skill is created enabled, but " +
      "its assignments are what decide which sessions load it.",
    inputSchema: {
      repo_owner: repoOwner,
      repo_name: repoName,
      ref: importRef,
      subdirectory: z
        .string()
        .optional()
        .describe("Directory holding SKILL.md, relative to the repository root"),
      name: z
        .string()
        .optional()
        .describe("Overrides the name derived from the source's own frontmatter"),
      assignments: z
        .array(
          z.union([
            z.object({ type: z.literal("global") }),
            z.object({
              type: z.literal("repository"),
              repository: z.object({ repoOwner, repoName }),
            }),
            z.object({ type: z.literal("environment"), environmentId: z.string().min(1) }),
          ])
        )
        .optional()
        .describe(
          "Where the skill applies. Omitted, it is stored unassigned and no session loads it."
        ),
    },
    run: async (client, args) => {
      const request = {
        source: {
          repository: { repoOwner: args.repo_owner, repoName: args.repo_name },
          ref: args.ref ?? null,
          subdirectory: args.subdirectory ?? null,
        },
        name: args.name ?? null,
      } satisfies z.input<typeof skillImportPreviewInputSchema>;

      const preview = parseResponse(
        importPreviewSchema,
        await client.post("/skills/import/preview", request),
        "import preview"
      );
      if (!preview.nameAvailable) {
        // Importing would 409 on the name. Say which tool takes it from here
        // rather than making the model read that out of a status code.
        throw new Error(
          `A skill named "${preview.name}" already exists. Find its id with list_skills and ` +
            "call update_skill_from_git to re-import it, or pass a different name."
        );
      }

      const imported = await client.post("/skills/import", {
        ...request,
        assignments: args.assignments ?? [],
        ...confirmation(preview),
      } satisfies z.input<typeof importSkillInputSchema>);
      return importReport(parseResponse(skillReadSchema, imported, "skill").skill, preview);
    },
  }),
  defineTool({
    name: "update_skill_from_git",
    scopes: ["skills.read", "skills.manage"],
    title: "Update a skill from its repository",
    readOnly: false,
    // Not additive: this moves the skill's current revision, and that is what
    // future sessions load. The old revision surviving in the history makes it
    // recoverable, not additive.
    destructive: true,
    description:
      "Re-import an existing skill from the repository it was imported from, adding a revision " +
      "with whatever the source says now. The repository and subdirectory come from the skill's " +
      "recorded provenance; only the ref may move. Reports revisionCreated false when the source " +
      "had not changed. Fails on a skill that was authored in the editor rather than imported.",
    inputSchema: {
      skill_id: z.string().min(1).describe("Skill id, as returned by list_skills"),
      ref: importRef,
    },
    run: async (client, args) => {
      const skillId = encodeURIComponent(args.skill_id);
      const ref = args.ref ?? null;

      // Read the revision first: it is the If-Match the re-import needs, and
      // pinning it here means a concurrent edit fails the write rather than
      // silently losing itself in a new revision.
      const current = parseResponse(
        skillReadSchema,
        await client.get(`/skills/${skillId}`),
        "skill"
      ).skill;
      const preview = parseResponse(
        importPreviewSchema,
        await client.post(`/skills/${skillId}/reimport/preview`, {
          ref,
        } satisfies z.input<typeof reimportSkillPreviewInputSchema>),
        "import preview"
      );

      const applied = parseResponse(
        reimportResultSchema,
        await client.post(
          `/skills/${skillId}/reimport`,
          { ref, ...confirmation(preview) } satisfies z.input<typeof reimportSkillInputSchema>,
          { headers: { "If-Match": `"${current.currentRevisionId}"` } }
        ),
        "re-import result"
      );
      return {
        ...importReport(applied.skill, preview),
        previousRevisionId: current.currentRevisionId,
        revisionCreated: applied.revisionCreated,
      };
    },
  }),
  // Analytics: the web dashboard's Cost and Reliability tabs, over the sessions the owner can see.
  defineTool({
    name: "get_cost_analytics",
    scopes: ["analytics.read"],
    title: "Read cost analytics",
    readOnly: true,
    description:
      "Read what Open-Inspect sessions cost over a window, from the Analytics Cost tab: " +
      "total spend and spend per session, a monthly run rate, cache hit ratio, tokens, spend " +
      "per UTC day by source, and a by-source table (runs, spend, share, spend per run, turn " +
      "error rate, and change against the equally long window before). A source is what " +
      "started the work: user, slack-bot, linear-bot, github-review, github-mention, " +
      "automation (one row per automation), or agent. Amounts are US dollars and rates are " +
      "fractions. Counts only sessions the token's owner can see.",
    inputSchema: analyticsFilters,
    run: async (client, args) => costReport(await readDashboard(client, args)),
  }),
  defineTool({
    name: "get_reliability_analytics",
    scopes: ["analytics.read"],
    title: "Read reliability analytics",
    readOnly: true,
    description:
      "Read how often agent turns failed over a window, from the Analytics Reliability tab: " +
      "turn error rate, spend on failed turns, automation run failure rate, error rate per " +
      "UTC day by source, the top failure reasons, a by-source table with the change in error " +
      "rate against the equally long window before, and the latest failed turns with their " +
      "session ids. A turn is one prompt's run; it fails when it ends in an error, including a " +
      "stop or cancellation. Read a failed session with get_session_events. Amounts are US " +
      "dollars and rates are fractions. Counts only sessions the token's owner can see.",
    inputSchema: analyticsFilters,
    run: async (client, args) => reliabilityReport(await readDashboard(client, args)),
  }),
];
