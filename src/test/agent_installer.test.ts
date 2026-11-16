import * as assert from "assert";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import * as tarStream from "tar-stream";
import {
  AgentInstaller,
  compareSemver,
  DEFAULT_MAX_EXTRACT_BYTES,
  DEFAULT_MAX_EXTRACT_FILES,
  getCandidatePlatformKeys,
  parseNpmPackageSpec,
  parseUvxPackageSpec,
  readInstallExtractLimits,
  resolveInstallLimits,
  resolvePositiveLimit,
  selectDistribution,
} from "../acp/agent-installer";
import type { InstallExtractLimits } from "../acp/agent-installer";
import { AgentPool } from "../acp/agent-pool";
import type { AgentConfig } from "../acp/agents";
import type { ACPClient, ACPConnectionState } from "../acp/client";
import type { RegistryAgentEntry } from "../acp/registry";
import { LocalSessionManager } from "../acp/session-manager";
import { downloadToFile, extractArchive } from "../acp/archive-utils";

async function buildTarGzBuffer(
  entries: Array<{
    name: string;
    content?: string;
    type?: "file" | "directory" | "symlink";
    linkname?: string;
  }>
): Promise<Buffer> {
  const pack = tarStream.pack();
  const chunks: Buffer[] = [];
  pack.on("data", (c: unknown) => {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  });

  const done = new Promise<Buffer>((resolve, reject) => {
    pack.on("end", () => resolve(zlib.gzipSync(Buffer.concat(chunks))));
    pack.on("error", reject);
  });

  for (const e of entries) {
    if (e.type === "symlink") {
      pack.entry({
        name: e.name,
        type: "symlink",
        linkname: e.linkname ?? "/etc/passwd",
      });
    } else if (e.type === "directory") {
      pack.entry({ name: e.name, type: "directory", mode: 0o755 });
    } else {
      pack.entry({ name: e.name, type: "file", mode: 0o755 }, e.content ?? "");
    }
  }
  pack.finalize();
  return done;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Build a minimal stored (uncompressed) ZIP without pulling in a writer lib. */
function buildZipBuffer(
  entries: Array<{ name: string; content?: string }>
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.content ?? "", "utf8");
    const checksum = crc32(data);
    const directory = entry.name.endsWith("/");

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    // flags, method (stored), time and date are all zero
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const localRecord = Buffer.concat([local, name, data]);
    locals.push(localRecord);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    // flags, method (stored), time and date are all zero
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(directory ? 0x10 : 0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));

    offset += localRecord.length;
  }

  const localBuf = Buffer.concat(locals);
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  return Buffer.concat([localBuf, centralBuf, eocd]);
}

/**
 * Pre-generated tar.bz2 containing three directory entries and one file, kept
 * static so the bzip2 branch needs no encoder dependency at test runtime.
 */
const TAR_BZ2_WITH_DIRS = Buffer.from(
  "QlpoOTFBWSZTWSms2+UAAMdbkNGAQAD7hAhEcq1eAAQAAAgwALgMYTEyYCYAAxhMTJgJgAAqiKbTVNqZAz1IZpP1SxvrFNoucMwsRCu5MQUIrKFiFznJckT7KnrFcePyZi56SQkkQk+iSOmMOlj3Jo5SUiOZPArTkaGDjFSvWxc1iKUNGldTQwXIxnsd6vl4O7fs8ltXlttFzJ+smSyH+LuSKcKEgU1m3yg=",
  "base64"
);

