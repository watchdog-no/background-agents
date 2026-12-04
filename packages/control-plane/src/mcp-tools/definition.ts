/**
 * How a tool is written: the shape the registry holds, the one place a tool's typed handler is
 * erased into it, and the arguments tools in more than one module take. Kept apart from the
 * registry so the tools can live in more than one module.
 */

import type { PermissionId } from "@open-inspect/shared/rbac";
import type { PersonalAccessTokenGrantablePermission } from "@open-inspect/shared/types/personal-access-tokens";
import { z } from "zod";
import type { ControlPlaneClient } from "./client";
import { listed, NO_FURTHER_NEEDS, type ToolNeeds } from "./permissions";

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
  /** See `ToolNeeds.alongside`: asked for only when a call is challenged for something else. */
  askAlongside?: readonly PersonalAccessTokenGrantablePermission[];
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
export function defineTool<const Shape extends z.ZodRawShape>(
  spec: ToolSpec<Shape>
): ToolDefinition {
  const schema = z.object(spec.inputSchema);
  const { alternatives, targetNeeds, askAlongside, ...rest } = spec;
  return {
    ...rest,
    requires: alternatives ? `${listed(spec.scopes)}, plus ${alternatives}` : listed(spec.scopes),
    needs: async (client, args, grant) => {
      const parsed = schema.safeParse(args);
      if (!parsed.success) return null;
      const further = targetNeeds
        ? await targetNeeds(client, parsed.data, grant)
        : NO_FURTHER_NEEDS;
      return {
        needed: [...spec.scopes, ...further.needed],
        lookUp: further.lookUp,
        ...(askAlongside ? { alongside: askAlongside } : {}),
      };
    },
    run: async (client, args) => spec.run(client, schema.parse(args)),
  };
}

/** Parse a control-plane response with `schema`, naming `what` when it does not match. */
export function parseResponse<Schema extends z.ZodType>(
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

// Arguments more than one module's tools take.

/** Every paged tool takes the same continuation argument. */
export const cursor = z
  .string()
  .optional()
  .describe("Continuation cursor from a previous page of this same call");

export const repoOwner = z
  .string()
  .min(1)
  .describe(
    "Repository owner. May contain `/` where the provider nests namespaces, as GitLab subgroups do."
  );
export const repoName = z.string().min(1).describe("Repository name, a single path segment");
