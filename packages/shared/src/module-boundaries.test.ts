import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
  Visitor,
  parseSync,
  type ExportAllDeclaration,
  type ExportNamedDeclaration,
  type ImportDeclaration,
} from "oxc-parser";
import { describe, expect, it } from "vitest";

const SOURCE_ROOT = path.resolve(import.meta.dirname);
const ROOT_BARREL = path.join(SOURCE_ROOT, "index.ts");
const TYPES_BARREL = path.join(SOURCE_ROOT, "types", "index.ts");
const BARRELS = new Set([ROOT_BARREL, TYPES_BARREL]);

interface Dependency {
  specifier: string;
  target?: string;
  runtime: boolean;
}

function collectProductionModules(directory: string): string[] {
  return readdirSync(directory)
    .flatMap((entry) => {
      const entryPath = path.join(directory, entry);
      return statSync(entryPath).isDirectory() ? collectProductionModules(entryPath) : [entryPath];
    })
    .filter((filePath) => filePath.endsWith(".ts") && !filePath.endsWith(".test.ts"))
    .sort();
}

function resolveRelativeModule(
  sourcePath: string,
  specifier: string,
  modules: ReadonlySet<string>
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;

  const unresolvedPath = path.resolve(path.dirname(sourcePath), specifier);
  const candidates = [
    unresolvedPath,
    `${unresolvedPath}.ts`,
    path.join(unresolvedPath, "index.ts"),
  ];

  return candidates.find((candidate) => modules.has(candidate));
}

function importHasRuntimeEdge(declaration: ImportDeclaration): boolean {
  if (declaration.importKind === "type") return false;
  if (declaration.specifiers.length === 0) return true;
  return declaration.specifiers.some(
    (specifier) => specifier.type !== "ImportSpecifier" || specifier.importKind !== "type"
  );
}

function exportHasRuntimeEdge(declaration: ExportNamedDeclaration | ExportAllDeclaration): boolean {
  if (declaration.exportKind === "type") return false;
  if (declaration.type === "ExportAllDeclaration") return true;
  return (
    declaration.specifiers.length === 0 ||
    declaration.specifiers.some((specifier) => specifier.exportKind !== "type")
  );
}

function collectDependencies(
  sourcePath: string,
  modules: ReadonlySet<string>,
  sourceText = readFileSync(sourcePath, "utf8")
): Dependency[] {
  const { program, errors } = parseSync(sourcePath, sourceText, { lang: "ts" });
  if (errors.length > 0) {
    throw new Error(`Could not parse ${sourcePath}: ${errors.map((e) => e.message).join("; ")}`);
  }
  const dependencies: Dependency[] = [];

  function addDependency(specifier: string, runtime: boolean): void {
    const target = resolveRelativeModule(sourcePath, specifier, modules);
    if (target || specifier.startsWith("@open-inspect/shared")) {
      dependencies.push({ specifier, target, runtime });
    }
  }

  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      addDependency(statement.source.value, importHasRuntimeEdge(statement));
    } else if (
      (statement.type === "ExportNamedDeclaration" || statement.type === "ExportAllDeclaration") &&
      statement.source
    ) {
      addDependency(statement.source.value, exportHasRuntimeEdge(statement));
    }
  }

  new Visitor({
    TSImportType(node) {
      addDependency(node.source.value, false);
    },
  }).visit(program);

  return dependencies;
}

function relativePath(filePath: string): string {
  return path.relative(SOURCE_ROOT, filePath).split(path.sep).join("/");
}

function findDependencyCycle(graph: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  const visited = new Set<string>();
  const active = new Set<string>();
  const stack: string[] = [];

  function visit(modulePath: string): string[] | undefined {
    if (active.has(modulePath)) {
      const cycleStart = stack.indexOf(modulePath);
      return [...stack.slice(cycleStart), modulePath];
    }
    if (visited.has(modulePath)) return undefined;

    visited.add(modulePath);
    active.add(modulePath);
    stack.push(modulePath);

    for (const dependency of graph.get(modulePath) ?? []) {
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }

    stack.pop();
    active.delete(modulePath);
    return undefined;
  }

  for (const modulePath of [...graph.keys()].sort()) {
    const cycle = visit(modulePath);
    if (cycle) return cycle;
  }
  return undefined;
}

describe("shared module boundaries", () => {
  const modules = collectProductionModules(SOURCE_ROOT);
  const moduleSet = new Set(modules);
  const dependencies = new Map(
    modules.map((modulePath) => [modulePath, collectDependencies(modulePath, moduleSet)])
  );

  it("does not import the package-root or shared-types barrels from implementation modules", () => {
    const violations = modules.flatMap((modulePath) => {
      if (BARRELS.has(modulePath)) return [];
      return (dependencies.get(modulePath) ?? [])
        .filter(
          ({ specifier, target }) =>
            (target !== undefined && BARRELS.has(target)) ||
            specifier === "@open-inspect/shared" ||
            specifier.startsWith("@open-inspect/shared/")
        )
        .map(({ specifier, target }) =>
          target
            ? `${relativePath(modulePath)} -> ${relativePath(target)}`
            : `${relativePath(modulePath)} -> ${specifier}`
        );
    });

    expect(violations).toEqual([]);
  });

  it("has no runtime dependency cycles", () => {
    const runtimeGraph = new Map(
      modules.map((modulePath) => [
        modulePath,
        [
          ...new Set(
            (dependencies.get(modulePath) ?? [])
              .filter(
                (dependency): dependency is Dependency & { target: string } =>
                  dependency.runtime && dependency.target !== undefined
              )
              .map(({ target }) => target)
          ),
        ].sort(),
      ])
    );
    const cycle = findDependencyCycle(runtimeGraph)?.map(relativePath);

    expect(cycle?.join(" -> ")).toBeUndefined();
  });

  it("has no compile-time dependency cycles", () => {
    const compileTimeGraph = new Map(
      modules.map((modulePath) => [
        modulePath,
        [
          ...new Set(
            (dependencies.get(modulePath) ?? [])
              .filter(
                (dependency): dependency is Dependency & { target: string } =>
                  dependency.target !== undefined
              )
              .map(({ target }) => target)
          ),
        ].sort(),
      ])
    );
    const cycle = findDependencyCycle(compileTimeGraph)?.map(relativePath);

    expect(cycle?.join(" -> ")).toBeUndefined();
  });
});

describe("dependency collection", () => {
  it("collects import-type expressions as compile-time-only dependencies", () => {
    const fixtureRoot = path.join(SOURCE_ROOT, "__dependency_fixture__");
    const sourcePath = path.join(fixtureRoot, "source.ts");
    const targetPath = path.join(fixtureRoot, "target.ts");

    expect(
      collectDependencies(
        sourcePath,
        new Set([sourcePath, targetPath]),
        'type Target = import("./target").Target;'
      )
    ).toEqual([{ specifier: "./target", target: targetPath, runtime: false }]);
  });
});