suite("AgentInstaller helpers", () => {
  test("compareSemver compares semver and calver segments numerically", () => {
    assert.strictEqual(compareSemver("2.10.0", "2.2.0"), 1);
    assert.strictEqual(compareSemver("1.2.3", "1.2.3"), 0);
    assert.strictEqual(compareSemver("2026.11.11", "2026.11.9"), 1);
    assert.strictEqual(compareSemver("0.9.9", "1.0.0"), -1);
  });

  test("platform detection never falls back from musl to glibc on Linux", () => {
    assert.deepStrictEqual(
      getCandidatePlatformKeys({
        platform: "linux",
        arch: "x64",
        isMusl: true,
      }),
      ["linux-x86_64-musl"]
    );
    assert.deepStrictEqual(
      getCandidatePlatformKeys({
        platform: "linux",
        arch: "x64",
        isMusl: false,
      }),
      ["linux-x86_64"]
    );
    assert.deepStrictEqual(
      getCandidatePlatformKeys({
        platform: "darwin",
        arch: "arm64",
        isMusl: false,
      }),
      ["darwin-aarch64", "darwin-x86_64"]
    );
  });

  test("selectDistribution prefers binary > npx > uvx and rejects glibc for musl host", () => {
    const dist = {
      binary: {
        "linux-x86_64": {
          archive: "https://example.com/a.tar.gz",
          cmd: "agent",
        },
      },
      npx: { package: "agent-pkg@1.0.0" },
      uvx: { package: "agent-py==1.0.0" },
    };

    const glibcChoice = selectDistribution(dist, {
      platform: "linux",
      arch: "x64",
      isMusl: false,
    });
    assert.strictEqual(glibcChoice?.type, "binary");

    // For musl, glibc binary cannot match, so it skips binary and selects npx
    const muslChoice = selectDistribution(dist, {
      platform: "linux",
      arch: "x64",
      isMusl: true,
    });
    assert.strictEqual(muslChoice?.type, "npx");
  });

  test("parses scoped npx and @-separated uvx package specs properly", () => {
    assert.deepStrictEqual(
      parseNpmPackageSpec(
        "@agentclientprotocol/claude-agent-acp@0.107.0",
        "0.107.0"
      ),
      {
        packageName: "@agentclientprotocol/claude-agent-acp",
        installSpec: "@agentclientprotocol/claude-agent-acp@0.107.0",
      }
    );
    assert.deepStrictEqual(parseNpmPackageSpec("@org/cli", "2.0.0"), {
      packageName: "@org/cli",
      installSpec: "@org/cli@2.0.0",
    });
    assert.deepStrictEqual(
      parseUvxPackageSpec("minion-code@0.1.44", "0.1.44"),
      {
        packageBase: "minion-code",
        installSpec: "minion-code==0.1.44",
      }
    );
  });
});

