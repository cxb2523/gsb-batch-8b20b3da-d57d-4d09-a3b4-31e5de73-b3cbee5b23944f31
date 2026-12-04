import { readFileSync, statSync } from "fs";
import { createHash } from "crypto";
import { join, resolve, dirname } from "path";

export interface PolicyException {
  ruleId: string;
  reason: string;
  approvedBy?: string;
  expiresAt?: string;  // ISO date — exception expires after this date
  files?: string[];    // only apply to these files (glob patterns)
}

export interface CompliancePolicy {
  frameworks: string[];           // ["SOC2", "GDPR", "ISO27001"]
  failOn: "critical" | "high" | "medium" | "low";
  exceptions: PolicyException[];
  requiredControls?: string[];    // controls that MUST pass, e.g. ["SOC2:CC6.1"]
}

export interface GuardVibeConfig {
  rules: {
    disable: string[];
    severity: Record<string, string>;
  };
  scan: {
    exclude: string[];
    maxFileSize: number;
  };
  plugins: string[];
  compliance?: CompliancePolicy;
  /** Custom auth function names that GuardVibe should recognize as auth guards.
   *  e.g. ["requireAdmin", "verifyUser", "ensureLoggedIn"]
   *  These are added ON TOP of the built-in pattern-agnostic detection. */
  authFunctions?: string[];
  /** Routes that are intentionally public (no auth required).
   *  e.g. [{"path": "/blog", "reason": "Public page"}]
   *  These are excluded from auth-coverage unprotected count. */
  authExceptions?: Array<{ path: string; reason: string }>;
  /** Score calculation tweaks. Default density model is "linear" (matches
   *  pre-v3.0.50 behavior). Set to "exponential" for smoother decay past
   *  density 5 — projects with many medium findings will see slightly higher
   *  scores under exponential, projects with concentrated criticals will see
   *  lower. CI gates set on absolute score should keep the default. */
  scoring?: {
    densityModel?: "linear" | "exponential";
  };
  /** Slopsquat / hallucinated-package detector (`slopscan`) settings.
   *  - online: query the npm registry for existence/age/downloads (default true for the
   *    standalone tool; full_audit always runs offline-only regardless).
   *  - allow: package names to treat as intentional (e.g. private/unpublished or
   *    path-aliased imports) so they are never flagged as phantom imports. */
  slopscan?: {
    online?: boolean;
    allow?: string[];
  };
}

const DEFAULT_CONFIG: GuardVibeConfig = {
  rules: { disable: [], severity: {} },
  scan: { exclude: [], maxFileSize: 500 * 1024 },
  plugins: [],
  compliance: undefined,
};

/** Snapshot of the config inputs that decide *which* findings a scan can produce.
 *  Saved with every baseline so `--baseline` can tell whether the old snapshot was
 *  taken under the same scan scope. Changing `rules.disable`, `scan.exclude`, or
 *  `scan.maxFileSize` makes an old baseline stale: findings may disappear (newly
 *  disabled rules / excluded files) or reappear (re-enabled rules) without any code
 *  change, so comparing across the change silently mislabels them as fixed/new. */
export interface ConfigFingerprint {
  rules: { disable: string[] };
  scan: { exclude: string[]; maxFileSize: number };
  /** Stable sha256 over the canonical (order-independent) fingerprint fields. */
  hash: string;
}

interface ConfigCacheEntry {
  /** Path of the resolved .guardviberc, or null when defaults were used. */
  configPath: string | null;
  /** Raw text that was parsed. Compared byte-for-byte on the next call: filesystem
   *  mtime has ~1ms+ granularity on Windows, so a stat signature can miss a same-size
   *  rewrite that happened in the same tick — and then the fingerprint (and any
   *  `--baseline` staleness check built on it) would lag the real config. */
  content: string | null;
  config: GuardVibeConfig;
}

const configCache = new Map<string, ConfigCacheEntry>();

function sortedUnique(values: string[]): string[] {
  return Array.from(new Set(values)).sort();
}

