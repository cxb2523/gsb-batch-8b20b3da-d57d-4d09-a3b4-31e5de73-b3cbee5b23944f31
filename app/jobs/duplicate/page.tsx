"use client";

import Alert from "@/components/alert";
import CreateJob from "@/components/create-job";
import { errorMessage, getJob } from "@/lib/api";
import { useEffect, useState } from "react";
import { stringify } from "yaml";

export default function Duplicate({
  searchParams,
}: {
  searchParams: { id?: string };
}) {
  const id = searchParams.id;
  const [placeholder, setPlaceholder] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    if (!id) {
      setErrorMsg("Missing job id.");
      return;
    }
    let active = true;
    getJob(id)
      .then((job) => {
        if (!active) return;
        setPlaceholder(
          stringify(
            {
              name: job.name,
              description: job.description,
              tags: job.tags,
              inputs: job.inputs,
              secrets: job.secrets,
              output: job.output,
              tasks: job.tasks,
              defaults: job.defaults,
              webhooks: job.webhooks,
            },
            { lineWidth: 0, blockQuote: true }
          )
        );
      })
      .catch((err) => {
        if (!active) return;
        setErrorMsg(errorMessage(err, "Failed to load the job to duplicate."));
      });
    return () => {
      active = false;
    };
  }, [id]);

  return (
    <>
      <Alert message={errorMsg} onClose={() => setErrorMsg("")} />
      <CreateJob placeholder={placeholder} setPlaceholder={setPlaceholder} />
    </>
  );
}
