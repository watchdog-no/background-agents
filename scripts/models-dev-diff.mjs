#!/usr/bin/env node
/**
 * Compare the in-repo MODEL_CATALOG with the models.dev catalog and print what is
 * missing, deprecated, superseded as the default, or drifted. Read-only: it never edits the repository.
 *
 *   node scripts/models-dev-diff.mjs [--json] [--source <api.json>] [--days <n>]
 *
 * Used by docs/prompts/sync-models-from-models-dev.md.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const MODELS_DEV_URL = "https://models.dev/api.json?type=all";
const DEFAULT_RECENT_WINDOW_DAYS = 120;
const MS_PER_DAY = 86_400_000;
// Dated pins and rolling aliases of a model that is already listed by its plain ID.
const ALIAS_SUFFIX = /(-\d{8}|-\d{4}-\d{2}-\d{2}|-latest)$/u;
// Same model behind a free/contributor gateway tier; not something we curate.
const TIER_SUFFIX = /(-free|-contributor(-free)?)$/u;
// Only these gateways forward the models.dev effort list to the model; for every other
// provider the catalog's efforts are our own contract, so drift there is advisory.
const EFFORT_PASSTHROUGH_PROVIDERS = new Set(["opencode", "opencode-go"]);
// models.dev marks pre-release models "alpha" or "beta".
const PREVIEW_STATUSES = new Set(["alpha", "beta"]);
const NON_CHAT_TYPES = new Set([
  "image",
  "video",
  "embedding",
  "speech",
  "transcription",
  "reranking",
  "realtime",
  "decision",
]);

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function requireOperand(argv, index, flag) {
  if (index >= argv.length || argv[index].startsWith("--"))
    throw new Error(`${flag} requires a value`);
  return argv[index];
}

function parseArgs(argv) {
  const args = { json: false, source: null, days: DEFAULT_RECENT_WINDOW_DAYS };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") args.json = true;
    else if (argv[i] === "--source") args.source = requireOperand(argv, ++i, "--source");
    else if (argv[i] === "--days") args.days = Number(requireOperand(argv, ++i, "--days"));
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (!Number.isFinite(args.days) || args.days <= 0) throw new Error("--days must be positive");
  return args;
}

/** Bundle the TypeScript catalog on the fly so this never reads a stale dist/. */
async function loadCatalog() {
  const { outputFiles } = await build({
    entryPoints: [path.join(repoRoot, "packages/shared/src/models.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  const code = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
  return (await import(code)).MODEL_CATALOG;
}

async function loadModelsDev(source) {
  const raw = source
    ? await readFile(source)
    : Buffer.from(await (await fetch(MODELS_DEV_URL)).arrayBuffer());
  return {
    data: JSON.parse(raw.toString("utf8")),
    sha256: createHash("sha256").update(raw).digest("hex"),
  };
}

function efforts(model) {
  const option = (model.reasoning_options ?? []).find((o) => o.type === "effort");
  return option?.values ?? null;
}

function summarize(providerId, model) {
  return {
    id: `${providerId}/${model.id}`,
    name: model.name,
    family: model.family ?? null,
    released: model.release_date ?? null,
    efforts: efforts(model),
    reasoning: Boolean(model.reasoning),
    contextTokens: model.limit?.context ?? null,
    cost: model.cost ? { input: model.cost.input, output: model.cost.output } : null,
    canonical: model.canonical_model_id ?? null,
    duplicateOf: null,
    description: model.description ?? null,
  };
}

function isEligible(model) {
  return (
    model.status !== "deprecated" &&
    !NON_CHAT_TYPES.has(model.type) &&
    model.tool_call === true &&
    (model.modalities?.output ?? ["text"]).includes("text")
  );
}

function isStableRelease(upstreamId, model) {
  return (
    !ALIAS_SUFFIX.test(upstreamId) &&
    !TIER_SUFFIX.test(upstreamId) &&
    !PREVIEW_STATUSES.has(model.status) &&
    isEligible(model)
  );
}

/**
 * Newest stable same-family model. Previews are excluded because a default or a retirement
 * mapping must never point at one. Pass `since` to require a strictly newer release (a default
 * upgrade); omit it to accept any sibling (a replacement for a deprecated model).
 */
function newestInFamily(upstream, providerId, family, since, implemented) {
  const sinceAt = since === undefined ? -Infinity : Date.parse(since);
  let best = null;
  for (const [upstreamId, model] of Object.entries(upstream.models)) {
    const releasedAt = Date.parse(model.release_date ?? "");
    if (model.family !== family || !Number.isFinite(releasedAt)) continue;
    if (!isStableRelease(upstreamId, model) || !(releasedAt > sinceAt)) continue;
    if (!best || releasedAt > best.releasedAt) {
      const id = `${providerId}/${upstreamId}`;
      best = { id, released: model.release_date, releasedAt, implemented: implemented.has(id) };
    }
  }
  if (!best) return null;
  const { releasedAt: _releasedAt, ...result } = best;
  return result;
}

function sameEfforts(a, b) {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

function analyze(catalog, modelsDev, days) {
  const cutoff = Date.now() - days * MS_PER_DAY;
  const implemented = new Map(
    catalog.flatMap((group) => group.models.map((model) => [model.id, { group, model }]))
  );
  const providers = [...new Set([...implemented.keys()].map((id) => id.split("/")[0]))];

  const report = { providers: [], untrackedProviders: [] };
  for (const providerId of providers) {
    const upstream = modelsDev[providerId];
    const group = catalog.find((g) => g.models[0].id.startsWith(`${providerId}/`));
    const entry = {
      provider: providerId,
      category: group.category,
      enabledByDefault: group.enabledByDefault,
      inModelsDev: Boolean(upstream),
      implementedCount: group.models.length,
      upstreamCount: upstream ? Object.keys(upstream.models).length : 0,
      newCandidates: [],
      skippedUpstream: { alias: 0, tier: 0, deprecated: 0, ineligible: 0, old: 0 },
      missingUpstream: [],
      deprecatedUpstream: [],
      effortDrift: [],
    };
    report.providers.push(entry);
    if (!upstream) continue;

    const defaultModel = group.models.find((model) => model.default);
    const defaultUpstream = defaultModel?.id.slice(providerId.length + 1);
    const defaultFound = defaultUpstream ? upstream.models[defaultUpstream] : undefined;
    if (defaultModel && defaultFound?.family) {
      const newer = newestInFamily(
        upstream,
        providerId,
        defaultFound.family,
        defaultFound.release_date,
        implemented
      );
      if (newer) report.defaultNewer = { id: defaultModel.id, family: defaultFound.family, newer };
    }

    const newestByFamily = new Map();
    for (const model of group.models) {
      const found = upstream.models[model.id.slice(providerId.length + 1)];
      const releasedAt = Date.parse(found?.release_date ?? "");
      if (found?.family && Number.isFinite(releasedAt)) {
        const prior = newestByFamily.get(found.family);
        if (prior === undefined || releasedAt > prior) newestByFamily.set(found.family, releasedAt);
      }
    }

    for (const model of group.models) {
      const upstreamId = model.id.slice(providerId.length + 1);
      const found = upstream.models[upstreamId];
      if (!found) {
        entry.missingUpstream.push(model.id);
        continue;
      }
      if (found.status === "deprecated") {
        entry.deprecatedUpstream.push({
          id: model.id,
          family: found.family ?? null,
          suggestedReplacement: found.family
            ? newestInFamily(upstream, providerId, found.family, undefined, implemented)
            : null,
        });
      }
      const have = model.reasoning?.efforts ?? null;
      const want = efforts(found);
      if (!sameEfforts(have, want)) {
        entry.effortDrift.push({
          id: model.id,
          catalog: have,
          modelsDev: want,
          authoritative: EFFORT_PASSTHROUGH_PROVIDERS.has(providerId),
        });
      }
    }

    for (const [upstreamId, model] of Object.entries(upstream.models)) {
      const id = `${providerId}/${upstreamId}`;
      if (implemented.has(id)) continue;
      if (ALIAS_SUFFIX.test(upstreamId)) entry.skippedUpstream.alias++;
      else if (TIER_SUFFIX.test(upstreamId)) entry.skippedUpstream.tier++;
      else if (model.status === "deprecated") entry.skippedUpstream.deprecated++;
      else if (!isEligible(model)) entry.skippedUpstream.ineligible++;
      else {
        const released = model.release_date ?? "";
        const releasedAt = Date.parse(released);
        const recent = releasedAt >= cutoff;
        const newestInFamily = model.family ? newestByFamily.get(model.family) : undefined;
        const newerThanFamily = newestInFamily !== undefined && releasedAt > newestInFamily;
        if (!recent && !newerThanFamily) {
          entry.skippedUpstream.old++;
          continue;
        }
        const candidate = summarize(providerId, model);
        if (candidate.canonical && implemented.has(candidate.canonical)) {
          candidate.duplicateOf = candidate.canonical;
        }
        entry.newCandidates.push({
          ...candidate,
          why: [
            recent && `released within ${days}d`,
            newerThanFamily && "newer than shipped family member",
          ].filter(Boolean),
        });
      }
    }
    entry.newCandidates.sort((a, b) => (b.released ?? "").localeCompare(a.released ?? ""));
  }

  for (const [providerId, provider] of Object.entries(modelsDev)) {
    if (providers.includes(providerId)) continue;
    const recent = Object.values(provider.models).filter(
      (m) => isEligible(m) && Date.parse(m.release_date) >= cutoff
    ).length;
    if (recent > 0) {
      report.untrackedProviders.push({
        provider: providerId,
        name: provider.name,
        recentModels: recent,
        env: provider.env,
      });
    }
  }
  report.untrackedProviders.sort((a, b) => b.recentModels - a.recentModels);
  return report;
}

function render(report, meta) {
  const lines = [
    `# models.dev vs MODEL_CATALOG`,
    "",
    `Source SHA-256: ${meta.sha256}`,
    `Retrieved: ${meta.retrieved}`,
    "",
  ];
  for (const p of report.providers) {
    lines.push(
      `## ${p.category} (\`${p.provider}\`${p.enabledByDefault ? ", enabled by default" : ""})`
    );
    if (!p.inModelsDev) {
      lines.push("- Provider is absent from models.dev.", "");
      continue;
    }
    lines.push(`- Implemented ${p.implementedCount} / upstream ${p.upstreamCount}`);
    const skipped = Object.entries(p.skippedUpstream)
      .filter(([, n]) => n)
      .map(([k, n]) => `${k}: ${n}`);
    if (skipped.length) lines.push(`- Filtered out upstream: ${skipped.join(", ")}`);
    for (const m of p.newCandidates) {
      lines.push(
        `- NEW \`${m.id}\` "${m.name}" released ${m.released}; efforts ${m.efforts?.join("/") ?? (m.reasoning ? "toggle only" : "none")}; ctx ${m.contextTokens}; family ${m.family}; (${m.why.join(", ")})${m.duplicateOf ? `; DUPLICATE ROUTE of implemented \`${m.duplicateOf}\`` : ""}`
      );
    }
    for (const id of p.missingUpstream)
      lines.push(`- MISSING UPSTREAM \`${id}\` (retired or renamed?)`);
    for (const d of p.deprecatedUpstream) {
      const replacement = d.suggestedReplacement
        ? `; suggested replacement \`${d.suggestedReplacement.id}\`${d.suggestedReplacement.implemented ? "" : " (not in the catalog)"}`
        : "; no same-family replacement found";
      lines.push(`- DEPRECATED UPSTREAM \`${d.id}\`${replacement}`);
    }
    for (const d of p.effortDrift) {
      lines.push(
        `- EFFORT DRIFT \`${d.id}\` catalog [${d.catalog?.join(", ") ?? "-"}] vs models.dev [${d.modelsDev?.join(", ") ?? "-"}]${d.authoritative ? " (authoritative)" : " (advisory)"}`
      );
    }
    lines.push("");
  }
  if (report.defaultNewer) {
    const { id, family, newer } = report.defaultNewer;
    lines.push(
      `## Default model`,
      `- DEFAULT NEWER \`${id}\` (family ${family}) has newer \`${newer.id}\` released ${newer.released}${newer.implemented ? "" : " (not yet in the catalog)"}`,
      ""
    );
  }
  lines.push("## Providers on models.dev we do not implement (informational)", "");
  for (const u of report.untrackedProviders.slice(0, 15)) {
    lines.push(`- \`${u.provider}\` ${u.name}: ${u.recentModels} recent models`);
  }
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [catalog, { data, sha256 }] = await Promise.all([
    loadCatalog(),
    loadModelsDev(args.source),
  ]);
  const report = analyze(catalog, data, args.days);
  const meta = { sha256, retrieved: new Date().toISOString().slice(0, 10) };
  console.log(args.json ? JSON.stringify({ meta, ...report }, null, 2) : render(report, meta));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
