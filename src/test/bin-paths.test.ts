import * as assert from "assert";
import * as os from "os";
import * as path from "path";
import { mergePathEntries } from "../utils/bin-paths";

const SEP = path.delimiter;

suite("bin-paths", () => {
  suite("mergePathEntries", () => {
    const existingDir = os.tmpdir();
    const missingDir = path.join(existingDir, "definitely-not-a-real-dir");

    test("should keep shell entries first and append process extras", () => {
      const shellPath = [existingDir, missingDir].join(SEP);
      const processPath = [existingDir, process.cwd()].join(SEP);
      const merged = mergePathEntries(shellPath, processPath, SEP);
      const dirs = merged.split(SEP);
      assert.strictEqual(dirs[0], existingDir);
      assert.ok(dirs.includes(process.cwd()));
    });

    test("should deduplicate entries across shell and process paths", () => {
      const merged = mergePathEntries(existingDir, existingDir, SEP);
      assert.strictEqual(merged.split(SEP).length, 1);
    });

    test("should drop non-existent shell entries (stdout pollution guard)", () => {
      const merged = mergePathEntries(
        [missingDir, existingDir].join(SEP),
        "",
        SEP
      );
      assert.strictEqual(merged, existingDir);
    });

    test("should fall back to process path when shell path is empty", () => {
      const merged = mergePathEntries("", process.cwd(), SEP);
      assert.strictEqual(merged, process.cwd());
    });

    test("should return empty string when both paths are empty", () => {
      assert.strictEqual(mergePathEntries("", "", SEP), "");
    });
  });
});
