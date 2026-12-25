\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.maayo_mutations, public.maayo_replay_clock IN ACCESS EXCLUSIVE MODE;
CREATE TABLE public.fixture_archive (
    mutation_id varchar(26) PRIMARY KEY,
    channel text NOT NULL,
    entity_id text NOT NULL,
    payload text NOT NULL,
    client_ts timestamp(6) with time zone NOT NULL,
    device_id text NOT NULL,
    received_at timestamp(6) with time zone NOT NULL
);
WITH removed AS (
    DELETE FROM public.maayo_mutations
    WHERE channel = 'org:synthetic-archive' AND maayo_id = '01MAAY00000000000000000004'
    RETURNING maayo_id, channel, entity_id, payload, client_ts, device_id, received_at
)
INSERT INTO public.fixture_archive SELECT * FROM removed;
DO $$
BEGIN
    IF (SELECT count(*) FROM public.fixture_archive) <> 1 OR
       (SELECT count(*) FROM public.maayo_mutations) <> 3 OR
       (SELECT max(received_at) FROM public.fixture_archive) <= (SELECT max(received_at) FROM public.maayo_mutations) OR
       (SELECT max(received_at) FROM public.fixture_archive) IS DISTINCT FROM
         (SELECT last_received_at FROM public.maayo_replay_clock WHERE id=1) THEN
        RAISE EXCEPTION 'Fixture did not archive the highest issued receipt';
    END IF;
END $$;
GRANT SELECT ON public.fixture_archive TO fixture_reader, fixture_writer;
COMMIT;
