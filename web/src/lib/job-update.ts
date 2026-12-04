import type { Job, Resume, ResumeThemeConfig } from "@/types";

/**
 * Orchestrates job updates for `PATCH /api/jobs/[job_id]`.
 *
 * Responsibilities:
 *  1. Status transitions go through `updateJobStatus`, which appends to
 *     `status_history` atomically in the database (row-locked RPC), so the
 *     history is always derived from the latest committed value and duplicate
 *     transitions to the same status collapse into a single entry.
 *  2. Transitioning to "applied" freezes the currently active resume theme
 *     onto the linked customized resume — only when it has no `theme_config`
 *     yet (existing snapshots are never overwritten, repeated "applied"
 *     transitions do not re-snapshot, jobs without a linked resume are
 *     skipped). Snapshot failures are logged as warnings and never fail the
 *     update.
 *  3. The `dashboard-stats` cache tag is invalidated after every successful
 *     update; invalidation failures are logged and never fail the update.
 *
 * Dependencies are injectable so the orchestration can be tested without a
 * database or a Next.js request context.
 */
export interface JobUpdateDeps {
  updateJobById(
    jobId: string,
    updates: Partial<Omit<Job, "job_id">>
  ): Promise<Job | null>;
  updateJobStatus(
    jobId: string,
    status: string,
    options?: { note?: string }
  ): Promise<Job | null>;
  getCustomizedResumeById(resumeId: string): Promise<Resume | null>;
  snapshotCustomizedResumeTheme(
    resumeId: string,
    themeConfig: ResumeThemeConfig
  ): Promise<boolean>;
  getActiveResumeStyle(): Promise<ResumeThemeConfig>;
  revalidateDashboardStats(): void;
}

export type JobUpdatePayload = Partial<Job> & { note?: string };

export type JobUpdateResult =
  | { ok: true; job: Job }
  | { ok: false; status: number; error: string };

/** Lazily wires the real Supabase/Next.js implementations (kept out of the
 *  module graph at import time so tests can run without those dependencies). */
async function loadDefaultDeps(): Promise<JobUpdateDeps> {
  const [queries, nextCache] = await Promise.all([
    import("@/lib/supabase/queries"),
    import("next/cache"),
  ]);
  return {
    updateJobById: queries.updateJobById,
    updateJobStatus: queries.updateJobStatus,
    getCustomizedResumeById: queries.getCustomizedResumeById,
    snapshotCustomizedResumeTheme: queries.snapshotCustomizedResumeTheme,
    getActiveResumeStyle: queries.getActiveResumeStyle,
    revalidateDashboardStats: () =>
      nextCache.revalidateTag("dashboard-stats", "default"),
  };
}

export async function applyJobUpdates(
  jobId: string,
  body: JobUpdatePayload,
  deps?: JobUpdateDeps
): Promise<JobUpdateResult> {
  const d = deps ?? (await loadDefaultDeps());

  // `note` is a transient field consumed by the history entry; the persisted
  // column is `notes`.
  const { note, ...updates } = body;
  const newStatus =
    typeof updates.status === "string" && updates.status.trim()
      ? updates.status
      : undefined;

  let updatedJob: Job | null;
  if (newStatus) {
    // Apply non-status field updates first, then the atomic status transition.
    const { status: _status, ...otherUpdates } = updates;
    if (Object.keys(otherUpdates).length > 0) {
      const intermediate = await d.updateJobById(jobId, otherUpdates);
      if (!intermediate) {
        return notFound(jobId);
      }
    }
    updatedJob = await d.updateJobStatus(jobId, newStatus, { note });
  } else {
    updatedJob = await d.updateJobById(jobId, updates);
  }

  if (!updatedJob) {
    return notFound(jobId);
  }

  // Marking a job as applied freezes the active theme on its tailored resume.
  if (newStatus === "applied") {
    await snapshotThemeForAppliedJob(updatedJob, d);
  }

  // Invalidate the dashboard stats cache so counters refresh immediately.
  // A failure here must not affect the main update result.
  try {
    d.revalidateDashboardStats();
  } catch (e) {
    console.warn("Failed to revalidate dashboard-stats tag:", e);
  }

  return { ok: true, job: updatedJob };
}

function notFound(jobId: string): JobUpdateResult {
  return {
    ok: false,
    status: 404,
    error: `Job with ID ${jobId} not found or update failed`,
  };
}

/**
 * Freezes the active theme configuration on the job's linked customized
 * resume. Never throws: any failure is logged as a warning so the status
 * update still succeeds (HTTP 200).
 */
async function snapshotThemeForAppliedJob(
  job: Job,
  d: JobUpdateDeps
): Promise<void> {
  try {
    const resumeId = job.customized_resume_id;
    if (!resumeId) return; // No linked tailored resume -> nothing to freeze

    const resume = await d.getCustomizedResumeById(resumeId);
    if (!resume) return;
    if (resume.theme_config) return; // Already frozen -> never overwrite

    const activeStyle = await d.getActiveResumeStyle();
    if (!activeStyle) return;

    // Conditional write (theme_config IS NULL) guards against a concurrent
    // snapshot that landed between our read and this write.
    await d.snapshotCustomizedResumeTheme(resumeId, activeStyle);
  } catch (snapshotErr) {
    console.warn("Notice: Failed to snapshot theme_config on apply:", snapshotErr);
  }
}
