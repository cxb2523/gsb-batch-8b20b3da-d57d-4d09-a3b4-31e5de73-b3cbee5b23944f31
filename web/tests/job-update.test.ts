import test from "node:test";
import assert from "node:assert/strict";
import {
  applyJobUpdates,
  type JobUpdateDeps,
} from "../src/lib/job-update";
import {
  appendStatusHistoryEntry,
  parseStatusHistory,
} from "../src/lib/applied-status";
import type { Job, Resume, ResumeThemeConfig } from "../src/types";

const ACTIVE_STYLE: ResumeThemeConfig = {
  preset: "modern",
  typography: {
    fontFamily: "Helvetica",
    fontSizeScale: "normal",
    lineSpacing: "normal",
  },
  colors: {
    primary: "#1e40af",
    secondary: "#64748b",
    text: "#0f172a",
    light: "#f8fafc",
    divider: "#e2e8f0",
  },
  layout: {
    headerAlignment: "left",
    showDividers: true,
    dividerThickness: 1,
    skillsLayout: "inline_wrap",
    margins: "normal",
    sectionOrder: ["experience", "education", "skills"],
  },
};

const FROZEN_STYLE: ResumeThemeConfig = {
  ...ACTIVE_STYLE,
  preset: "classic",
  colors: { ...ACTIVE_STYLE.colors, primary: "#000000" },
};

function makeJob(overrides: Partial<Job>): Job {
  return {
    job_id: "job-1",
    company: "Acme",
    job_title: "Engineer",
    status: "new",
    status_history: [],
    customized_resume_id: null,
    ...overrides,
  } as Job;
}

function makeResume(overrides: Partial<Resume>): Resume {
  return {
    id: "resume-1",
    theme_config: null,
    ...overrides,
  } as Resume;
}

interface FakeStore {
  deps: JobUpdateDeps;
  jobs: Map<string, Job>;
  resumes: Map<string, Resume>;
  calls: {
    statusUpdates: number;
    genericUpdates: number;
    resumeReads: number;
    snapshotWrites: string[];
    revalidations: number;
  };
  setActiveStyle(style: ResumeThemeConfig): void;
  failNextSnapshot(err: Error): void;
  failRevalidation(err: Error): void;
}

/**
 * In-memory stand-in for the Supabase query layer. `updateJobStatus` and
 * `snapshotCustomizedResumeTheme` perform their read-modify-write without
 * yielding, emulating the row lock / conditional UPDATE of the real Postgres
 * implementations — concurrent callers can never interleave inside them.
 */
function makeFakeStore(seedJobs: Job[], seedResumes: Resume[]): FakeStore {
  const jobs = new Map(seedJobs.map((j) => [j.job_id, j]));
  const resumes = new Map(seedResumes.map((r) => [r.id, r]));
  const calls = {
    statusUpdates: 0,
    genericUpdates: 0,
    resumeReads: 0,
    snapshotWrites: [] as string[],
    revalidations: 0,
  };
  let activeStyle = ACTIVE_STYLE;
  let snapshotFailure: Error | null = null;
  let revalidationFailure: Error | null = null;

  const deps: JobUpdateDeps = {
    async updateJobById(jobId, updates) {
      calls.genericUpdates++;
      const job = jobs.get(jobId);
      if (!job) return null;
      Object.assign(job, updates);
      return { ...job };
    },
    async updateJobStatus(jobId, status, options) {
      // Atomic section (mirrors the update_job_status RPC row lock).
      calls.statusUpdates++;
      const job = jobs.get(jobId);
      if (!job) return null;
      job.status_history = appendStatusHistoryEntry(
        parseStatusHistory(job.status_history),
        job.status ?? null,
        status,
        new Date().toISOString(),
        options?.note
      );
      job.status = status;
      return { ...job };
    },
    async getCustomizedResumeById(resumeId) {
      calls.resumeReads++;
      const resume = resumes.get(resumeId);
      return resume ? { ...resume } : null;
    },
    async snapshotCustomizedResumeTheme(resumeId, themeConfig) {
      if (snapshotFailure) throw snapshotFailure;
      // Conditional write (mirrors `.is("theme_config", null)`).
      const resume = resumes.get(resumeId);
      if (!resume || resume.theme_config) return false;
      resume.theme_config = themeConfig;
      calls.snapshotWrites.push(resumeId);
      return true;
    },
    async getActiveResumeStyle() {
      if (snapshotFailure) throw snapshotFailure;
      return activeStyle;
    },
    revalidateDashboardStats() {
      if (revalidationFailure) throw revalidationFailure;
      calls.revalidations++;
    },
  };

  return {
    deps,
    jobs,
    resumes,
    calls,
    setActiveStyle(style) {
      activeStyle = style;
    },
    failNextSnapshot(err) {
      snapshotFailure = err;
    },
    failRevalidation(err) {
      revalidationFailure = err;
    },
  };
}

