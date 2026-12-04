/**
 * Baseline lifecycle tests.
 *
 * A baseline is a *snapshot of a scan under a specific config scope*, not a bare
 * report. These tests pin down the three behaviors that make that true:
 *   1. normal comparison against an unchanged config stays trustworthy
 *   2. a config-scope change (rules.disable / scan.exclude / maxFileSize) marks
 *      the baseline stale, loudly — never silently filters
 *   3. a missing or corrupted baseline is an error under --baseline, not an
 *      empty baseline
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  scanDirectory,
  BaselineError,
  baselineRegenerateHint,
  BASELINE_REGENERATE_HINT,
} from "../../src/tools/scan-directory.js";
import { resetConfigCache } from "../../src/utils/config.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gv-baseline-"));
  tempDirs.push(dir);
  return dir;
}

/** Vulnerable on purpose so the fixture yields findings. Built at runtime so the
 *  repo's own security scanner does not flag this test file. */
function vulnerableJs(): string {
  return ["const result = ev", "al(userInput);\n"].join("");
}

function writeConfig(dir: string, config: object): void {
  writeFileSync(join(dir, ".guardviberc"), JSON.stringify(config));
  // Tests rewrite the config rapidly; reset the cache so this suite exercises the
  // baseline semantics deterministically. (Cache invalidation itself is covered
  // separately in tests/tools/config.test.ts.)
  resetConfigCache();
}

/** Produce a real baseline snapshot the same way `--save-baseline` does. */
function saveBaseline(dir: string, baselinePath: string): string {
  const result = scanDirectory(dir, true, [], "json");
  writeFileSync(baselinePath, result);
  return result;
}

