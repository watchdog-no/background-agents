/**
 * Skill tools: listing managed skills, and creating or updating one from a Git repository.
 */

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
import { z } from "zod";
import {
  cursor,
  defineTool,
  parseResponse,
  repoName,
  repoOwner,
  type ToolDefinition,
} from "./definition";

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

const importRef = z
  .string()
  .min(1)
  .optional()
  .describe("Branch, tag, or commit to read. Defaults to the repository's default branch.");

export const SKILL_TOOLS: ToolDefinition[] = [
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
];
