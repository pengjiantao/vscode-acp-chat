import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { normalizePathCasing } from "../utils/workspace";

suite("workspace", () => {
  suite("normalizePathCasing", () => {
    test("should return the input unchanged for empty strings", () => {
      assert.strictEqual(normalizePathCasing(""), "");
    });

    test("should match the real on-disk casing for an existing path", () => {
      const existing = fs.realpathSync.native(os.tmpdir());
      const result = normalizePathCasing(existing);
      assert.strictEqual(result, existing);
    });

    if (process.platform === "win32") {
      test("should uppercase a lowercase drive letter for an existing path", () => {
        // os.tmpdir() reports e.g. `C:\Users\...\AppData\Local\Temp`; rewrite
        // the drive letter to lowercase to simulate VS Code's uri.fsPath.
        const tmp = os.tmpdir();
        const lowerCased = tmp.charAt(0).toLowerCase() + tmp.slice(1);
        const result = normalizePathCasing(lowerCased);
        assert.strictEqual(
          result.charAt(0),
          tmp.charAt(0),
          `expected drive letter casing to be restored: ${result}`
        );
      });

      test("should fall back to drive-letter uppercase for a missing path", () => {
        const missing = path.join(os.tmpdir().slice(0, 2), "no-such-dir-xyz");
        const lowerCased = missing.charAt(0).toLowerCase() + missing.slice(1);
        const result = normalizePathCasing(lowerCased);
        assert.strictEqual(result.charAt(0), missing.charAt(0).toUpperCase());
        assert.ok(result.startsWith(missing.charAt(0).toUpperCase() + ":\\"));
      });
    }

    if (process.platform !== "win32") {
      test("should be a no-op on non-Windows platforms", () => {
        const p = path.join(os.tmpdir(), "some-dir");
        assert.strictEqual(normalizePathCasing(p), p);
      });
    }
  });
});
