/**
 * Unified client-side API call layer.
 *
 * All job mutations (cancel / restart / create) must go through these
 * helpers so that non-2xx responses and network failures are turned into
 * readable ApiError instances instead of being silently swallowed.
 */

export class ApiError extends Error {
  status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function parseErrorMessage(res: Response): Promise<string> {
  try {
    const data = await res.json();
    if (data && typeof data.message === "string" && data.message) {
      return data.message;
    }
    if (typeof data === "string" && data) {
      return data;
    }
  } catch {
    // body was not JSON — fall through to the generic message
  }
  return `Request failed with status ${res.status} (${res.statusText || "error"})`;
}

export async function apiRequest<T = any>(
  path: string,
  init?: RequestInit
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(
      "Network error: unable to reach the server. Please check your connection and try again."
    );
  }
  if (!res.ok) {
    throw new ApiError(await parseErrorMessage(res), res.status);
  }
  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

export function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return fallback;
}

export function cancelJob(id: string): Promise<Job> {
  return apiRequest<Job>(`/api/jobs/${id}/cancel`, { method: "PUT" });
}

export function restartJob(id: string): Promise<Job> {
  return apiRequest<Job>(`/api/jobs/${id}/restart`, { method: "PUT" });
}

export function createJob(yaml: string): Promise<any> {
  return apiRequest<any>("/api/jobs", {
    method: "POST",
    body: yaml,
    headers: {
      "content-type": "text/yaml",
    },
  });
}

export function getJob(id: string): Promise<Job> {
  return apiRequest<Job>(`/api/jobs/${id}`);
}
