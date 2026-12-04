import { NextResponse } from "next/server";
import { applyJobUpdates } from "@/lib/job-update";
import { Job } from "@/types";

// Handler for PATCH requests to update a job
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ job_id: string }> }
) {
  try {
    const { job_id } = await params;
    if (!job_id) {
      return NextResponse.json(
        { error: "Job ID is required" },
        { status: 400 }
      );
    }

    const body = (await request.json()) as Partial<Job> & { note?: string };
    if (!body || Object.keys(body).length === 0) {
      return NextResponse.json(
        { error: "Update payload is required" },
        { status: 400 }
      );
    }

    const result = await applyJobUpdates(job_id, body);

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return NextResponse.json(result.job, { status: 200 });
  } catch (error) {
    console.error("API Error updating job:", error);
    const errorMessage =
      error instanceof Error ? error.message : "An unknown error occurred";
    return NextResponse.json(
      { error: "Failed to update job", details: errorMessage },
      { status: 500 }
    );
  }
}
