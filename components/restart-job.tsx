"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { errorMessage, restartJob } from "@/lib/api";
import useMountedRef from "@/lib/use-mounted-ref";
import Alert from "./alert";

export default function RestartJob({ job }: { job: Job }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const mounted = useMountedRef();

  const handleRestart = () => {
    if (pending) return;
    setPending(true);
    setErrorMsg("");
    restartJob(job.id)
      .then(() => {
        if (!mounted.current) return;
        // success: refresh so list & detail show the same up-to-date state
        router.refresh();
      })
      .catch((err) => {
        if (!mounted.current) return;
        // failure: show a dismissible error, button stays available for retry
        setErrorMsg(errorMessage(err, "Failed to restart the job."));
      })
      .finally(() => {
        if (!mounted.current) return;
        setPending(false);
      });
  };

  return (
    <>
      <button
        type="button"
        disabled={pending}
        className="rounded bg-green-50 px-2 py-1 text-xs font-semibold text-green-700 shadow-sm ring-1 ring-inset ring-green-600/40 hover:bg-green-200 disabled:cursor-not-allowed disabled:opacity-50"
        onClick={handleRestart}
      >
        {pending ? "Restarting…" : "Restart"}
      </button>
      {errorMsg ? (
        <div className="fixed bottom-4 right-4 z-50 w-96 max-w-[90vw] text-left shadow-lg">
          <Alert message={errorMsg} onClose={() => setErrorMsg("")} />
        </div>
      ) : (
        <></>
      )}
    </>
  );
}