test("normal path: status change appends history, snapshots theme, revalidates", async () => {
  const store = makeFakeStore(
    [makeJob({ job_id: "job-1", status: "new", customized_resume_id: "resume-1" })],
    [makeResume({ id: "resume-1", theme_config: null })]
  );

  const result = await applyJobUpdates(
    "job-1",
    { status: "applied", note: "via portal" },
    store.deps
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.job.status, "applied");

  const history = parseStatusHistory(result.job.status_history);
  assert.equal(history.length, 1);
  assert.equal(history[0].from, "new");
  assert.equal(history[0].to, "applied");
  assert.equal(history[0].note, "via portal");
  assert.ok(history[0].at, "history entry must carry a timestamp");

  // Theme snapshot frozen from the active style
  assert.deepEqual(store.resumes.get("resume-1")?.theme_config, ACTIVE_STYLE);
  assert.deepEqual(store.calls.snapshotWrites, ["resume-1"]);

  // Dashboard stats cache invalidated
  assert.equal(store.calls.revalidations, 1);
});

test("concurrent duplicate transitions to the same status produce one history entry", async () => {
  const store = makeFakeStore(
    [makeJob({ job_id: "job-1", status: "new", customized_resume_id: "resume-1" })],
    [makeResume({ id: "resume-1", theme_config: null })]
  );

  const [a, b] = await Promise.all([
    applyJobUpdates("job-1", { status: "applied" }, store.deps),
    applyJobUpdates("job-1", { status: "applied" }, store.deps),
  ]);

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);

  const job = store.jobs.get("job-1")!;
  const history = parseStatusHistory(job.status_history);
  assert.equal(
    history.length,
    1,
    "two concurrent transitions to the same status must collapse into one entry"
  );
  assert.equal(history[0].to, "applied");

  // The snapshot is written exactly once despite both requests attempting it
  assert.deepEqual(store.calls.snapshotWrites, ["resume-1"]);
  assert.deepEqual(store.resumes.get("resume-1")?.theme_config, ACTIVE_STYLE);
});

test("repeated applied transitions (sequential) do not duplicate history or snapshot", async () => {
  const store = makeFakeStore(
    [makeJob({ job_id: "job-1", status: "new", customized_resume_id: "resume-1" })],
    [makeResume({ id: "resume-1", theme_config: null })]
  );

  await applyJobUpdates("job-1", { status: "applied" }, store.deps);
  // Global style changes after the job was applied
  store.setActiveStyle(FROZEN_STYLE);
  const again = await applyJobUpdates("job-1", { status: "applied" }, store.deps);

  assert.equal(again.ok, true);
  const job = store.jobs.get("job-1")!;
  assert.equal(parseStatusHistory(job.status_history).length, 1);
  // The frozen snapshot survives later global style changes and re-applies
  assert.deepEqual(store.resumes.get("resume-1")?.theme_config, ACTIVE_STYLE);
  assert.deepEqual(store.calls.snapshotWrites, ["resume-1"]);
});

test("existing theme_config snapshot is never overwritten", async () => {
  const store = makeFakeStore(
    [makeJob({ job_id: "job-1", status: "new", customized_resume_id: "resume-1" })],
    [makeResume({ id: "resume-1", theme_config: FROZEN_STYLE })]
  );

  const result = await applyJobUpdates("job-1", { status: "applied" }, store.deps);

  assert.equal(result.ok, true);
  assert.deepEqual(store.resumes.get("resume-1")?.theme_config, FROZEN_STYLE);
  assert.deepEqual(store.calls.snapshotWrites, [], "must not attempt a snapshot write");
});

