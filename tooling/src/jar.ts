import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface GeneratorJarConfig {
  version: string;
  storageDir: string;
  sha256: string;
}

export function readGeneratorJarConfig(toolingRoot: string): GeneratorJarConfig {
  const configPath = path.join(toolingRoot, "openapitools.json");
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
    "generator-cli"?: {
      version?: unknown;
      storageDir?: unknown;
      sha256?: unknown;
    };
  };
  const cli = raw["generator-cli"];
  if (!cli || typeof cli !== "object") {
    throw new Error(`Missing "generator-cli" config in ${configPath}`);
  }
  if (typeof cli.version !== "string" || !VERSION_PATTERN.test(cli.version)) {
    throw new Error(`Invalid generator version in ${configPath}: ${String(cli.version)}`);
  }
  if (typeof cli.sha256 !== "string" || !SHA256_PATTERN.test(cli.sha256)) {
    throw new Error(`Missing or invalid generator sha256 in ${configPath}: ${String(cli.sha256)}`);
  }
  const storageDir =
    typeof cli.storageDir === "string" && cli.storageDir.trim().length > 0
      ? cli.storageDir.trim()
      : ".cache/openapi-generator";
  return {
    version: cli.version,
    storageDir,
    sha256: cli.sha256,
  };
}

const MAX_JAR_BYTES = 100 * 1024 * 1024;

function readRegularFileBuffer(filePath: string, maxBytes: number): Buffer {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw new Error(`Generator jar not found at ${filePath}; run ensure-jar.sh first`);
    }
    if (code === "ELOOP" || code === "EFTYPE" || code === "EISDIR") {
      throw new Error(`Refusing non-regular generator jar file or symlink: ${filePath}`);
    }
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing non-regular generator jar file: ${filePath}`);
    }
    if (stat.size > maxBytes) {
      throw new Error(
        `Generator jar ${filePath} (${stat.size} bytes) exceeds max allowed ${maxBytes} bytes`,
      );
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function verifyBufferSha256(buf: Buffer, label: string, expectedSha256: string): void {
  if (!SHA256_PATTERN.test(expectedSha256)) {
    throw new Error(`Invalid expected SHA-256 digest: ${expectedSha256}`);
  }
  const actual = createHash("sha256").update(buf).digest("hex");
  const actualBuf = Buffer.from(actual, "hex");
  const expectedBuf = Buffer.from(expectedSha256, "hex");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new Error(
      `SHA-256 mismatch for ${label}: expected ${expectedSha256}, received ${actual}`,
    );
  }
}

export function computeFileSha256(filePath: string): string {
  return createHash("sha256").update(readRegularFileBuffer(filePath, MAX_JAR_BYTES)).digest("hex");
}

export function verifyFileSha256(filePath: string, expectedSha256: string): void {
  const buf = readRegularFileBuffer(filePath, MAX_JAR_BYTES);
  verifyBufferSha256(buf, filePath, expectedSha256);
}

/**
 * Resolve the pinned openapi-generator JAR path and verify its SHA-256 digest
 * immediately before invoking `java -jar`.
 */
export function resolveVerifiedGeneratorJar(toolingRoot: string): string {
  const { version, storageDir, sha256 } = readGeneratorJarConfig(toolingRoot);
  const expandedStorage = storageDir.startsWith("~")
    ? path.join(os.homedir(), storageDir.slice(1))
    : path.resolve(toolingRoot, storageDir);
  const jarPath = path.resolve(expandedStorage, `${version}.jar`);
  const rel = path.relative(expandedStorage, jarPath);
  if (rel !== `${version}.jar` || rel.includes("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing unsafe generator jar path: ${jarPath}`);
  }
  const buf = readRegularFileBuffer(jarPath, MAX_JAR_BYTES);
  verifyBufferSha256(buf, jarPath, sha256);
  return jarPath;
}
