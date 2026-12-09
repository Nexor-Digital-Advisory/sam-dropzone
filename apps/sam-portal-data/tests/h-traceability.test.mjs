import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { STORIES, STORY_COUNT, AC_TOTAL, PORTAL_SURFACE } from "../src/registry.mjs";

const here = dirname(fileURLToPath(import.meta.url));

test("all 27 DATA stories are registered with their AC totals", () => {
  assert.equal(STORY_COUNT, 27);
  assert.equal(AC_TOTAL, 306, "the story pages publish 306 acceptance criteria in total");

  const expected = Array.from({ length: 27 }, (_, index) => `DA-${String(index + 1).padStart(2, "0")}`);
  assert.deepEqual(STORIES.map((story) => story.da), expected);
  assert.equal(new Set(STORIES.map((story) => story.hu)).size, 27, "each story has a distinct HU");

  assert.deepEqual(
    PORTAL_SURFACE,
    ["DA-06", "DA-07", "DA-08", "DA-09", "DA-10", "DA-11"],
    "six stories are carried directly by the pinned portal.v1 pair",
  );
});

test("every registered capability exists and every story has an executable test", async () => {
  for (const story of STORIES) {
    assert.ok(story.ac > 0, `${story.da} declares AC`);
    assert.ok(story.capabilities.length > 0, `${story.da} declares capabilities`);

    const modulePath = join(here, "..", "src", story.module.replace("./", ""));
    const module = await import(pathToFileURL(modulePath).href);
    for (const name of story.exports) {
      assert.ok(name in module, `${story.da}: ${story.module} exports ${name}`);
    }

    const testPath = join(here, basename(story.test_file));
    const source = await readFile(testPath, "utf8");
    for (const name of story.test_names) {
      assert.ok(source.includes(name), `${story.da}: ${story.test_file} contains "${name}"`);
    }
  }
});
