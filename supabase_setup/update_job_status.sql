-- Atomic job status update with append-only, de-duplicated status history.
-- Mirrors migration 20261205_01_atomic_job_status_update (web/src/lib/setup/migrations.ts).
-- Apply manually only if you manage the schema by hand; `npm run migrate` applies it automatically.

CREATE OR REPLACE FUNCTION "public"."update_job_status"(
    "p_job_id" text,
    "p_status" text,
    "p_at" timestamp with time zone,
    "p_note" text DEFAULT NULL
) RETURNS json
    LANGUAGE "plpgsql"
    SET search_path = public, pg_catalog, pg_temp
    AS $$
DECLARE
    v_job public.jobs%ROWTYPE;
    v_history jsonb;
    v_last_to text;
    v_entry jsonb;
BEGIN
    -- Lock the row so concurrent updates serialize and each sees the latest history
    SELECT * INTO v_job FROM public.jobs WHERE job_id = p_job_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    v_history := COALESCE(v_job.status_history, '[]'::jsonb);
    IF jsonb_typeof(v_history) <> 'array' THEN
        v_history := '[]'::jsonb;
    END IF;

    IF jsonb_array_length(v_history) > 0 THEN
        v_last_to := v_history -> (jsonb_array_length(v_history) - 1) ->> 'to';
    ELSE
        v_last_to := NULL;
    END IF;

    -- Append only when the target status differs from the latest history entry
    IF v_last_to IS DISTINCT FROM p_status THEN
        v_entry := jsonb_build_object(
            'from', COALESCE(v_last_to, v_job.status),
            'to', p_status,
            'at', p_at
        );
        IF p_note IS NOT NULL AND btrim(p_note) <> '' THEN
            v_entry := v_entry || jsonb_build_object('note', btrim(p_note));
        END IF;
        v_history := v_history || v_entry;
    END IF;

    UPDATE public.jobs
    SET status = p_status,
        status_history = v_history
    WHERE job_id = p_job_id
    RETURNING * INTO v_job;

    RETURN to_json(v_job);
END;
$$;

ALTER FUNCTION "public"."update_job_status"("p_job_id" text, "p_status" text, "p_at" timestamp with time zone, "p_note" text) OWNER TO "postgres";
GRANT ALL ON FUNCTION "public"."update_job_status"("p_job_id" text, "p_status" text, "p_at" timestamp with time zone, "p_note" text) TO "anon", "authenticated", "service_role";