/**
 * Build the fingerprint for a resolved config. Arrays are order-independent so
 * re-ordering the same excludes/disabled rules does not spuriously invalidate a
 * baseline (order has no effect on scan semantics).
 */
export function computeConfigFingerprint(config: GuardVibeConfig): ConfigFingerprint {
  const disable = sortedUnique(config.rules?.disable ?? []);
  const exclude = sortedUnique(config.scan?.exclude ?? []);
  const maxFileSize = config.scan?.maxFileSize ?? DEFAULT_CONFIG.scan.maxFileSize;
  const canonical = JSON.stringify({ rules: { disable }, scan: { exclude, maxFileSize } });
  const hash = createHash("sha256").update(canonical).digest("hex");
  return { rules: { disable }, scan: { exclude, maxFileSize }, hash };
}

/**
 * Human-readable differences between the current config fingerprint and the
 * fingerprint recorded in a baseline. Empty array means they agree (or the
 * baseline fingerprint is structurally unusable — callers handle that case).
 */
export function describeConfigFingerprintChanges(
  current: ConfigFingerprint,
  baseline: ConfigFingerprint | undefined | null,
): string[] {
  if (
    !baseline ||
    typeof baseline !== "object" ||
    typeof baseline.hash !== "string" ||
    !baseline.rules || typeof baseline.rules !== "object" ||
    !baseline.scan || typeof baseline.scan !== "object"
  ) {
    return ["baseline has no recorded config fingerprint — it cannot be verified against the current .guardviberc"];
  }

  const changes: string[] = [];
  const baselineDisable = sortedUnique(Array.isArray(baseline.rules?.disable) ? baseline.rules.disable : []);
  const currentDisable = sortedUnique(current.rules?.disable ?? []);
  const addedDisable = currentDisable.filter(id => !baselineDisable.includes(id));
  const removedDisable = baselineDisable.filter(id => !currentDisable.includes(id));
  if (addedDisable.length > 0) changes.push(`rules.disable: added ${addedDisable.map(id => `"${id}"`).join(", ")} (now disabled)`);
  if (removedDisable.length > 0) changes.push(`rules.disable: removed ${removedDisable.map(id => `"${id}"`).join(", ")} (now enabled)`);

  const baselineExclude = sortedUnique(Array.isArray(baseline.scan?.exclude) ? baseline.scan.exclude : []);
  const currentExclude = sortedUnique(current.scan?.exclude ?? []);
  const addedExclude = currentExclude.filter(entry => !baselineExclude.includes(entry));
  const removedExclude = baselineExclude.filter(entry => !currentExclude.includes(entry));
  if (addedExclude.length > 0) changes.push(`scan.exclude: added ${addedExclude.map(entry => `"${entry}"`).join(", ")} (now excluded)`);
  if (removedExclude.length > 0) changes.push(`scan.exclude: removed ${removedExclude.map(entry => `"${entry}"`).join(", ")} (no longer excluded)`);

  const baselineMax = typeof baseline.scan?.maxFileSize === "number" ? baseline.scan.maxFileSize : undefined;
  if (baselineMax !== undefined && baselineMax !== current.scan.maxFileSize) {
    changes.push(`scan.maxFileSize: ${baselineMax} → ${current.scan.maxFileSize} bytes`);
  }

  // A hash mismatch with identical visible fields means the fingerprint format
  // itself drifted (e.g. a legacy schema). Still stale — we cannot trust the scope.
  if (changes.length === 0 && typeof baseline.hash === "string" && baseline.hash !== current.hash) {
    changes.push("config fingerprint hash differs");
  }

  return changes;
}

function cloneDefaultConfig(): GuardVibeConfig {
  return {
    rules: { disable: [...DEFAULT_CONFIG.rules.disable], severity: { ...DEFAULT_CONFIG.rules.severity } },
    scan: { exclude: [...DEFAULT_CONFIG.scan.exclude], maxFileSize: DEFAULT_CONFIG.scan.maxFileSize },
    plugins: [...DEFAULT_CONFIG.plugins],
  };
}

/**
 * Find .guardviberc by walking up from dir to filesystem root.
 * Returns the path if found, null otherwise.
 */
