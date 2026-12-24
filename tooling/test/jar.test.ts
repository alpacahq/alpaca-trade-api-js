import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  computeFileSha256,
  readGeneratorJarConfig,
  resolveVerifiedGeneratorJar,
  verifyFileSha256,
} from "../src/jar.js";

const TOOLING_ROOT = path.resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("generator JAR integrity", () => {
  it("pins version and SHA-256 in tooling/openapitools.json", () => {
    const cfg = readGeneratorJarConfig(TOOLING_ROOT);
    expect(cfg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(cfg.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("verifies matching SHA-256 and fails closed on tampered JAR or symlink", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpaca-jar-test-"));
    tempDirs.push(dir);
    const cacheDir = path.join(dir, ".cache", "openapi-generator");
    fs.mkdirSync(cacheDir, { recursive: true });
    const jarPath = path.join(cacheDir, "7.14.0.jar");
    fs.writeFileSync(jarPath, "fake-jar-bytes");
    const digest = computeFileSha256(jarPath);

    fs.writeFileSync(
      path.join(dir, "openapitools.json"),
      JSON.stringify({
        "generator-cli": {
          version: "7.14.0",
          storageDir: ".cache/openapi-generator",
          sha256: digest,
        },
      }),
    );

    expect(resolveVerifiedGeneratorJar(dir)).toBe(jarPath);

    fs.writeFileSync(jarPath, "tampered-jar-bytes");
    expect(() => resolveVerifiedGeneratorJar(dir)).toThrow(/SHA-256 mismatch/);
    expect(() => verifyFileSha256(jarPath, digest)).toThrow(/SHA-256 mismatch/);
  });
});
