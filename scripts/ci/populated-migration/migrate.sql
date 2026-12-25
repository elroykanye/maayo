\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.maayo_mutations IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
    IF (SELECT count(*) FROM public.maayo_mutations) <> 2
       OR (SELECT count(DISTINCT received_at) FROM public.maayo_mutations) <> 1
       OR (SELECT array_agg(maayo_id ORDER BY maayo_id) FROM public.maayo_mutations)
          IS DISTINCT FROM ARRAY['01MAAY00000000000000000001','01MAAY00000000000000000002']::varchar[] THEN
        RAISE EXCEPTION 'Unexpected prior fixture rows; refusing migration';
    END IF;
END $$;
CREATE TABLE public.maayo_replay_clock (
    id integer PRIMARY KEY,
    last_received_at timestamp(6) with time zone
);
-- This database starts empty, both rows came through the prior adapter,
-- and this finite fixture never configures or invokes archival.
INSERT INTO public.maayo_replay_clock (id, last_received_at)
SELECT 1, MAX(received_at) FROM public.maayo_mutations;
GRANT USAGE ON SCHEMA public TO fixture_writer, fixture_reader;
GRANT SELECT, INSERT ON public.maayo_mutations TO fixture_writer;
GRANT SELECT, INSERT, UPDATE ON public.maayo_replay_clock TO fixture_writer;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO fixture_writer;
GRANT SELECT ON public.maayo_mutations, public.maayo_replay_clock TO fixture_reader;
COMMIT;