describe("scan-directory baseline lifecycle", () => {
  afterEach(() => {
    resetConfigCache();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("records a config fingerprint in saved scan JSON", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());
    writeFileSync(join(dir, ".guardviberc"), JSON.stringify({
      rules: { disable: ["VG030"] },
      scan: { exclude: ["generated"], maxFileSize: 1024 },
    }));
    resetConfigCache();

    const parsed = JSON.parse(scanDirectory(dir, true, [], "json"));
    const fingerprint = parsed.metadata?.configFingerprint;
    assert(fingerprint, "metadata.configFingerprint must exist for a saved snapshot");
    assert.deepStrictEqual(fingerprint.rules.disable, ["VG030"]);
    assert.deepStrictEqual(fingerprint.scan.exclude, ["generated"]);
    assert.equal(fingerprint.scan.maxFileSize, 1024);
    assert.match(fingerprint.hash, /^[a-f0-9]{64}$/, "hash is a sha256 hex digest");
  });

  it("normal comparison against the same config is fresh and reports unchanged findings", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());
    writeConfig(dir, { rules: { disable: [] } });

    const baselinePath = join(dir, "baseline.json");
    const first = JSON.parse(saveBaseline(dir, baselinePath));
    assert(first.summary.total > 0, "fixture must produce findings");

    const second = JSON.parse(scanDirectory(dir, true, [], "json", undefined, baselinePath, { strictBaseline: true }));
    assert.equal(second.summary.baselineStatus, "fresh");
    assert.equal(second.summary.baselineStale, false);
    assert.equal(second.summary.baselineStaleReasons, undefined);
    assert.equal(second.baselineInfo.status, "fresh");
    assert.equal(second.baselineDiff.new, 0, "no code/config change → nothing new");
    assert.equal(second.baselineDiff.fixed, 0, "no code/config change → nothing fixed");
    assert(second.baselineDiff.unchanged > 0, "existing findings stay unchanged");
  });

  it("marks the baseline stale when rules.disable changes — without silently filtering", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());

    writeConfig(dir, { rules: { disable: [] } });
    const baselinePath = join(dir, "baseline.json");
    const first = JSON.parse(saveBaseline(dir, baselinePath));
    const baselineTotal = first.summary.total;

    // Disabling the rule that produced the findings makes the old baseline
    // unusable as a "fixed findings" reference: absence now says nothing.
    writeConfig(dir, { rules: { disable: ["VG014"] } });
    const second = JSON.parse(scanDirectory(dir, true, [], "json", undefined, baselinePath, { strictBaseline: true }));

    assert.equal(second.summary.baselineStatus, "stale");
    assert.equal(second.summary.baselineStale, true);
    assert.match(second.summary.baselineStaleReasons.join("\n"), /rules\.disable: added "VG014"/);
    assert.equal(second.summary.baselineRegenerateCommand, baselineRegenerateHint(baselinePath));
    assert.equal(second.baselineInfo.status, "stale");

    // Never silently filter: the diff is still computed and surfaced, just flagged.
    assert(second.baselineDiff, "diff must still be present for a stale baseline");
    assert.equal(second.baselineDiff.stale, true);
    assert.equal(
      second.baselineDiff.fixed,
      baselineTotal,
      "findings vanishing due to a disabled rule must be flagged as stale (and not silently dropped)",
    );  });

  it("marks the baseline stale when scan.exclude changes", () => {
    const dir = createTempDir();
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "app.js"), vulnerableJs());
    writeFileSync(join(dir, "tests", "leak.js"), vulnerableJs());

    writeConfig(dir, { scan: { exclude: [] } });
    const baselinePath = join(dir, "baseline.json");
    saveBaseline(dir, baselinePath);

    // Excluding `tests` removes findings the baseline recorded. Without a staleness
    // check those look "fixed", and newly-excluded files' findings would be silently
    // swallowed on later scans.
    writeConfig(dir, { scan: { exclude: ["tests"] } });
    const second = JSON.parse(scanDirectory(dir, true, [], "json", undefined, baselinePath, { strictBaseline: true }));

    assert.equal(second.summary.baselineStatus, "stale");
    assert.match(second.summary.baselineStaleReasons.join("\n"), /scan\.exclude: added "tests"/);
    assert(second.baselineDiff.fixed > 0, "diff computed across the scope change, and flagged");
  });

  it("marks the baseline stale when maxFileSize changes", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());

    writeConfig(dir, { scan: { maxFileSize: 500 * 1024 } });
    const baselinePath = join(dir, "baseline.json");
    saveBaseline(dir, baselinePath);

    writeConfig(dir, { scan: { maxFileSize: 10 } }); // 10 bytes → app.js is skipped
    const second = JSON.parse(scanDirectory(dir, true, [], "json", undefined, baselinePath, { strictBaseline: true }));
    assert.equal(second.summary.baselineStatus, "stale");
    assert.match(second.summary.baselineStaleReasons.join("\n"), /scan\.maxFileSize: \d+ → 10 bytes/);
  });

  it("treats a baseline saved before fingerprinting existed as stale (unverifiable)", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());
    writeConfig(dir, { rules: { disable: [] } });

    const baselinePath = join(dir, "baseline.json");
    writeFileSync(baselinePath, JSON.stringify({
      metadata: { scanId: "legacy", timestamp: "2024-01-01T00:00:00Z" },
      baseline: [],
    }));

    const parsed = JSON.parse(scanDirectory(dir, true, [], "json", undefined, baselinePath, { strictBaseline: true }));
    assert.equal(parsed.summary.baselineStatus, "stale", "a baseline without a fingerprint cannot be trusted");
    assert.match(parsed.summary.baselineStaleReasons.join("\n"), /no recorded config fingerprint/);
  });

  it("markdown output loudly flags a stale baseline and prints the regeneration command", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());
    writeConfig(dir, { rules: { disable: [] } });

    const baselinePath = join(dir, "baseline.json");
    saveBaseline(dir, baselinePath);
    writeConfig(dir, { rules: { disable: ["VG014"] } });

    const md = scanDirectory(dir, true, [], "markdown", undefined, baselinePath, { strictBaseline: true });
    assert.match(md, /Baseline Comparison — STALE BASELINE/);
    assert.match(md, /This baseline is STALE/);
    assert.match(md, /rules\.disable: added "VG014"/);
    assert(md.includes(`--save-baseline ${baselinePath}`), "must print an executable regeneration command");
  });

  it("throws BaselineError for a missing baseline file under strict mode", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());
    writeConfig(dir, { rules: { disable: [] } });

    const missing = join(dir, "does-not-exist.json");
    assert.throws(
      () => scanDirectory(dir, true, [], "json", undefined, missing, { strictBaseline: true }),
      (err: unknown) => err instanceof BaselineError && /could not be read or parsed/.test(err.message),
    );
  });

  it("throws BaselineError for a corrupted JSON baseline under strict mode", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());
    writeConfig(dir, { rules: { disable: [] } });

    const baselinePath = join(dir, "baseline.json");
    writeFileSync(baselinePath, "{ not valid json");
    assert.throws(
      () => scanDirectory(dir, true, [], "json", undefined, baselinePath, { strictBaseline: true }),
      (err: unknown) => err instanceof BaselineError && /could not be read or parsed/.test(err.message),
    );
  });

  it("throws BaselineError when the JSON parses but is not a scan report", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());
    writeConfig(dir, { rules: { disable: [] } });

    const baselinePath = join(dir, "baseline.json");
    writeFileSync(baselinePath, JSON.stringify(["not", "a", "report"]));
    assert.throws(
      () => scanDirectory(dir, true, [], "json", undefined, baselinePath, { strictBaseline: true }),
      (err: unknown) => err instanceof BaselineError && /not a GuardVibe scan report/.test(err.message),
    );
  });

  it("non-strict mode keeps the old graceful behavior but exposes the error", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());
    writeConfig(dir, { rules: { disable: [] } });

    const baselinePath = join(dir, "baseline.json");
    writeFileSync(baselinePath, "garbage");

    const parsed = JSON.parse(scanDirectory(dir, true, [], "json", undefined, baselinePath));
    assert.equal(parsed.summary.baselineStatus, "error");
    assert.match(parsed.summary.baselineError, /could not be read or parsed/);
    assert.equal(parsed.baselineDiff, undefined, "no diff is fabricated from an unusable baseline");
  });

  it("omits baseline metadata entirely when no --baseline was requested", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());
    writeConfig(dir, { rules: { disable: [] } });

    const parsed = JSON.parse(scanDirectory(dir, true, [], "json"));
    assert.equal(parsed.summary.baselineStatus, undefined);
    assert.equal(parsed.baselineInfo, undefined);
    assert.equal(parsed.baselineDiff, undefined);
    // The snapshot payload is still present — that is what --save-baseline writes.
    assert(Array.isArray(parsed.baseline));
  });

  it("the fingerprint does not lag the on-disk config across scans in one process", () => {
    // No resetConfigCache() between the two scans: this is exactly the long-lived
    // MCP-server / multi-call scenario. The second scan must see the new config,
    // and must therefore classify the baseline saved by the first scan as stale.
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());

    writeFileSync(join(dir, ".guardviberc"), JSON.stringify({ rules: { disable: [] } }));
    resetConfigCache();
    const baselinePath = join(dir, "baseline.json");
    const first = JSON.parse(saveBaseline(dir, baselinePath));
    const firstHash = first.metadata.configFingerprint.hash;

    // Rewrite the config WITHOUT touching the cache.
    writeFileSync(join(dir, ".guardviberc"), JSON.stringify({ rules: { disable: ["VG014"] } }));
    const second = JSON.parse(scanDirectory(dir, true, [], "json", undefined, baselinePath, { strictBaseline: true }));

    assert.notEqual(
      second.metadata.configFingerprint.hash,
      firstHash,
      "the second scan's fingerprint must reflect the new file, not the cached config",
    );
    assert.equal(second.summary.baselineStatus, "stale", "stale baseline detected from the fresh fingerprint");
    assert.match(second.summary.baselineStaleReasons.join("\n"), /rules\.disable: added "VG014"/);
  });

  it("BASELINE_REGENERATE_HINT is a runnable scan --save-baseline command", () => {
    assert.match(BASELINE_REGENERATE_HINT, /guardvibe scan .* --format json --save-baseline /);
    assert.equal(baselineRegenerateHint(), BASELINE_REGENERATE_HINT);
  });

  it("a baseline saved through the CLI strip path has no comparison metadata", () => {
    // Simulates the CLI's save step: delete diff/info before writing the snapshot.
    const dir = createTempDir();
    writeFileSync(join(dir, "app.js"), vulnerableJs());
    writeConfig(dir, { rules: { disable: [] } });

    const scanJson = JSON.parse(scanDirectory(dir, true, [], "json", undefined, join(dir, "old.json"), { strictBaseline: false }));
    delete scanJson.baselineDiff;
    delete scanJson.baselineInfo;
    delete scanJson.summary.baselineStatus;
    delete scanJson.summary.baselineStale;
    delete scanJson.summary.baselineStaleReasons;
    delete scanJson.summary.baselineRegenerateCommand;
    delete scanJson.summary.baselineError;

    const baselinePath = join(dir, "clean-baseline.json");
    writeFileSync(baselinePath, JSON.stringify(scanJson));

    const reread = JSON.parse(readFileSync(baselinePath, "utf-8"));
    assert.equal(reread.baselineDiff, undefined);
    assert.equal(reread.summary.baselineStatus, undefined);
    assert(reread.metadata.configFingerprint, "snapshot still carries the fingerprint");

    // And a clean snapshot compares as fresh.
    const compared = JSON.parse(scanDirectory(dir, true, [], "json", undefined, baselinePath, { strictBaseline: true }));
    assert.equal(compared.summary.baselineStatus, "fresh");
  });
});