function findConfigFile(startDir: string): string | null {
  let current = startDir;
  const root = resolve("/");
  while (true) {
    const candidate = join(current, ".guardviberc");
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
    const parent = dirname(current);
    if (parent === current || current === root) break;
    current = parent;
  }
  return null;
}

/** Read the config file's text, or null when it is absent/unreadable. */
function readConfigText(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

export function loadConfig(dir?: string): GuardVibeConfig {
  const configDir = resolve(dir || process.cwd());
  const configPath = findConfigFile(configDir);
  const rawContent = configPath ? readConfigText(configPath) : null;

  // A regular file exists but we cannot read it — keep the previous behavior of
  // warning and falling back to defaults rather than crashing.
  if (configPath && rawContent === null) {
    console.error(`[guardvibe] Warning: could not read ${configPath}. Using default config; your .guardviberc settings are NOT applied.`);
    const fallback = cloneDefaultConfig();
    configCache.set(configDir, { configPath, content: null, config: fallback });
    return fallback;
  }

  const cached = configCache.get(configDir);
  // Reuse only when the resolved path AND the raw text are unchanged. This covers
  // "config edited but cache was never cleared", "a config appeared after defaults
  // were cached", and same-size rewrites that stat() cannot see.
  if (cached && cached.configPath === configPath && cached.content === rawContent) {
    return cached.config;
  }

  let resolvedConfig = cloneDefaultConfig();

  if (!configPath || rawContent === null) {
    configCache.set(configDir, { configPath: null, content: null, config: resolvedConfig });
    return resolvedConfig;
  }

  try {
    const parsed = JSON.parse(rawContent);

    resolvedConfig = {
      rules: {
        disable: Array.isArray(parsed.rules?.disable) ? parsed.rules.disable : [],
        severity: typeof parsed.rules?.severity === "object" && parsed.rules.severity !== null
          ? parsed.rules.severity : {},
      },
      scan: {
        exclude: Array.isArray(parsed.scan?.exclude) ? parsed.scan.exclude : [],
        maxFileSize: typeof parsed.scan?.maxFileSize === "number"
          ? parsed.scan.maxFileSize : DEFAULT_CONFIG.scan.maxFileSize,
      },
      plugins: Array.isArray(parsed.plugins) ? parsed.plugins : [],
      compliance: parsed.compliance ? {
        frameworks: Array.isArray(parsed.compliance.frameworks) ? parsed.compliance.frameworks : [],
        failOn: parsed.compliance.failOn ?? "high",
        exceptions: Array.isArray(parsed.compliance.exceptions) ? parsed.compliance.exceptions : [],
        requiredControls: Array.isArray(parsed.compliance.requiredControls) ? parsed.compliance.requiredControls : undefined,
      } : undefined,
      authFunctions: Array.isArray(parsed.authFunctions) ? parsed.authFunctions : undefined,
      authExceptions: Array.isArray(parsed.authExceptions) ? parsed.authExceptions : undefined,
      scoring: parsed.scoring && typeof parsed.scoring === "object" ? {
        densityModel: parsed.scoring.densityModel === "exponential" ? "exponential" : "linear",
      } : undefined,
      slopscan: parsed.slopscan && typeof parsed.slopscan === "object" ? {
        online: typeof parsed.slopscan.online === "boolean" ? parsed.slopscan.online : undefined,
        allow: Array.isArray(parsed.slopscan.allow) ? parsed.slopscan.allow : undefined,
      } : undefined,
    };
  } catch (err) {
    // A .guardviberc exists but could not be parsed. Warn on stderr (never stdout —
    // stdout must stay clean for MCP JSON-RPC and CLI machine formats) so the user
    // knows their rule disables / authExceptions / scan.exclude are NOT being applied.
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[guardvibe] Warning: failed to parse ${configPath} — ${reason}. Using default config; your .guardviberc settings are NOT applied.`);
  }

  configCache.set(configDir, { configPath, content: rawContent, config: resolvedConfig });
  return resolvedConfig;
}

export function resetConfigCache(): void {
  configCache.clear();
}
