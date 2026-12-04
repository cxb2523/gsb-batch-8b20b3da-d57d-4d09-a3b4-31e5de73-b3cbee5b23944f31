import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { loadConfig, resetConfigCache, computeConfigFingerprint, describeConfigFingerprintChanges } from "../../src/utils/config.js";
import { analyzeCode } from "../../src/tools/check-code.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("config", () => {
  afterEach(() => {
    resetConfigCache();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("returns defaults when no config file", () => {
    const dir = createTempDir("guardvibe-config-");
    const config = loadConfig(dir);
    assert.deepStrictEqual(config.rules.disable, []);
    assert.strictEqual(config.scan.maxFileSize, 500 * 1024);
  });

  it("loads config from .guardviberc", () => {
    const dir = createTempDir("guardvibe-config-");
    writeFileSync(join(dir, ".guardviberc"), JSON.stringify({
      rules: { disable: ["VG030"] },
      scan: { exclude: ["test/"] },
    }));

    const config = loadConfig(dir);
    assert.deepStrictEqual(config.rules.disable, ["VG030"]);
    assert.deepStrictEqual(config.scan.exclude, ["test/"]);
  });

  it("disabled rules are excluded from findings", () => {
    const dir = createTempDir("guardvibe-config-");
    writeFileSync(join(dir, ".guardviberc"), JSON.stringify({
      rules: { disable: ["VG001"] },
    }));

    const findings = analyzeCode('const password = "abc123"', "javascript", undefined, undefined, dir);
    assert(!findings.some((finding) => finding.rule.id === "VG001"));
  });

  it("applies severity override from config", () => {
    const dir = createTempDir("guardvibe-config-");
    writeFileSync(join(dir, ".guardviberc"), JSON.stringify({
      rules: { severity: { VG001: "low" } },
    }));

    const findings = analyzeCode('const password = "abc123"', "javascript", undefined, undefined, dir);
    const vg001Findings = findings.filter((finding) => finding.rule.id === "VG001");
    if (vg001Findings.length > 0) {
      assert.strictEqual(vg001Findings[0].rule.severity, "low");
    }
  });

  it("isolates cached configs per project directory", () => {
    const firstDir = createTempDir("guardvibe-config-a-");
    const secondDir = createTempDir("guardvibe-config-b-");

    writeFileSync(join(firstDir, ".guardviberc"), JSON.stringify({
      rules: { disable: ["VG001"] },
    }));
    writeFileSync(join(secondDir, ".guardviberc"), JSON.stringify({
      rules: { disable: ["VG030"] },
    }));

    const firstConfig = loadConfig(firstDir);
    const secondConfig = loadConfig(secondDir);

    assert.deepStrictEqual(firstConfig.rules.disable, ["VG001"]);
    assert.deepStrictEqual(secondConfig.rules.disable, ["VG030"]);
  });

  it("loads plugins array from config", () => {
    const dir = mkdtempSync(join(tmpdir(), "gv-plugins-"));
    writeFileSync(
      join(dir, ".guardviberc"),
      JSON.stringify({ plugins: ["@guardvibe/rules-nextjs-pro", "./my-rules.js"] })
    );
    resetConfigCache();
    const config = loadConfig(dir);
    assert.deepStrictEqual(config.plugins, ["@guardvibe/rules-nextjs-pro", "./my-rules.js"]);
    rmSync(dir, { recursive: true });
  });

  it("returns empty plugins array when not specified", () => {
    const dir = mkdtempSync(join(tmpdir(), "gv-noplugins-"));
    writeFileSync(join(dir, ".guardviberc"), JSON.stringify({ rules: { disable: [] } }));
    resetConfigCache();
    const config = loadConfig(dir);
    assert.deepStrictEqual(config.plugins, []);
    rmSync(dir, { recursive: true });
  });

  it("uses defaults for malformed config fields", () => {
    const dir = createTempDir("guardvibe-config-");
    writeFileSync(join(dir, ".guardviberc"), JSON.stringify({
      rules: { disable: "not-an-array" },
      scan: { maxFileSize: "not-a-number" },
    }));

    const config = loadConfig(dir);
    assert.deepStrictEqual(config.rules.disable, []);
    assert.strictEqual(config.scan.maxFileSize, 500 * 1024);
  });

  it("warns on stderr when .guardviberc is not valid JSON (and falls back to defaults)", () => {
    const dir = createTempDir("guardvibe-config-");
    writeFileSync(join(dir, ".guardviberc"), "this is not json {");

    const originalError = console.error;
    let captured = "";
    console.error = (...args: unknown[]) => { captured += args.join(" "); };
    try {
      resetConfigCache();
      const config = loadConfig(dir);
      // Falls back to defaults rather than crashing
      assert.deepStrictEqual(config.rules.disable, []);
      assert.strictEqual(config.scan.maxFileSize, 500 * 1024);
    } finally {
      console.error = originalError;
    }
    // The user is warned that their config was ignored
    assert.match(captured, /\[guardvibe\] Warning: failed to parse/);
    assert.match(captured, /\.guardviberc/);
    assert.match(captured, /NOT applied/);
  });

  it("does NOT warn when no .guardviberc exists", () => {
    const dir = createTempDir("guardvibe-config-");
    const originalError = console.error;
    let captured = "";
    console.error = (...args: unknown[]) => { captured += args.join(" "); };
    try {
      resetConfigCache();
      loadConfig(dir);
    } finally {
      console.error = originalError;
    }
    assert.strictEqual(captured, "", "absence of config is not an error");
  });

  it("re-reads .guardviberc when it changes within the same process (no stale cache)", () => {
    const dir = createTempDir("guardvibe-config-");
    writeFileSync(join(dir, ".guardviberc"), JSON.stringify({ rules: { disable: ["VG001"] } }));
    resetConfigCache();

    const first = loadConfig(dir);
    assert.deepStrictEqual(first.rules.disable, ["VG001"]);

    // Rewrite the config without clearing the cache. A long-lived MCP process
    // must observe the new content, otherwise baseline fingerprints lag reality.
    writeFileSync(join(dir, ".guardviberc"), JSON.stringify({ rules: { disable: ["VG030"] } }));
    const second = loadConfig(dir);
    assert.deepStrictEqual(second.rules.disable, ["VG030"], "cache must invalidate on file change");
    assert.notStrictEqual(first, second);
  });

  it("re-reads .guardviberc when the newly written file has the same size", () => {
    const dir = createTempDir("guardvibe-config-");
    const write = (ids: string[]) =>
      writeFileSync(join(dir, ".guardviberc"), JSON.stringify({ rules: { disable: ids } }));
    // "VG001" and "VG030" are the same length → same file size.
    write(["VG001"]);
    resetConfigCache();
    const first = loadConfig(dir);
    assert.deepStrictEqual(first.rules.disable, ["VG001"]);

    write(["VG030"]);
    const second = loadConfig(dir);
    assert.deepStrictEqual(second.rules.disable, ["VG030"],
      "same-size rewrite must still invalidate the cache (mtime/ctime identity)");
  });

  it("picks up a .guardviberc that appears after defaults were cached", () => {
    const dir = createTempDir("guardvibe-config-");
    resetConfigCache();
    const defaults = loadConfig(dir);
    assert.deepStrictEqual(defaults.rules.disable, []);

    writeFileSync(join(dir, ".guardviberc"), JSON.stringify({ rules: { disable: ["VG001"] } }));
    const after = loadConfig(dir);
    assert.deepStrictEqual(after.rules.disable, ["VG001"], "a newly created config must not be masked by a cached default");
  });

  it("computeConfigFingerprint is order-independent and captures scope fields", () => {
    const first = computeConfigFingerprint({
      rules: { disable: ["VG030", "VG001"], severity: {} },
      scan: { exclude: ["zeta", "alpha"], maxFileSize: 1 },
      plugins: [],
    });
    const reordered = computeConfigFingerprint({
      rules: { disable: ["VG001", "VG030"], severity: {} },
      scan: { exclude: ["alpha", "zeta"], maxFileSize: 1 },
      plugins: [],
    });
    assert.deepStrictEqual(first.rules.disable, ["VG001", "VG030"], "disable list is canonically sorted");
    assert.deepStrictEqual(first.scan.exclude, ["alpha", "zeta"], "exclude list is canonically sorted");
    assert.equal(first.hash, reordered.hash, "semantically identical configs share a hash");

    const changed = computeConfigFingerprint({
      rules: { disable: ["VG001"], severity: {} },
      scan: { exclude: ["alpha"], maxFileSize: 1 },
      plugins: [],
    });
    assert.notEqual(first.hash, changed.hash, "different scope fields must change the hash");
  });

  it("describeConfigFingerprintChanges reports added/removed scope entries", () => {
    const current = computeConfigFingerprint({
      rules: { disable: ["VG001"], severity: {} },
      scan: { exclude: [], maxFileSize: 500 * 1024 },
      plugins: [],
    });
    const baseline = computeConfigFingerprint({
      rules: { disable: [], severity: {} },
      scan: { exclude: ["tests"], maxFileSize: 100 * 1024 },
      plugins: [],
    });
    const changes = describeConfigFingerprintChanges(current, baseline);
    const joined = changes.join("\n");
    assert.match(joined, /rules\.disable: added "VG001"/);
    assert.match(joined, /scan\.exclude: removed "tests"/);
    assert.match(joined, /scan\.maxFileSize: 102400 → 512000 bytes/);

    assert.deepStrictEqual(
      describeConfigFingerprintChanges(current, current), [],
      "identical fingerprints have no changes");
    const missing = describeConfigFingerprintChanges(current, undefined);
    assert(missing.length > 0, "a baseline without a fingerprint is treated as unverifiable");
  });
});
