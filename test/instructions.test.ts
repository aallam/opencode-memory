import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { createInstructionsAdapter, discoverInstructions } from "../src/adapters/instructions";
import type { Adapter, ParseBatch, SourceRef } from "../src/adapters/types";

const fixtureRoot = fileURLToPath(new URL("./fixtures/instructions/", import.meta.url));
const home = join(fixtureRoot, "home");
const project = join(fixtureRoot, "project");
const subproject = join(project, "sub");
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function collect(adapter: Adapter): Promise<{
  sources: SourceRef[];
  batches: ParseBatch[];
}> {
  const sources = (await adapter.discover()).sources;
  const batches: ParseBatch[] = [];
  for (const source of sources) {
    for await (const batch of adapter.parse(source)) batches.push(batch);
  }
  return { sources, batches };
}

describe("instruction adapter", () => {
  test("discovers global and project instruction files", async () => {
    const adapter = createInstructionsAdapter({
      home,
      projectRoots: [project, subproject],
    });
    const { sources } = await collect(adapter);
    const paths = sources.map((source) => source.path);

    expect(paths).toEqual(
      expect.arrayContaining([
        join(home, "AGENTS.md"),
        join(home, ".claude", "CLAUDE.md"),
        join(home, ".claude", "rules", "context7.md"),
        join(project, "AGENTS.md"),
        join(subproject, "CLAUDE.md"),
      ]),
    );
  });

  test("parses global and project documents", async () => {
    const adapter = createInstructionsAdapter({
      home,
      projectRoots: [project, subproject],
    });
    const { batches } = await collect(adapter);
    const docs = batches.flatMap((batch) => batch.docs);

    const global = docs.find((doc) => doc.sourcePath === join(home, "AGENTS.md"));
    expect(global).toMatchObject({
      harness: "shared",
      kind: "instruction",
      title: "Global agent instructions",
      project: undefined,
    });

    const projectDoc = docs.find((doc) => doc.sourcePath === join(project, "AGENTS.md"));
    expect(projectDoc).toMatchObject({
      harness: "shared",
      kind: "instruction",
      title: "Project instructions",
      project,
    });
  });

  test("deduplicates the same file reached from overlapping roots", async () => {
    const sources = (await discoverInstructions([project, project, join(project, ".")], home))
      .sources;
    const matches = sources.filter((source) => source.path === join(project, "AGENTS.md"));
    expect(matches).toHaveLength(1);
  });

  test("deduplicates a real path reached through a symlinked root", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-instructions-"));
    dirs.push(dir);
    const linkedProject = join(dir, "linked-project");
    await symlink(project, linkedProject, "dir");

    const sources = (await discoverInstructions([project, linkedProject], home)).sources;
    const matches = sources.filter((source) => source.path === join(project, "AGENTS.md"));
    expect(matches).toHaveLength(1);
  });
});
