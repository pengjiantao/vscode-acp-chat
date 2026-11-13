import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  RegistryService,
  deriveGitHubTarballUrl,
  sanitizeSvg,
  themeSvgContent,
  validateRegistryUrl,
} from "../acp/registry";

suite("RegistryService", () => {
  let tmpRoot: string;

  setup(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-acp-registry-"));
  });

  teardown(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function writeAgentFixture(
    baseDir: string,
    agentId: string,
    manifest: Record<string, unknown>,
    iconSvg?: string
  ): void {
    const dir = path.join(baseDir, agentId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "agent.json"),
      JSON.stringify(manifest, null, 2),
      "utf8"
    );
    if (iconSvg !== undefined) {
      fs.writeFileSync(path.join(dir, "icon.svg"), iconSvg, "utf8");
    }
  }

  test("sanitizeSvg rejects dangerous markup and attributes", () => {
    assert.strictEqual(
      sanitizeSvg("<svg><script>alert(1)</script></svg>"),
      null
    );
    assert.strictEqual(
      sanitizeSvg('<svg onload="alert(1)"><rect/></svg>'),
      null
    );
    assert.strictEqual(sanitizeSvg("<!DOCTYPE svg><svg><rect/></svg>"), null);
    assert.strictEqual(
      sanitizeSvg("<svg><foreignObject><div>hi</div></foreignObject></svg>"),
      null
    );
    assert.strictEqual(
      sanitizeSvg('<svg><use href="https://evil.test/x.svg"/></svg>'),
      null
    );
    assert.strictEqual(
      sanitizeSvg('<svg><path d="M0 0"/></svg>'),
      '<svg><path d="M0 0"/></svg>'
    );
  });

  test("themeSvgContent handles currentColor, unpainted contour, and fixed-color SVGs", () => {
    const current = themeSvgContent(
      '<svg><path fill="currentColor" d="M0 0"/></svg>'
    );
    assert.strictEqual(current.separateVariants, true);
    assert.ok(current.lightSvg.includes("#424242"));
    assert.ok(current.darkSvg.includes("#C5C5C5"));

    const unpainted = themeSvgContent(
      '<svg viewBox="0 0 16 16"><path d="M0 0"/></svg>'
    );
    assert.strictEqual(unpainted.separateVariants, true);
    assert.ok(unpainted.lightSvg.includes('fill="#424242"'));
    assert.ok(unpainted.darkSvg.includes('fill="#C5C5C5"'));

    const fixed = themeSvgContent('<svg><path fill="#ff5500" d="M0 0"/></svg>');
    assert.strictEqual(fixed.separateVariants, false);
    assert.strictEqual(fixed.lightSvg, fixed.darkSvg);
  });

  test("deriveGitHubTarballUrl produces HEAD tarball URL for GitHub repos", () => {
    assert.strictEqual(
      deriveGitHubTarballUrl(
        "https://github.com/agentclientprotocol/registry.git"
      ),
      "https://codeload.github.com/agentclientprotocol/registry/tar.gz/HEAD"
    );
    assert.strictEqual(
      deriveGitHubTarballUrl("https://example.com/custom/registry.git"),
      null
    );
  });

  test("sync clones/parses valid agents, skips malformed manifests, restricts git protocol, and writes cache", async () => {
    const storagePath = path.join(tmpRoot, "storage");
    const observedEnvs: Record<string, string | undefined>[] = [];
    let currentSha = "sha-1";

    const service = new RegistryService({
      storagePath,
      storageUri: vscode.Uri.file(storagePath),
      getRegistryUrl: () =>
        "https://github.com/agentclientprotocol/registry.git",
      gitRunner: async (args, env) => {
        observedEnvs.push(env);
        if (args[0] === "clone") {
          const targetDir = args[args.length - 1];
          fs.mkdirSync(path.join(targetDir, ".git"), { recursive: true });
          writeAgentFixture(
            targetDir,
            "opencode",
            {
              id: "opencode",
              name: "OpenCode",
              version: "1.2.3",
              description: "OpenCode ACP",
              distribution: {
                npx: { package: "opencode-ai@1.2.3", args: ["acp"] },
              },
            },
            '<svg xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M0 0"/></svg>'
          );
          // Mismatched directory/id -> skipped with warn
          writeAgentFixture(targetDir, "wrong-dir", {
            id: "mismatch-id",
            name: "Mismatch",
            version: "1.0.0",
            description: "Bad",
            distribution: { npx: { package: "x" } },
          });
          // Unsafe SVG -> falls back (iconFiles undefined)
          writeAgentFixture(
            targetDir,
            "gemini",
            {
              id: "gemini",
              name: "Gemini CLI",
              version: "0.5.0",
              description: "Gemini",
              distribution: { npx: { package: "@google/gemini-cli" } },
            },
            "<svg><script>bad()</script></svg>"
          );
          return { stdout: "", stderr: "" };
        }
        if (args.includes("rev-parse")) {
          return { stdout: `${currentSha}\n`, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const res = await service.sync();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.updated, true);
    assert.strictEqual(res.agentCount, 2);

    assert.strictEqual(observedEnvs[0].GIT_ALLOW_PROTOCOL, "https:http");
    assert.strictEqual(observedEnvs[0].GIT_TERMINAL_PROMPT, "0");

    const icons = service.getIconUris("opencode");
    assert.ok(icons);
    assert.strictEqual(icons.light.scheme, "data");
    assert.strictEqual(icons.dark.scheme, "data");
    assert.ok(
      icons.light.toString(true).startsWith("data:image/svg+xml;base64,")
    );
    assert.ok(
      icons.dark.toString(true).startsWith("data:image/svg+xml;base64,")
    );
    const lightDecoded = Buffer.from(
      icons.light.path.replace(/^image\/svg\+xml;base64,/, ""),
      "base64"
    ).toString("utf8");
    const darkDecoded = Buffer.from(
      icons.dark.path.replace(/^image\/svg\+xml;base64,/, ""),
      "base64"
    ).toString("utf8");
    assert.ok(lightDecoded.includes("#424242"));
    assert.ok(darkDecoded.includes("#C5C5C5"));

    const iconFiles = service.getIconFilePaths("opencode");
    assert.ok(iconFiles);
    assert.ok(iconFiles.light.endsWith("opencode.light.svg"));
    assert.ok(iconFiles.dark.endsWith("opencode.dark.svg"));
    assert.ok(fs.readFileSync(iconFiles.dark, "utf8").includes("#C5C5C5"));
    assert.strictEqual(service.getIconUris("gemini"), undefined);

    // Reload fresh RegistryService from disk cache with no network
    const coldService = new RegistryService({
      storagePath,
      storageUri: vscode.Uri.file(storagePath),
    });
    coldService.initialize();
    assert.strictEqual(coldService.getAgents().length, 2);
    const coldIcons = coldService.getIconUris("opencode");
    assert.ok(coldIcons);
    assert.strictEqual(coldIcons.light.scheme, "data");
  });

  test("failed remote sync logs warning only and preserves existing cache intact", async () => {
    const storagePath = path.join(tmpRoot, "offline-storage");
    let shouldFail = false;
    const warnings: unknown[][] = [];

    const service = new RegistryService({
      storagePath,
      storageUri: vscode.Uri.file(storagePath),
      getRegistryUrl: () =>
        "https://github.com/agentclientprotocol/registry.git",
      warnLogger: (...a: unknown[]) => warnings.push(a),
      gitRunner: async (args) => {
        if (shouldFail) {
          throw new Error("Network unreachable");
        }
        if (args[0] === "clone") {
          const targetDir = args[args.length - 1];
          fs.mkdirSync(path.join(targetDir, ".git"), { recursive: true });
          writeAgentFixture(targetDir, "opencode", {
            id: "opencode",
            name: "OpenCode",
            version: "1.0.0",
            description: "Cached",
            distribution: { npx: { package: "opencode-ai" } },
          });
          return { stdout: "", stderr: "" };
        }
        return { stdout: "sha-initial\n", stderr: "" };
      },
    });

    await service.sync();
    assert.strictEqual(service.getAgents().length, 1);

    shouldFail = true;
    let popupShown = false;
    const origErr = vscode.window.showErrorMessage;
    const origWarnMsg = vscode.window.showWarningMessage;

    (
      vscode.window as unknown as { showErrorMessage: typeof origErr }
    ).showErrorMessage = (async () => {
      popupShown = true;
      return undefined;
    }) as typeof origErr;
    (
      vscode.window as unknown as { showWarningMessage: typeof origWarnMsg }
    ).showWarningMessage = (async () => {
      popupShown = true;
      return undefined;
    }) as typeof origWarnMsg;

    try {
      const failRes = await service.syncInBackground();
      assert.strictEqual(failRes.ok, false);
      assert.strictEqual(failRes.updated, false);
      assert.strictEqual(service.getAgents().length, 1);
      assert.strictEqual(service.getAgent("opencode")?.version, "1.0.0");
      assert.strictEqual(popupShown, false);
      assert.ok(warnings.length > 0);
    } finally {
      (
        vscode.window as unknown as { showErrorMessage: typeof origErr }
      ).showErrorMessage = origErr;
      (
        vscode.window as unknown as { showWarningMessage: typeof origWarnMsg }
      ).showWarningMessage = origWarnMsg;
    }
  });

  test("registryUrl change triggers fresh re-clone replacing non-empty repo directory", async () => {
    const storagePath = path.join(tmpRoot, "switch-url");
    let configuredUrl = "https://github.com/org/repo-one.git";
    let cloneCount = 0;

    const service = new RegistryService({
      storagePath,
      getRegistryUrl: () => configuredUrl,
      gitRunner: async (args) => {
        if (args[0] === "clone") {
          cloneCount++;
          const targetDir = args[args.length - 1];
          fs.mkdirSync(path.join(targetDir, ".git"), { recursive: true });
          writeAgentFixture(
            targetDir,
            cloneCount === 1 ? "agent-one" : "agent-two",
            {
              id: cloneCount === 1 ? "agent-one" : "agent-two",
              name: cloneCount === 1 ? "Agent One" : "Agent Two",
              version: "1.0.0",
              description: "Desc",
              distribution: { npx: { package: "pkg" } },
            }
          );
          return { stdout: "", stderr: "" };
        }
        if (args.includes("get-url")) {
          return {
            stdout: "https://github.com/org/repo-one.git\n",
            stderr: "",
          };
        }
        return { stdout: "sha-x\n", stderr: "" };
      },
    });

    await service.sync();
    assert.ok(service.getAgent("agent-one"));

    configuredUrl = "https://github.com/org/repo-two.git";
    await service.sync();
    assert.strictEqual(cloneCount, 2);
    assert.strictEqual(service.getAgent("agent-one"), undefined);
    assert.ok(service.getAgent("agent-two"));
  });

  test("validateRegistryUrl blocks option injection and unsafe protocols", async () => {
    assert.throws(
      () => validateRegistryUrl("--upload-pack=touch /tmp/pwn"),
      /Invalid registry URL/
    );
    assert.throws(
      () => validateRegistryUrl("ext::sh -c id"),
      /Unsupported registry URL protocol/
    );
    assert.throws(
      () => validateRegistryUrl("file:///tmp/repo", false),
      /Unsupported registry URL protocol/
    );
    assert.strictEqual(
      validateRegistryUrl("  https://github.com/org/repo.git  "),
      "https://github.com/org/repo.git"
    );

    let gitCalled = false;
    let cloneArgs: string[] = [];
    const warnings: unknown[] = [];
    const unsafeService = new RegistryService({
      storagePath: path.join(tmpRoot, "unsafe-url"),
      getRegistryUrl: () => "--upload-pack=evil",
      warnLogger: (...a) => warnings.push(a),
      gitRunner: async () => {
        gitCalled = true;
        return { stdout: "", stderr: "" };
      },
    });
    const badRes = await unsafeService.sync();
    assert.strictEqual(badRes.ok, false);
    assert.strictEqual(gitCalled, false);
    assert.ok(warnings.length > 0);

    const safeService = new RegistryService({
      storagePath: path.join(tmpRoot, "safe-clone-args"),
      getRegistryUrl: () => "https://github.com/org/repo.git",
      gitRunner: async (args) => {
        if (args[0] === "clone") {
          cloneArgs = args;
          const targetDir = args[args.length - 1];
          fs.mkdirSync(path.join(targetDir, ".git"), { recursive: true });
          return { stdout: "", stderr: "" };
        }
        return { stdout: "sha\n", stderr: "" };
      },
    });
    await safeService.sync();
    const urlIdx = cloneArgs.indexOf("https://github.com/org/repo.git");
    assert.ok(urlIdx > 0);
    assert.strictEqual(cloneArgs[urlIdx - 1], "--");
  });

  test("themeSvgContent handles fill=none without stroke and prunes stale icons on sync", async () => {
    const fillNoneNoStroke =
      '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>';
    const fillNoneResult = themeSvgContent(fillNoneNoStroke);
    assert.strictEqual(fillNoneResult.separateVariants, true);
    assert.ok(fillNoneResult.lightSvg.includes('fill="#424242"'));
    assert.ok(fillNoneResult.darkSvg.includes('fill="#C5C5C5"'));
    assert.ok(!fillNoneResult.darkSvg.includes('fill="none"'));

    const fillNoneWithStroke =
      '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 16 16"><path stroke="#000" d="M0 0h16v16H0z"/></svg>';
    const strokeResult = themeSvgContent(fillNoneWithStroke);
    assert.strictEqual(strokeResult.separateVariants, false);

    // Icon cache pruning when upstream removes an agent
    const upstreamRepo = path.join(tmpRoot, "prune-upstream");
    writeAgentFixture(
      upstreamRepo,
      "keep-agent",
      {
        id: "keep-agent",
        name: "Keep Agent",
        version: "1.0.0",
        description: "Kept",
        distribution: { npx: { package: "keep" } },
      },
      fillNoneNoStroke
    );
    writeAgentFixture(
      upstreamRepo,
      "drop-agent",
      {
        id: "drop-agent",
        name: "Drop Agent",
        version: "1.0.0",
        description: "Dropped",
        distribution: { npx: { package: "drop" } },
      },
      fillNoneNoStroke
    );

    const storagePath = path.join(tmpRoot, "prune-storage");
    let commit = "c1";
    const service = new RegistryService({
      storagePath,
      gitRunner: async (args) => {
        if (args[0] === "clone") {
          const targetDir = args[args.length - 1];
          fs.cpSync(upstreamRepo, targetDir, { recursive: true });
          fs.mkdirSync(path.join(targetDir, ".git"), { recursive: true });
          return { stdout: "", stderr: "" };
        }
        if (args.includes("HEAD")) {
          return { stdout: "c1\n", stderr: "" };
        }
        if (args.includes("FETCH_HEAD")) {
          fs.cpSync(upstreamRepo, path.join(storagePath, "registry", "repo"), {
            recursive: true,
          });
          fs.rmSync(path.join(storagePath, "registry", "repo", "drop-agent"), {
            recursive: true,
            force: true,
          });
          return { stdout: `${commit}\n`, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    await service.sync();
    const iconsDir = path.join(storagePath, "registry", "cache", "icons");
    assert.strictEqual(
      fs.existsSync(path.join(iconsDir, "drop-agent.light.svg")),
      true
    );

    commit = "c2";
    fs.rmSync(path.join(upstreamRepo, "drop-agent"), {
      recursive: true,
      force: true,
    });
    await service.sync();
    assert.strictEqual(
      fs.existsSync(path.join(iconsDir, "drop-agent.light.svg")),
      false
    );
    assert.strictEqual(
      fs.existsSync(path.join(iconsDir, "drop-agent.dark.svg")),
      false
    );
    assert.strictEqual(
      fs.existsSync(path.join(iconsDir, "keep-agent.light.svg")),
      true
    );
  });
});