suite("AgentInstaller", () => {
  let tmpRoot: string;
  let server: http.Server;
  let baseUrl: string;
  let routes: Map<string, { body: Buffer; contentType?: string }>;

  setup(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-acp-installer-"));
    routes = new Map();
    server = http.createServer((req, res) => {
      const route = routes.get(req.url ?? "/");
      if (!route) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }
      if (route.contentType) {
        res.setHeader("Content-Type", route.contentType);
      }
      res.setHeader("Content-Length", String(route.body.length));
      res.end(route.body);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  teardown(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });

  function makeBinaryEntry(
    id: string,
    version: string,
    routePath: string,
    cmd: string,
    sha256?: string
  ): RegistryAgentEntry {
    return {
      id,
      name: `Agent ${id}`,
      version,
      description: "Test agent",
      distribution: {
        binary: {
          "linux-x86_64": {
            archive: `${baseUrl}${routePath}`,
            cmd,
            sha256,
            args: ["--acp"],
          },
        },
      },
    };
  }

  test("rejects symlinks and path traversal inside tar.gz archives", async () => {
    const symlinkTar = await buildTarGzBuffer([
      { name: "evil-link", type: "symlink", linkname: "/etc/passwd" },
    ]);
    const symlinkFile = path.join(tmpRoot, "symlink.tar.gz");
    fs.writeFileSync(symlinkFile, symlinkTar);
    await assert.rejects(
      () => extractArchive(symlinkFile, path.join(tmpRoot, "out1"), "tar.gz"),
      /Links are not allowed/
    );

    const traversalTar = await buildTarGzBuffer([
      { name: "../escape.txt", type: "file", content: "bad" },
    ]);
    const traversalFile = path.join(tmpRoot, "traversal.tar.gz");
    fs.writeFileSync(traversalFile, traversalTar);
    await assert.rejects(
      () => extractArchive(traversalFile, path.join(tmpRoot, "out2"), "tar.gz"),
      /escapes target directory/
    );
  });

  test("downloads binary tar.gz with top-level wrapper dir, verifies SHA-256, and aborts on hash mismatch", async () => {
    const archiveBuf = await buildTarGzBuffer([
      { name: "tool-v1.0.0/bin/my-agent", content: "#!/bin/sh\necho ok\n" },
    ]);
    const validSha = crypto
      .createHash("sha256")
      .update(archiveBuf)
      .digest("hex");
    routes.set("/agent-1.0.0.tar.gz", {
      body: archiveBuf,
      contentType: "application/gzip",
    });

    const installer = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
    });

    // Wrong hash must reject and leave versions empty
    const badEntry = makeBinaryEntry(
      "my-agent",
      "1.0.0",
      "/agent-1.0.0.tar.gz",
      "bin/my-agent",
      "0".repeat(64)
    );
    await assert.rejects(
      () => installer.installOrUpdate(badEntry),
      /SHA-256 mismatch/
    );
    assert.strictEqual(installer.resolveLaunchConfig("my-agent"), null);

    // Valid hash installs cleanly
    const goodEntry = makeBinaryEntry(
      "my-agent",
      "1.0.0",
      "/agent-1.0.0.tar.gz",
      "bin/my-agent",
      validSha
    );
    const rec = await installer.installOrUpdate(goodEntry);
    assert.strictEqual(rec.version, "1.0.0");
    assert.strictEqual(rec.command, "tool-v1.0.0/bin/my-agent");

    const launch = installer.resolveLaunchConfig("my-agent");
    assert.ok(launch);
    assert.ok(fs.existsSync(launch.command));
    assert.deepStrictEqual(launch.args, ["--acp"]);
  });

  test("honors the configured maxExtractBytes when extracting binary archives", async () => {
    assert.strictEqual(DEFAULT_MAX_EXTRACT_BYTES, 2 * 1024 * 1024 * 1024);

    const archiveBuf = await buildTarGzBuffer([
      { name: "big-agent/bin/agent", content: "x".repeat(4096) },
    ]);
    const sha = crypto.createHash("sha256").update(archiveBuf).digest("hex");
    routes.set("/big-agent.tar.gz", {
      body: archiveBuf,
      contentType: "application/gzip",
    });
    const entry = makeBinaryEntry(
      "big-agent",
      "1.0.0",
      "/big-agent.tar.gz",
      "bin/agent",
      sha
    );

    const capped = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      // Larger than the compressed download, smaller than the 4096-byte file.
      getInstallExtractLimits: () => ({
        maxTotalBytes: 256,
        maxFiles: DEFAULT_MAX_EXTRACT_FILES,
      }),
    });
    await assert.rejects(
      () => capped.installOrUpdate(entry),
      /Archive exceeds maximum extracted size \(256 bytes\)/
    );
    assert.strictEqual(capped.resolveLaunchConfig("big-agent"), null);

    const permissive = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      getInstallExtractLimits: () => ({
        maxTotalBytes: DEFAULT_MAX_EXTRACT_BYTES,
        maxFiles: DEFAULT_MAX_EXTRACT_FILES,
      }),
    });
    const rec = await permissive.installOrUpdate(entry);
    assert.strictEqual(rec.version, "1.0.0");
    assert.ok(permissive.resolveLaunchConfig("big-agent"));
  });

  test("honors the configured maxExtractFiles when extracting binary archives", async () => {
    assert.strictEqual(DEFAULT_MAX_EXTRACT_FILES, 100_000);

    const archiveBuf = await buildTarGzBuffer([
      { name: "many-files/bin/agent", content: "agent" },
      { name: "many-files/lib/one.js", content: "one" },
      { name: "many-files/lib/two.js", content: "two" },
    ]);
    const sha = crypto.createHash("sha256").update(archiveBuf).digest("hex");
    routes.set("/many-files.tar.gz", {
      body: archiveBuf,
      contentType: "application/gzip",
    });
    const entry = makeBinaryEntry(
      "many-files",
      "1.0.0",
      "/many-files.tar.gz",
      "bin/agent",
      sha
    );

    const capped = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      getInstallExtractLimits: () => ({
        maxTotalBytes: DEFAULT_MAX_EXTRACT_BYTES,
        maxFiles: 1,
      }),
    });
    await assert.rejects(
      () => capped.installOrUpdate(entry),
      /Archive exceeds maximum file count \(1\)/
    );
    assert.strictEqual(capped.resolveLaunchConfig("many-files"), null);

    const permissive = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      getInstallExtractLimits: () => ({
        maxTotalBytes: DEFAULT_MAX_EXTRACT_BYTES,
        maxFiles: DEFAULT_MAX_EXTRACT_FILES,
      }),
    });
    const rec = await permissive.installOrUpdate(entry);
    assert.strictEqual(rec.version, "1.0.0");
    assert.ok(permissive.resolveLaunchConfig("many-files"));
  });

  test("resolvePositiveLimit floors positive values and falls back on fractions, zero and non-finite values", () => {
    assert.strictEqual(resolvePositiveLimit(16, 99), 16);
    assert.strictEqual(resolvePositiveLimit(1.9, 99), 1);
    assert.strictEqual(resolvePositiveLimit(0.5, 99), 99);
    assert.strictEqual(resolvePositiveLimit(0, 99), 99);
    assert.strictEqual(resolvePositiveLimit(-4, 99), 99);
    assert.strictEqual(resolvePositiveLimit(Number.NaN, 99), 99);
    assert.strictEqual(resolvePositiveLimit(Number.POSITIVE_INFINITY, 99), 99);
  });

  test("resolveInstallLimits only relaxes caps for checksum-verified archives", () => {
    const raw: InstallExtractLimits = {
      maxTotalBytes: 4096,
      maxFiles: 3,
    };
    assert.strictEqual(resolveInstallLimits(undefined, raw), undefined);
    assert.deepStrictEqual(resolveInstallLimits("a".repeat(64), raw), raw);
    assert.deepStrictEqual(
      resolveInstallLimits("a".repeat(64), {
        maxTotalBytes: 0.5,
        maxFiles: 0.5,
      }),
      {
        maxTotalBytes: DEFAULT_MAX_EXTRACT_BYTES,
        maxFiles: DEFAULT_MAX_EXTRACT_FILES,
      }
    );
  });

  test("production defaults stay in sync across constants, package.json, README and configuration", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8")
    ) as {
      contributes: {
        configuration: { properties: Record<string, { default?: number }> };
      };
    };
    const props = pkg.contributes.configuration.properties;
    assert.strictEqual(
      props["vscode-acp-chat.maxExtractBytes"].default,
      DEFAULT_MAX_EXTRACT_BYTES
    );
    assert.strictEqual(
      props["vscode-acp-chat.maxExtractFiles"].default,
      DEFAULT_MAX_EXTRACT_FILES
    );

    const readme = fs.readFileSync(
      path.resolve(__dirname, "../../README.md"),
      "utf8"
    );
    assert.ok(readme.includes(`\`${DEFAULT_MAX_EXTRACT_BYTES}\``));
    assert.ok(readme.includes(`\`${DEFAULT_MAX_EXTRACT_FILES}\``));

    assert.deepStrictEqual(readInstallExtractLimits(), {
      maxTotalBytes: DEFAULT_MAX_EXTRACT_BYTES,
      maxFiles: DEFAULT_MAX_EXTRACT_FILES,
    });
  });

  test("installer falls back to the raised defaults when no limit getter is injected", () => {
    const installer = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
    });
    const raw = (
      installer as unknown as {
        getInstallExtractLimits(): InstallExtractLimits;
      }
    ).getInstallExtractLimits();
    assert.deepStrictEqual(raw, {
      maxTotalBytes: DEFAULT_MAX_EXTRACT_BYTES,
      maxFiles: DEFAULT_MAX_EXTRACT_FILES,
    });
  });

  test("unverified archives keep the conservative generic extraction limits", async () => {
    const archiveBuf = await buildTarGzBuffer([
      { name: "unverified/bin/agent", content: "x".repeat(4096) },
    ]);
    routes.set("/unverified.tar.gz", {
      body: archiveBuf,
      contentType: "application/gzip",
    });
    const entry = makeBinaryEntry(
      "unverified",
      "1.0.0",
      "/unverified.tar.gz",
      "bin/agent"
    );

    // A 16-byte / 1-file cap would reject a verified archive. An archive
    // without sha256 must ignore it and use the generic defaults instead.
    const installer = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      getInstallExtractLimits: () => ({ maxTotalBytes: 16, maxFiles: 1 }),
    });
    const rec = await installer.installOrUpdate(entry);
    assert.strictEqual(rec.version, "1.0.0");
    assert.ok(installer.resolveLaunchConfig("unverified"));
  });

  test("download cap follows the configured extraction cap", async () => {
    const archiveBuf = await buildTarGzBuffer([
      { name: "download-cap/bin/agent", content: "agent" },
    ]);
    const sha = crypto.createHash("sha256").update(archiveBuf).digest("hex");
    routes.set("/download-cap.tar.gz", {
      body: archiveBuf,
      contentType: "application/gzip",
    });
    const entry = makeBinaryEntry(
      "download-cap",
      "1.0.0",
      "/download-cap.tar.gz",
      "bin/agent",
      sha
    );

    const capped = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      getInstallExtractLimits: () => ({
        maxTotalBytes: 8,
        maxFiles: DEFAULT_MAX_EXTRACT_FILES,
      }),
    });
    await assert.rejects(
      () => capped.installOrUpdate(entry),
      /Download exceeds maximum allowed size/
    );
    assert.strictEqual(capped.resolveLaunchConfig("download-cap"), null);

    const permissive = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      getInstallExtractLimits: () => ({
        maxTotalBytes: 4096,
        maxFiles: DEFAULT_MAX_EXTRACT_FILES,
      }),
    });
    const rec = await permissive.installOrUpdate(entry);
    assert.strictEqual(rec.version, "1.0.0");
    assert.ok(permissive.resolveLaunchConfig("download-cap"));
  });

  test("tar.gz extraction counts directory entries against maxFiles", async () => {
    const archiveBuf = await buildTarGzBuffer([
      { name: "pkg/", type: "directory" },
      { name: "pkg/lib/", type: "directory" },
      { name: "pkg/bin/agent", content: "agent" },
    ]);
    const archivePath = path.join(tmpRoot, "dirs.tar.gz");
    fs.writeFileSync(archivePath, archiveBuf);

    await assert.rejects(
      () =>
        extractArchive(
          archivePath,
          path.join(tmpRoot, "tgz-capped"),
          "tar.gz",
          {
            maxFiles: 2,
          }
        ),
      /Archive exceeds maximum file count \(2\)/
    );
    const outDir = path.join(tmpRoot, "tgz-ok");
    await extractArchive(archivePath, outDir, "tar.gz", { maxFiles: 3 });
    assert.ok(fs.existsSync(path.join(outDir, "pkg/bin/agent")));
  });

  test("zip and tar.bz2 branches count directory entries against maxFiles", async () => {
    const zipPath = path.join(tmpRoot, "dirs.zip");
    fs.writeFileSync(
      zipPath,
      buildZipBuffer([
        { name: "pkg/" },
        { name: "pkg/lib/" },
        { name: "pkg/bin/agent", content: "agent" },
      ])
    );
    await assert.rejects(
      () =>
        extractArchive(zipPath, path.join(tmpRoot, "zip-capped"), "zip", {
          maxFiles: 2,
        }),
      /Archive exceeds maximum file count \(2\)/
    );
    const zipOut = path.join(tmpRoot, "zip-ok");
    await extractArchive(zipPath, zipOut, "zip", { maxFiles: 3 });
    assert.ok(fs.existsSync(path.join(zipOut, "pkg/bin/agent")));

    const bz2Path = path.join(tmpRoot, "dirs.tar.bz2");
    fs.writeFileSync(bz2Path, TAR_BZ2_WITH_DIRS);
    await assert.rejects(
      () =>
        extractArchive(bz2Path, path.join(tmpRoot, "bz2-capped"), "tar.bz2", {
          maxFiles: 3,
        }),
      /Archive exceeds maximum file count \(3\)/
    );
    const bz2Out = path.join(tmpRoot, "bz2-ok");
    await extractArchive(bz2Path, bz2Out, "tar.bz2", { maxFiles: 4 });
    assert.ok(fs.existsSync(path.join(bz2Out, "pkg/bin/agent")));
  });

  test("retains at most 1 recent previous version across upgrades and handles EBUSY deferred cleanup", async () => {
    const versions = ["1.0.0", "1.1.0", "1.2.0", "1.3.0"];
    for (const v of versions) {
      const buf = await buildTarGzBuffer([
        { name: "agent-bin", content: `binary-${v}` },
      ]);
      routes.set(`/agent-${v}`, {
        body: buf,
        contentType: "application/gzip",
      });
    }

    let lockVersion110 = false;
    const installer = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      removeVersionDir: async (targetDir) => {
        if (lockVersion110 && targetDir.endsWith(`${path.sep}1.1.0`)) {
          const err = new Error("EBUSY: file locked") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        }
        await fs.promises.rm(targetDir, { recursive: true, force: true });
      },
    });

    // Install 1.0.0 -> 1.1.0 -> 1.2.0 (1.0.0 must be deleted, 1.1.0 retained)
    await installer.installOrUpdate(
      makeBinaryEntry("acme", "1.0.0", "/agent-1.0.0", "agent-bin")
    );
    await installer.installOrUpdate(
      makeBinaryEntry("acme", "1.1.0", "/agent-1.1.0", "agent-bin")
    );
    await installer.installOrUpdate(
      makeBinaryEntry("acme", "1.2.0", "/agent-1.2.0", "agent-bin")
    );

    assert.strictEqual(
      fs.existsSync(installer.getVersionDir("acme", "1.0.0")),
      false
    );
    assert.strictEqual(
      fs.existsSync(installer.getVersionDir("acme", "1.1.0")),
      true
    );
    assert.strictEqual(
      fs.existsSync(installer.getVersionDir("acme", "1.2.0")),
      true
    );

    // Lock 1.1.0 on Windows and upgrade to 1.3.0 -> 1.3.0 succeeds, 1.2.0 kept, 1.1.0 queued
    lockVersion110 = true;
    await installer.installOrUpdate(
      makeBinaryEntry("acme", "1.3.0", "/agent-1.3.0", "agent-bin")
    );

    const manifestAfter = installer.getManifest("acme")!;
    assert.strictEqual(manifestAfter.currentVersion, "1.3.0");
    assert.deepStrictEqual(manifestAfter.previousVersions, ["1.2.0"]);
    assert.deepStrictEqual(manifestAfter.pendingCleanup, ["1.1.0"]);
    assert.strictEqual(
      fs.existsSync(installer.getVersionDir("acme", "1.1.0")),
      true
    );

    // Unlock and retryPendingCleanups -> 1.1.0 removed and pendingCleanup cleared
    lockVersion110 = false;
    await installer.retryPendingCleanups();
    assert.strictEqual(
      fs.existsSync(installer.getVersionDir("acme", "1.1.0")),
      false
    );
    assert.strictEqual(
      installer.getManifest("acme")?.pendingCleanup,
      undefined
    );

    // Uninstall deletes remaining directories
    await installer.uninstallAgent("acme");
    assert.strictEqual(installer.resolveLaunchConfig("acme"), null);
    assert.strictEqual(fs.existsSync(installer.getAgentDir("acme")), false);
  });

  test("npx installs into isolated prefix and resolves non-matching bin + dynamic node path", async () => {
    const fakeNode = path.join(tmpRoot, "fake-node");
    const fakeNpm = path.join(tmpRoot, "fake-npm");
    fs.writeFileSync(fakeNode, "node");
    fs.writeFileSync(fakeNpm, "npm");

    const installer = new AgentInstaller({
      storagePath: tmpRoot,
      resolveCommand: (cmd) =>
        cmd === "node" ? fakeNode : cmd === "npm" ? fakeNpm : undefined,
      execCommand: async (_cmd, args, opts) => {
        // Assert staging dir is used for npm install
        const prefixIdx = args.indexOf("--prefix");
        assert.ok(prefixIdx >= 0);
        const prefixDir = args[prefixIdx + 1];
        const pkgDir = path.join(
          prefixDir,
          "node_modules",
          "@scope",
          "acp-cli"
        );
        fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
        fs.writeFileSync(
          path.join(pkgDir, "dist", "cli.js"),
          "console.log('hi');"
        );
        fs.writeFileSync(
          path.join(pkgDir, "package.json"),
          JSON.stringify({
            name: "@scope/acp-cli",
            bin: { "custom-cli-name": "./dist/cli.js" },
          })
        );
        assert.ok(opts.cwd === prefixDir);
        return { stdout: "", stderr: "" };
      },
    });

    const entry: RegistryAgentEntry = {
      id: "scoped-npx",
      name: "Scoped NPX",
      version: "2.1.0",
      description: "Scoped",
      distribution: {
        npx: { package: "@scope/acp-cli@2.1.0", args: ["--stdio"] },
      },
    };

    const rec = await installer.installOrUpdate(entry);
    assert.strictEqual(rec.distributionType, "npx");
    assert.strictEqual(
      rec.entryScript,
      "node_modules/@scope/acp-cli/dist/cli.js"
    );

    const launch = installer.resolveLaunchConfig("scoped-npx");
    assert.ok(launch);
    assert.strictEqual(launch.command, fakeNode);
    assert.ok(
      launch.args[0].endsWith(
        path.join("node_modules", "@scope", "acp-cli", "dist", "cli.js")
      )
    );
    assert.strictEqual(launch.args[1], "--stdio");
  });

  test("uvx installs directly in final version directory without staging rename", async () => {
    const fakeUv = path.join(tmpRoot, "uv");
    fs.writeFileSync(fakeUv, "uv");
    let capturedToolDir: string | undefined;
    let capturedBinDir: string | undefined;
    let failNext = false;

    const installer = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      resolveCommand: (cmd) => (cmd === "uv" ? fakeUv : undefined),
      execCommand: async (_cmd, args, opts) => {
        if (failNext) {
          throw new Error("uv install failed");
        }
        assert.ok(args.includes("minion-code==0.1.44"));
        capturedToolDir = opts.env?.UV_TOOL_DIR;
        capturedBinDir = opts.env?.UV_TOOL_BIN_DIR;
        fs.writeFileSync(
          path.join(capturedBinDir!, "minion-code"),
          "#!/bin/sh\n"
        );
        return { stdout: "", stderr: "" };
      },
    });

    const entry: RegistryAgentEntry = {
      id: "minion",
      name: "Minion",
      version: "0.1.44",
      description: "Python ACP",
      distribution: {
        uvx: { package: "minion-code@0.1.44", args: ["--acp"] },
      },
    };

    const rec = await installer.installOrUpdate(entry);
    const expectedVersionDir = installer.getVersionDir("minion", "0.1.44");
    assert.strictEqual(capturedToolDir, path.join(expectedVersionDir, "tools"));
    assert.strictEqual(capturedBinDir, path.join(expectedVersionDir, "bin"));
    assert.strictEqual(rec.command, "bin/minion-code");

    // Failed uvx update cleans partial directory and preserves 0.1.44
    failNext = true;
    await assert.rejects(
      () => installer.installOrUpdate({ ...entry, version: "0.2.0" }),
      /uv install failed/
    );
    assert.strictEqual(
      fs.existsSync(installer.getVersionDir("minion", "0.2.0")),
      false
    );
    assert.strictEqual(
      installer.getManifest("minion")?.currentVersion,
      "0.1.44"
    );
  });

  test("AgentPool.disposeIdleAgent disposes idle client and tryReconnect refreshes config", async () => {
    let resolvedVersion = "1.0.0";
    const disposedIds: string[] = [];
    const appliedCommands: string[] = [];

    const pool = new AgentPool({
      agentConfigResolver: (id) => ({
        id,
        name: "My Agent",
        command: `/agents/${resolvedVersion}/bin`,
        args: [],
        processMode: "shared",
      }),
      clientFactory: (cfg) => {
        let state: ACPConnectionState = "disconnected";
        let currentCfg = cfg;
        let stateCb: ((s: ACPConnectionState) => void) | undefined;
        return {
          setAgent(next: AgentConfig) {
            currentCfg = next;
          },
          getAgentId: () => currentCfg.id,
          getAgentName: () => currentCfg.name,
          getAgentConfig: () => currentCfg,
          isConnected: () => state === "connected",
          setOnStateChange(cb: (s: ACPConnectionState) => void) {
            stateCb = cb;
          },
          async connect() {
            appliedCommands.push(currentCfg.command);
            state = "connected";
            stateCb?.(state);
          },
          dispose() {
            disposedIds.push(currentCfg.command);
            state = "disconnected";
          },
        } as unknown as ACPClient;
      },
    });

    await pool.getSessionClient("up-agent", "/cwd", "s1");
    pool.registerSession("up-agent", "s1");
    // While session s1 is active, disposeIdleAgent refuses to kill active process
    assert.strictEqual(pool.disposeIdleAgent("up-agent"), false);

    // Release s1 -> now idle, so disposeIdleAgent disposes v1.0.0
    pool.releaseSession("up-agent", "s1");
    resolvedVersion = "2.0.0";
    assert.strictEqual(pool.disposeIdleAgent("up-agent"), true);
    assert.deepStrictEqual(disposedIds, ["/agents/1.0.0/bin"]);

    // Next session launches v2.0.0
    await pool.getSessionClient("up-agent", "/cwd", "s2");
    assert.deepStrictEqual(appliedCommands, [
      "/agents/1.0.0/bin",
      "/agents/2.0.0/bin",
    ]);
    pool.dispose();
  });

  test("LocalSessionManager.discoverStoredAgentIds finds legacy and uninstalled sessions", () => {
    const storeMap = new Map<string, unknown>([
      [
        "vscode-acp-chat.localSessions.v1.claude-code.s1",
        {
          sessionId: "s1",
          agentId: "claude-code",
          cwd: "/repo",
          title: "Old Claude",
          createdAt: 1,
          updatedAt: 2,
          newSession: false,
        },
      ],
      [
        "vscode-acp-chat.localSessions.v1.removed-agent.s2",
        {
          sessionId: "s2",
          agentId: "removed-agent",
          cwd: "/repo",
          title: "Removed",
          createdAt: 1,
          updatedAt: 3,
          newSession: false,
        },
      ],
    ]);

    const fakeMemento = {
      keys: () => Array.from(storeMap.keys()),
      get: <T>(k: string) => storeMap.get(k) as T,
      update: async () => undefined,
    };

    const mgr = new LocalSessionManager(
      () => undefined as never,
      fakeMemento as never
    );
    const ids = mgr.discoverStoredAgentIds();
    assert.ok(ids.includes("claude-code"));
    assert.ok(ids.includes("removed-agent"));
  });

  test("downloadToFile enforces maxBytes cap and cleans up partial file", async () => {
    const bigPayload = Buffer.alloc(1024, 0x41);
    routes.set("/big-no-header.bin", { body: bigPayload });
    const dest = path.join(tmpRoot, "too-big.bin");

    await assert.rejects(
      () =>
        downloadToFile(`${baseUrl}/big-no-header.bin`, dest, { maxBytes: 256 }),
      /maximum allowed size/
    );
    assert.strictEqual(fs.existsSync(dest), false);
  });

  test("installer preserves active versions across upgrades and cleans up once idle", async () => {
    const tgz = await buildTarGzBuffer([{ name: "agent-bin", content: "bin" }]);
    routes.set("/active/1.0.0.tar.gz", { body: tgz });
    routes.set("/active/1.1.0.tar.gz", { body: tgz });
    routes.set("/active/1.2.0.tar.gz", { body: tgz });

    const activeVersions = new Set<string>(["1.0.0"]);
    const installer = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      getActiveVersions: () => activeVersions,
    });

    const mkEntry = (version: string): RegistryAgentEntry =>
      makeBinaryEntry(
        "act-agent",
        version,
        `/active/${version}.tar.gz`,
        "agent-bin"
      );

    await installer.installOrUpdate(mkEntry("1.0.0"));
    await installer.installOrUpdate(mkEntry("1.1.0"));
    await installer.installOrUpdate(mkEntry("1.2.0"));

    // 1.0.0 is still active so its directory must NOT be deleted during upgrade
    assert.strictEqual(
      fs.existsSync(installer.getVersionDir("act-agent", "1.0.0")),
      true
    );
    assert.strictEqual(
      fs.existsSync(installer.getVersionDir("act-agent", "1.1.0")),
      true
    );
    assert.strictEqual(
      fs.existsSync(installer.getVersionDir("act-agent", "1.2.0")),
      true
    );
    assert.deepStrictEqual(installer.getManifest("act-agent")?.pendingCleanup, [
      "1.0.0",
    ]);

    // Retry while still active keeps 1.0.0
    await installer.retryPendingCleanups("act-agent");
    assert.strictEqual(
      fs.existsSync(installer.getVersionDir("act-agent", "1.0.0")),
      true
    );

    // Once session finishes and 1.0.0 is no longer active, cleanup removes it
    activeVersions.delete("1.0.0");
    await installer.retryPendingCleanups("act-agent");
    assert.strictEqual(
      fs.existsSync(installer.getVersionDir("act-agent", "1.0.0")),
      false
    );
    assert.strictEqual(
      installer.getManifest("act-agent")?.pendingCleanup,
      undefined
    );
  });

  test("installation lock heartbeats prevent false stale reclamation, dead PIDs are reclaimed, and live busy locks time out clearly", async () => {
    const tgz = await buildTarGzBuffer([{ name: "agent-bin", content: "bin" }]);
    routes.set("/lock/1.0.0.tar.gz", { body: tgz });

    const installer = new AgentInstaller({
      storagePath: tmpRoot,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      lockHeartbeatMs: 30,
      lockStaleMs: 120,
      lockTimeoutMs: 250,
    });

    const lockDir = path.join(
      installer.getAgentDir("lock-agent"),
      ".install.lock"
    );
    const ownerFile = path.join(lockDir, "owner.json");
    fs.mkdirSync(lockDir, { recursive: true });
    // Live owner (current process pid) with fresh heartbeat -> concurrent install should wait and fail clearly
    fs.writeFileSync(
      ownerFile,
      JSON.stringify({
        pid: process.pid,
        acquiredAt: Date.now(),
        heartbeatAt: Date.now(),
      })
    );
    const keepFresh = setInterval(() => {
      if (fs.existsSync(ownerFile)) {
        fs.writeFileSync(
          ownerFile,
          JSON.stringify({
            pid: process.pid,
            acquiredAt: Date.now(),
            heartbeatAt: Date.now(),
          })
        );
      }
    }, 30);

    try {
      await assert.rejects(
        () =>
          installer.installOrUpdate(
            makeBinaryEntry(
              "lock-agent",
              "1.0.0",
              "/lock/1.0.0.tar.gz",
              "agent-bin"
            )
          ),
        /Another window is currently installing or updating agent "lock-agent"/
      );
    } finally {
      clearInterval(keepFresh);
    }

    // Dead PID owner whose grace window passed -> reclaimed immediately and install succeeds
    const oldTime = Date.now() - 5_000;
    fs.writeFileSync(
      ownerFile,
      JSON.stringify({
        pid: 999_999,
        acquiredAt: oldTime,
        heartbeatAt: oldTime,
      })
    );
    await installer.installOrUpdate(
      makeBinaryEntry("lock-agent", "1.0.0", "/lock/1.0.0.tar.gz", "agent-bin")
    );
    assert.strictEqual(
      installer.getManifest("lock-agent")?.currentVersion,
      "1.0.0"
    );
  });

  test("AgentPool.disposeIdleAgent only disposes shared entry without killing active isolated sessions", async () => {
    const disposedCommands: string[] = [];
    const pool = new AgentPool({
      agentConfigResolver: (id) => ({
        id,
        name: "Dual",
        source: "registry",
        version: "1.0.0",
        command: "/agents/1.0.0/bin",
        args: [],
        processMode: "isolated",
      }),
      clientFactory: (cfg) =>
        ({
          setAgent: () => {},
          getAgentId: () => cfg.id,
          getAgentName: () => cfg.name,
          getAgentConfig: () => cfg,
          isConnected: () => true,
          setOnStateChange: () => {},
          connect: async () => {},
          dispose: () => {
            disposedCommands.push(`${cfg.processMode}:${cfg.version}`);
          },
        }) as unknown as ACPClient,
    });

    await pool.getSessionClient("dual-agent", "/cwd", "iso-1");
    pool.registerSession("dual-agent", "iso-1");
    assert.deepStrictEqual(Array.from(pool.getActiveVersions("dual-agent")), [
      "1.0.0",
    ]);

    // No shared entry exists; disposeIdleAgent returns false and does not dispose isolated session
    assert.strictEqual(pool.disposeIdleAgent("dual-agent"), false);
    assert.deepStrictEqual(disposedCommands, []);
    assert.ok(pool.getSessionClientSync("dual-agent", "iso-1"));
    pool.dispose();
  });
});