test("job without a linked customized resume skips the snapshot", async () => {
  const store = makeFakeStore(
    [makeJob({ job_id: "job-1", status: "new", customized_resume_id: null })],
    []
  );

  const result = await applyJobUpdates("job-1", { status: "applied" }, store.deps);

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.job.status, "applied");
  assert.equal(store.calls.resumeReads, 0, "no resume lookup without customized_resume_id");
  assert.deepEqual(store.calls.snapshotWrites, []);
  assert.equal(store.calls.revalidations, 1);
});

test("snapshot failure logs a warning but the update still succeeds", async () => {
  const store = makeFakeStore(
    [makeJob({ job_id: "job-1", status: "new", customized_resume_id: "resume-1" })],
    [makeResume({ id: "resume-1", theme_config: null })]
  );
  store.failNextSnapshot(new Error("storage unavailable"));

  const warnings: unknown[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    const result = await applyJobUpdates("job-1", { status: "applied" }, store.deps);
    assert.equal(result.ok, true, "main update must succeed despite snapshot failure");
    if (result.ok) assert.equal(result.job.status, "applied");
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(warnings.length > 0, true, "snapshot failure must be logged as a warning");
  assert.equal(store.resumes.get("resume-1")?.theme_config, null);
  assert.equal(store.calls.revalidations, 1);
});

test("cache invalidation failure does not affect the update result", async () => {
  const store = makeFakeStore(
    [makeJob({ job_id: "job-1", status: "new" })],
    []
  );
  store.failRevalidation(new Error("no request context"));

  const warnings: unknown[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    const result = await applyJobUpdates("job-1", { status: "applied" }, store.deps);
    assert.equal(result.ok, true);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length > 0, true);
});

test("non-status updates skip the atomic status path but still revalidate", async () => {
  const store = makeFakeStore([makeJob({ job_id: "job-1" })], []);

  const result = await applyJobUpdates("job-1", { notes: "hello" }, store.deps);

  assert.equal(result.ok, true);
  assert.equal(store.calls.statusUpdates, 0);
  assert.equal(store.calls.genericUpdates, 1);
  assert.equal(store.jobs.get("job-1")?.notes, "hello");
  assert.equal(store.calls.revalidations, 1);
});

test("status update combined with other fields applies both", async () => {
  const store = makeFakeStore([makeJob({ job_id: "job-1", status: "new" })], []);

  const result = await applyJobUpdates(
    "job-1",
    { status: "interviewing", notes: "phone screen" },
    store.deps
  );

  assert.equal(result.ok, true);
  const job = store.jobs.get("job-1")!;
  assert.equal(job.status, "interviewing");
  assert.equal(job.notes, "phone screen");
  const history = parseStatusHistory(job.status_history);
  assert.equal(history.length, 1);
  assert.equal(history[0].to, "interviewing");
});

test("updating a missing job returns 404 without side effects", async () => {
  const store = makeFakeStore([], []);

  const result = await applyJobUpdates("missing", { status: "applied" }, store.deps);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 404);
  assert.equal(store.calls.revalidations, 0);
  assert.deepEqual(store.calls.snapshotWrites, []);
});

test("history chains across successive distinct statuses", async () => {
  const store = makeFakeStore([makeJob({ job_id: "job-1", status: "new" })], []);

  await applyJobUpdates("job-1", { status: "applied" }, store.deps);
  await applyJobUpdates("job-1", { status: "interviewing" }, store.deps);
  const final = await applyJobUpdates("job-1", { status: "offer" }, store.deps);

  assert.equal(final.ok, true);
  const history = parseStatusHistory(store.jobs.get("job-1")!.status_history);
  assert.deepEqual(
    history.map((e) => [e.from, e.to]),
    [
      ["new", "applied"],
      ["applied", "interviewing"],
      ["interviewing", "offer"],
    ]
  );
});
