import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as path from "path";
import { Transform } from "stream";
import * as tarStream from "tar-stream";
import unbzip2Stream from "unbzip2-stream";
import * as yauzl from "yauzl";
import * as zlib from "zlib";

export type ArchiveFormat = "zip" | "tar.gz" | "tar.bz2" | "raw";

export interface DownloadOptions {
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  expectedSha256?: string;
  signal?: AbortSignal;
  onProgress?: (downloadedBytes: number, totalBytes?: number) => void;
  headers?: Record<string, string>;
}

export interface DownloadResult {
  bytes: number;
  sha256: string;
  contentType?: string;
  finalUrl: string;
}

export interface ExtractLimits {
  maxFiles?: number;
  maxTotalBytes?: number;
  stripComponents?: number;
  filter?: (relativePath: string) => boolean;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024; // 1 GB
const DEFAULT_MAX_FILES = 10_000;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024; // 512 MB

/**
 * Resolve a relative archive entry path safely within `rootDir`,
 * rejecting path traversal, drive-letter prefixes, and NUL bytes.
 */
export function safeResolveWithin(rootDir: string, entryName: string): string {
  if (!entryName || entryName.includes("\0")) {
    throw new Error(`Unsafe archive entry path: "${entryName}"`);
  }
  const normalizedSlashes = entryName.replace(/\\/g, "/");
  if (
    normalizedSlashes.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalizedSlashes)
  ) {
    throw new Error(`Absolute path not allowed in archive: "${entryName}"`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, normalizedSlashes);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Archive entry escapes target directory: "${entryName}"`);
  }
  return resolvedTarget;
}

/**
 * Strip leading path components from a tar/zip entry name.
 * Returns null if the entry should be skipped because it has fewer components.
 */
export function stripPathComponents(
  entryName: string,
  stripCount: number
): string | null {
  const parts = entryName
    .replace(/\\/g, "/")
    .split("/")
    .filter((p) => p.length > 0 && p !== ".");
  if (parts.length <= stripCount) {
    return null;
  }
  return parts.slice(stripCount).join("/");
}

/**
 * Detect archive format using file magic bytes first, then URL pathname and Content-Type.
 */
export function detectArchiveFormat(
  url: string,
  contentType?: string,
  headerBytes?: Buffer
): ArchiveFormat {
  if (headerBytes && headerBytes.length >= 2) {
    if (
      headerBytes.length >= 4 &&
      headerBytes[0] === 0x50 &&
      headerBytes[1] === 0x4b &&
      (headerBytes[2] === 0x03 ||
        headerBytes[2] === 0x05 ||
        headerBytes[2] === 0x07)
    ) {
      return "zip";
    }
    if (headerBytes[0] === 0x1f && headerBytes[1] === 0x8b) {
      return "tar.gz";
    }
    if (
      headerBytes.length >= 3 &&
      headerBytes[0] === 0x42 &&
      headerBytes[1] === 0x5a &&
      headerBytes[2] === 0x68
    ) {
      return "tar.bz2";
    }
  }

  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    // Use raw string if not a valid full URL
  }
  const lowerPath = pathname.toLowerCase();
  if (lowerPath.endsWith(".zip")) {
    return "zip";
  }
  if (lowerPath.endsWith(".tar.gz") || lowerPath.endsWith(".tgz")) {
    return "tar.gz";
  }
  if (lowerPath.endsWith(".tar.bz2") || lowerPath.endsWith(".tbz2")) {
    return "tar.bz2";
  }

  const lowerCt = (contentType ?? "").toLowerCase();
  if (lowerCt.includes("application/zip")) {
    return "zip";
  }
  if (lowerCt.includes("application/x-bzip2")) {
    return "tar.bz2";
  }
  if (
    lowerCt.includes("application/gzip") ||
    lowerCt.includes("application/x-gzip")
  ) {
    return "tar.gz";
  }

  return "raw";
}

/**
 * Read up to `numBytes` from the beginning of a file.
 */
export async function readMagicBytes(
  filePath: string,
  numBytes = 16
): Promise<Buffer> {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const buf = Buffer.alloc(numBytes);
    const { bytesRead } = await handle.read(buf, 0, numBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Download an HTTP/HTTPS URL directly to `destFile` while computing SHA-256.
 * Cleans up partial `destFile` on error, cancellation, or SHA-256 mismatch.
 */
export async function downloadToFile(
  url: string,
  destFile: string,
  options: DownloadOptions = {}
): Promise<DownloadResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;

  await fs.promises.mkdir(path.dirname(destFile), { recursive: true });

  const attemptDownload = (
    currentUrl: string,
    redirectsLeft: number
  ): Promise<DownloadResult> =>
    new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new Error("Download cancelled"));
        return;
      }

      let parsed: URL;
      try {
        parsed = new URL(currentUrl);
      } catch {
        reject(new Error(`Invalid download URL: "${currentUrl}"`));
        return;
      }

      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        reject(new Error(`Unsupported download protocol "${parsed.protocol}"`));
        return;
      }

      const client = parsed.protocol === "https:" ? https : http;
      let settled = false;
      let writeStream: fs.WriteStream | undefined;
      let activeRes: http.IncomingMessage | undefined;

      const fail = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        options.signal?.removeEventListener("abort", onAbort);
        if (activeRes && writeStream) {
          activeRes.unpipe(writeStream);
        }
        activeRes?.destroy();
        req.destroy();
        const stream = writeStream;
        const finishReject = (): void => {
          void fs.promises.rm(destFile, { force: true }).catch(() => {});
          reject(err);
        };
        if (stream && !stream.closed) {
          stream.once("close", finishReject);
          stream.destroy();
        } else {
          finishReject();
        }
      };

      const onAbort = (): void => {
        fail(new Error("Download cancelled"));
      };

      const req = client.get(
        parsed,
        {
          headers: {
            "User-Agent": "vscode-acp-chat",
            ...(options.headers ?? {}),
          },
          timeout: timeoutMs,
        },
        (res) => {
          activeRes = res;
          const status = res.statusCode ?? 0;
          if (
            status >= 300 &&
            status < 400 &&
            res.headers.location &&
            redirectsLeft > 0
          ) {
            res.resume();
            options.signal?.removeEventListener("abort", onAbort);
            const nextUrl = new URL(res.headers.location, parsed).toString();
            void attemptDownload(nextUrl, redirectsLeft - 1).then(
              resolve,
              reject
            );
            return;
          }

          if (status < 200 || status >= 300) {
            res.resume();
            fail(new Error(`HTTP ${status} downloading ${currentUrl}`));
            return;
          }

          const totalHeader = res.headers["content-length"];
          const totalBytes =
            typeof totalHeader === "string" && /^\d+$/.test(totalHeader)
              ? parseInt(totalHeader, 10)
              : undefined;

          if (totalBytes !== undefined && totalBytes > maxBytes) {
            res.resume();
            fail(
              new Error(
                `Download exceeds maximum allowed size (${totalBytes} > ${maxBytes} bytes)`
              )
            );
            return;
          }

          const hash = crypto.createHash("sha256");
          let downloadedBytes = 0;
          writeStream = fs.createWriteStream(destFile);

          res.on("data", (chunk: Buffer) => {
            downloadedBytes += chunk.length;
            if (downloadedBytes > maxBytes) {
              fail(
                new Error(
                  `Download exceeds maximum allowed size (${maxBytes} bytes)`
                )
              );
              return;
            }
            hash.update(chunk);
            options.onProgress?.(downloadedBytes, totalBytes);
          });

          res.on("error", (err) => fail(err));
          writeStream.on("error", (err) => fail(err));
          writeStream.on("finish", () => {
            if (settled) {
              return;
            }
            settled = true;
            options.signal?.removeEventListener("abort", onAbort);
            const sha256 = hash.digest("hex");
            if (
              options.expectedSha256 &&
              sha256.toLowerCase() !== options.expectedSha256.toLowerCase()
            ) {
              void fs.promises.rm(destFile, { force: true }).catch(() => {});
              reject(
                new Error(
                  `SHA-256 mismatch: expected ${options.expectedSha256}, got ${sha256}`
                )
              );
              return;
            }
            const ctHeader = res.headers["content-type"];
            resolve({
              bytes: downloadedBytes,
              sha256,
              contentType: typeof ctHeader === "string" ? ctHeader : undefined,
              finalUrl: currentUrl,
            });
          });

          res.pipe(writeStream);
        }
      );

      req.on("timeout", () => {
        fail(new Error(`Download timed out after ${timeoutMs}ms`));
      });
      req.on("error", (err) => fail(err));
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });

  return attemptDownload(url, maxRedirects);
}

/**
 * Extract a `.zip` archive safely into `destDir` using `yauzl`.
 * Rejects symlinks, path traversal, and bombs exceeding byte/file limits.
 */
export async function extractZip(
  archivePath: string,
  destDir: string,
  limits: ExtractLimits = {}
): Promise<void> {
  const maxFiles = limits.maxFiles ?? DEFAULT_MAX_FILES;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const stripCount = limits.stripComponents ?? 0;

  await fs.promises.mkdir(destDir, { recursive: true });

  return new Promise((resolve, reject) => {
    yauzl.open(archivePath, { lazyEntries: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(openErr ?? new Error("Failed to open zip archive"));
        return;
      }

      let filesSeen = 0;
      let totalBytesWritten = 0;
      let finished = false;
      let zipClosed = false;
      let activeOut: fs.WriteStream | undefined;

      zipfile.once("close", () => {
        zipClosed = true;
      });

      const waitCloseAndSettle = (cb: () => void): void => {
        const finalize = (): void => {
          if (zipClosed) {
            cb();
            return;
          }
          zipfile.once("close", cb);
          if (zipfile.isOpen) {
            try {
              zipfile.close();
            } catch {
              cb();
            }
          }
        };

        if (activeOut && !activeOut.closed) {
          const outStream = activeOut;
          outStream.once("close", finalize);
          outStream.destroy();
        } else {
          finalize();
        }
      };

      const abort = (err: Error): void => {
        if (finished) {
          return;
        }
        finished = true;
        waitCloseAndSettle(() => reject(err));
      };

      zipfile.on("error", (err) => abort(err));
      zipfile.on("end", () => {
        if (!finished) {
          finished = true;
          waitCloseAndSettle(() => resolve());
        }
      });

      zipfile.on("entry", (entry: yauzl.Entry) => {
        const unixMode = entry.externalFileAttributes >>> 16;
        const fileType = unixMode & 0o170000;
        if (fileType === 0o120000) {
          abort(
            new Error(`Symlinks are not allowed in archive: ${entry.fileName}`)
          );
          return;
        }

        const relPath =
          stripCount > 0
            ? stripPathComponents(entry.fileName, stripCount)
            : entry.fileName;

        if (!relPath) {
          zipfile.readEntry();
          return;
        }

        if (
          limits.filter &&
          !entry.fileName.endsWith("/") &&
          !limits.filter(relPath)
        ) {
          zipfile.readEntry();
          return;
        }

        let targetPath: string;
        try {
          targetPath = safeResolveWithin(destDir, relPath);
        } catch (err) {
          abort(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        filesSeen++;
        if (filesSeen > maxFiles) {
          abort(new Error(`Archive exceeds maximum file count (${maxFiles})`));
          return;
        }

        if (entry.fileName.endsWith("/")) {
          fs.promises.mkdir(targetPath, { recursive: true }).then(
            () => zipfile.readEntry(),
            (err) => abort(err)
          );
          return;
        }

        fs.promises
          .mkdir(path.dirname(targetPath), { recursive: true })
          .then(() => {
            zipfile.openReadStream(entry, (streamErr, readStream) => {
              if (streamErr || !readStream) {
                abort(streamErr ?? new Error("Failed to read zip entry"));
                return;
              }
              const out = fs.createWriteStream(targetPath);
              activeOut = out;
              out.once("close", () => {
                if (activeOut === out) {
                  activeOut = undefined;
                }
              });
              readStream.on("data", (chunk: Buffer) => {
                totalBytesWritten += chunk.length;
                if (totalBytesWritten > maxTotalBytes) {
                  readStream.destroy();
                  out.destroy();
                  abort(
                    new Error(
                      `Archive exceeds maximum extracted size (${maxTotalBytes} bytes)`
                    )
                  );
                }
              });
              readStream.on("error", (err) => abort(err));
              out.on("error", (err) => abort(err));
              out.on("close", () => {
                if (finished) {
                  return;
                }
                const mode = unixMode & 0o777;
                const applyMode =
                  process.platform !== "win32" && mode !== 0
                    ? fs.promises.chmod(targetPath, mode)
                    : Promise.resolve();
                applyMode.then(
                  () => zipfile.readEntry(),
                  (err) => abort(err)
                );
              });
              readStream.pipe(out);
            });
          })
          .catch((err) => abort(err));
      });

      zipfile.readEntry();
    });
  });
}

/**
 * Extract a tar stream (after gunzip or unbzip2 decompression) safely into `destDir`.
 * Strictly rejects symlinks, hardlinks, path traversal, and excessive size/count.
 */
export async function extractTarFromStream(
  decompressedStream: NodeJS.ReadableStream,
  destDir: string,
  limits: ExtractLimits = {}
): Promise<void> {
  const maxFiles = limits.maxFiles ?? DEFAULT_MAX_FILES;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const stripCount = limits.stripComponents ?? 0;

  await fs.promises.mkdir(destDir, { recursive: true });

  return new Promise((resolve, reject) => {
    const extract = tarStream.extract();
    let filesSeen = 0;
    let totalBytesWritten = 0;
    let settled = false;
    let activeOut: fs.WriteStream | undefined;

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      extract.destroy();
      if (activeOut && !activeOut.closed) {
        const outStream = activeOut;
        outStream.once("close", () => reject(err));
        outStream.destroy();
        return;
      }
      reject(err);
    };

    decompressedStream.on("error", (err: Error) => fail(err));
    extract.on("error", (err: Error) => fail(err));
    extract.on("finish", () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });

    extract.on("entry", (header, stream, next) => {
      if (header.type === "symlink" || header.type === "link") {
        stream.resume();
        fail(
          new Error(
            `Links are not allowed in archive (${header.type}): ${header.name}`
          )
        );
        return;
      }

      const entryType = header.type as string | undefined;
      if (entryType === "pax-header" || entryType === "pax-global-header") {
        stream.resume();
        next();
        return;
      }

      if (header.type !== "file" && header.type !== "directory") {
        stream.resume();
        fail(
          new Error(
            `Unsupported tar entry type "${header.type}": ${header.name}`
          )
        );
        return;
      }

      const relPath =
        stripCount > 0
          ? stripPathComponents(header.name, stripCount)
          : header.name.replace(/\\/g, "/");

      if (!relPath || relPath === "." || relPath === "./") {
        stream.resume();
        next();
        return;
      }

      if (header.type === "file" && limits.filter && !limits.filter(relPath)) {
        stream.resume();
        next();
        return;
      }

      let targetPath: string;
      try {
        targetPath = safeResolveWithin(destDir, relPath);
      } catch (err) {
        stream.resume();
        fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      filesSeen++;
      if (filesSeen > maxFiles) {
        stream.resume();
        fail(new Error(`Archive exceeds maximum file count (${maxFiles})`));
        return;
      }

      if (header.type === "directory") {
        stream.resume();
        fs.promises.mkdir(targetPath, { recursive: true }).then(
          () => next(),
          (err) => fail(err)
        );
        return;
      }

      fs.promises
        .mkdir(path.dirname(targetPath), { recursive: true })
        .then(() => {
          const out = fs.createWriteStream(targetPath);
          activeOut = out;
          out.once("close", () => {
            if (activeOut === out) {
              activeOut = undefined;
            }
          });
          stream.on("data", (chunk: unknown) => {
            totalBytesWritten += Buffer.isBuffer(chunk)
              ? chunk.length
              : Buffer.byteLength(String(chunk));
            if (totalBytesWritten > maxTotalBytes) {
              stream.destroy();
              out.destroy();
              fail(
                new Error(
                  `Archive exceeds maximum extracted size (${maxTotalBytes} bytes)`
                )
              );
            }
          });
          stream.on("error", (err) => fail(err));
          out.on("error", (err) => fail(err));
          out.on("close", () => {
            if (settled) {
              return;
            }
            const mode = (header.mode ?? 0) & 0o777;
            const applyMode =
              process.platform !== "win32" && mode !== 0
                ? fs.promises.chmod(targetPath, mode)
                : Promise.resolve();
            applyMode.then(
              () => next(),
              (err) => fail(err)
            );
          });
          stream.pipe(out);
        })
        .catch((err) => {
          stream.resume();
          fail(err);
        });
    });

    decompressedStream.pipe(extract);
  });
}

/**
 * Extract a `.zip`, `.tar.gz`, or `.tar.bz2` archive into `destDir`.
 */
export async function extractArchive(
  archivePath: string,
  destDir: string,
  format: Exclude<ArchiveFormat, "raw">,
  limits: ExtractLimits = {}
): Promise<void> {
  if (format === "zip") {
    return extractZip(archivePath, destDir, limits);
  }

  const fileStream = fs.createReadStream(archivePath);
  const decompressor: Transform =
    format === "tar.gz"
      ? zlib.createGunzip()
      : (unbzip2Stream() as unknown as Transform);

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      fileStream.unpipe(decompressor);
      decompressor.destroy();
      if (fileStream.closed) {
        cb();
        return;
      }
      fileStream.once("close", cb);
      fileStream.destroy();
    };

    const onErr = (err: Error): void => {
      finish(() => reject(err));
    };
    fileStream.on("error", onErr);
    decompressor.on("error", onErr);

    extractTarFromStream(fileStream.pipe(decompressor), destDir, limits).then(
      () => {
        finish(() => resolve());
      },
      onErr
    );
  });
}
