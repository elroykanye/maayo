#!/usr/bin/env bash
set -euo pipefail

# This fixture is intentionally not a local launcher.
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${GITHUB_REPOSITORY:-} == elroykanye/maayo && ${GITHUB_RUN_ATTEMPT:-} == 1 &&
   ${GITHUB_REF:-} == refs/heads/verification/spring-040-forward-recovery ]] || {
  printf 'BLOCKED: this one-attempt fixture requires its exact hosted verification branch.\n' >&2
  exit 1
}
[[ -n ${RUNNER_TEMP:-} && -n ${PRIOR_INPUT:-} && -n ${CANDIDATE_INPUT:-} && -n ${MAAYO_MIGRATION_EVIDENCE:-} ]]
fixture=$(cd -- "$(dirname -- "$0")" && pwd)
cd "$fixture"
evidence=$MAAYO_MIGRATION_EVIDENCE
mkdir "$evidence"
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
printf '%s\n' "$GITHUB_SHA" > "$evidence/fixture-source.txt"
cp roles.sql migrate.sql archive.sql "$evidence/"

# Pinned independently in the authentic package accession receipt and landed
# 0.4.0 promotion manifest. The workflow also checks the hosted archive digests.
prior_stem=maayo-spring-0.3.3
new_stem=dev/maayo/maayo-spring/0.4.0/maayo-spring-0.4.0
(
  cd "$PRIOR_INPUT"
  sha256sum --strict -c <<'SUMS'
c27d1c30126b0ca1e49c1f6ef4abd7911f8c8d7f40a24e04c0d18f50e0c33c48  maayo-spring-0.3.3.jar
75ce1741666473770a4ae6a71b95ae97b3a797ec42d8f0262c80b7c7219828bc  maayo-spring-0.3.3.pom
SUMS
  test "$(cat "$prior_stem.jar.sha256")" = c27d1c30126b0ca1e49c1f6ef4abd7911f8c8d7f40a24e04c0d18f50e0c33c48
  test "$(cat "$prior_stem.pom.sha256")" = 75ce1741666473770a4ae6a71b95ae97b3a797ec42d8f0262c80b7c7219828bc
) | tee "$evidence/prior-checksums.txt"
(
  cd "$CANDIDATE_INPUT"
  sha256sum --strict -c <<'SUMS'
f3b77e8808d13be195f6640315df8f94a3f47543ffe4193e41981753558e79c4  SOURCE_SHA
d63c3968a7a54f99ede5341f0d1dde90cfc46e6b080ada2d86a4d653f45f32dd  dev/maayo/maayo-spring/0.4.0/maayo-spring-0.4.0.jar
12e660c27a3ca59083e9d1b2f1da65547879b31ce3f706a9814af2a91b8c922e  dev/maayo/maayo-spring/0.4.0/maayo-spring-0.4.0.pom
9b42b00d7f1f892b39c0d8ee0d08a6bfae55ab2503b56887dbb2382ec326a402  dev/maayo/maayo-spring/0.4.0/maayo-spring-0.4.0.module
SUMS
  test "$(cat SOURCE_SHA)" = eb284b13b7a3ac393d2768c855aa42f7640a494f
) | tee "$evidence/candidate-checksums.txt"
cp "$PRIOR_INPUT/receipt.txt" "$evidence/registry-receipt.txt"
cp "$CANDIDATE_INPUT/SOURCE_SHA" "$evidence/candidate-source.txt"

python3 - "$PRIOR_INPUT/$prior_stem.pom" "$CANDIDATE_INPUT/$new_stem.pom" <<'PY'
import sys
import xml.etree.ElementTree as ET
for path, version in zip(sys.argv[1:], ('0.3.3', '0.4.0'), strict=True):
    pom = ET.parse(path).getroot()
    prefix = '{http://maven.apache.org/POM/4.0.0}'
    gav = tuple(pom.findtext(prefix + field) for field in ('groupId', 'artifactId', 'version'))
    if gav != ('dev.maayo', 'maayo-spring', version):
        raise SystemExit('BLOCKED: unexpected Spring package coordinates')
    print('Verified GAV:', ':'.join(gav))
PY

private=$(mktemp -d "$RUNNER_TEMP/maayo-populated.XXXXXX")
export GRADLE_USER_HOME="$private/gradle"
prior_maven="$private/maayo-prior"
mkdir -p "$prior_maven/dev/maayo/maayo-spring/0.3.3"
cp "$PRIOR_INPUT/$prior_stem".{jar,pom} "$prior_maven/dev/maayo/maayo-spring/0.3.3/"
image=postgres@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084

container=''
cleanup() {
  if [[ -n "$container" ]]; then
    docker logs "$container" > "$evidence/postgresql.log" 2>&1 || true
    docker rm -fv "$container" || return
    if docker container inspect "$container" >/dev/null 2>&1; then
      return 1
    fi
    printf 'Removed task-owned PostgreSQL container and anonymous data volume.\n' > "$evidence/cleanup.txt"
  fi
}
trap cleanup EXIT
container=$(docker run --detach --label "maayo.fixture=$GITHUB_RUN_ID" -e POSTGRES_PASSWORD=fixture-admin \
    -p 127.0.0.1::5432 "$image")
ready=false
for _ in {1..30}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then
    ready=true
    break
  fi
  sleep 1
done
test "$ready" = true
port=$(docker port "$container" 5432/tcp)
[[ "$port" =~ ^127\.0\.0\.1:[0-9]+$ ]]
export SPRING_DATASOURCE_URL="jdbc:postgresql://$port/maayo_synthetic"
docker exec "$container" psql -XAt -U postgres -c 'select version()' > "$evidence/postgresql-version.txt"
docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres < roles.sql > "$evidence/roles.log"
printf 'Fresh disposable baseline. Archive created explicitly later under the write fence; no separate archive job.\n' > "$evidence/archive-history.txt"

run_phase() {
  local phase=$1 maven=$2 role=$3 password=$4 ddl=$5 result=0
  local test_class=PopulatedMigrationTest
  if [[ "$phase" != baseline && "$phase" != cutover ]]; then test_class=ForwardRecoveryTest; fi
  local xml="consumer/build/test-results/test/TEST-readiness.$test_class.xml"
  rm -f "$xml"
  MAAYO_MIGRATION_PHASE="$phase" MAAYO_MAVEN_ROOT="$maven" \
    SPRING_DATASOURCE_USERNAME="$role" SPRING_DATASOURCE_PASSWORD="$password" \
    SPRING_JPA_HIBERNATE_DDL_AUTO="$ddl" timeout 180 ../../../packages/spring/gradlew --no-daemon \
    -p consumer test --tests "readiness.$test_class" 2>&1 | tee "$evidence/$phase.log" || result=$?
  if [[ -s "$xml" ]]; then cp "$xml" "$evidence/$phase.junit.xml"; fi
  [[ "$result" == 0 && -s "$evidence/$phase.junit.xml" && -s "$evidence/$phase.json" ]]
}

run_phase baseline "$prior_maven" fixture_owner fixture-owner create
docker exec "$container" pg_dump -U postgres -d maayo_synthetic --schema-only --no-owner --no-privileges \
    > "$evidence/baseline-schema.sql"
docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U fixture_owner -d maayo_synthetic \
    < migrate.sql > "$evidence/migration.log"
run_phase cutover "$CANDIDATE_INPUT" fixture_writer fixture-writer validate
# Fixture control: move the allocator ahead of wall time so that retaining the
# archived receipt is necessary for the exact first post-restore receipt.
docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U fixture_owner -d maayo_synthetic \
  -c "UPDATE public.maayo_replay_clock SET last_received_at=TIMESTAMPTZ '2099-01-01T00:00:00Z' WHERE id=1" \
  > "$evidence/clock-fixture.log"
run_phase archive-seed "$CANDIDATE_INPUT" fixture_writer fixture-writer validate

# All writer processes have exited. Fence reconnects at the database before
# moving the highest issued row, restarting read-only or taking the backup.
docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d maayo_synthetic \
  -c 'REVOKE CONNECT ON DATABASE maayo_synthetic FROM fixture_writer' \
  > "$evidence/write-fence.log"
docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d maayo_synthetic \
  -c "DO \$\$ BEGIN IF has_database_privilege('fixture_writer',current_database(),'CONNECT') OR EXISTS
    (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND usename='fixture_writer')
    THEN RAISE EXCEPTION 'writer fence did not hold'; END IF; END \$\$;" \
  >> "$evidence/write-fence.log"
docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U fixture_owner -d maayo_synthetic \
  < archive.sql > "$evidence/archive.log"
run_phase restart "$CANDIDATE_INPUT" fixture_reader fixture-reader validate

dump="$private/fenced-source.dump"
docker exec "$container" pg_dump -U postgres -d maayo_synthetic --format=custom > "$dump"
sha256sum "$dump" | sed 's| .*/|  |' > "$evidence/backup.SHA256SUMS"
docker exec -i "$container" pg_restore --list < "$dump" > "$evidence/backup-contents.txt"

docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -c "CREATE DATABASE maayo_restored TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'" \
  > "$evidence/restore-fence.log"
docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -c "REVOKE CONNECT,TEMPORARY ON DATABASE maayo_restored FROM PUBLIC;
      GRANT CONNECT ON DATABASE maayo_restored TO fixture_reader" >> "$evidence/restore-fence.log"
docker exec -i "$container" pg_restore -U postgres -d maayo_restored --no-owner --single-transaction \
  --exit-on-error < "$dump" > "$evidence/restore.log" 2>&1
docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d maayo_restored \
  -c "DO \$\$ BEGIN IF has_database_privilege('fixture_writer',current_database(),'CONNECT')
    THEN RAISE EXCEPTION 'restored writer fence did not hold'; END IF; END \$\$;" \
  >> "$evidence/restore-fence.log"
export SPRING_DATASOURCE_URL="jdbc:postgresql://$port/maayo_restored"
run_phase restore "$CANDIDATE_INPUT" fixture_reader fixture-reader validate

# Reopen only the restored hot channel. The archived channel remains fenced
# by application authorization. The source database stays fenced throughout.
docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -c 'GRANT CONNECT ON DATABASE maayo_restored TO fixture_writer' > "$evidence/reopen.log"
run_phase reopen "$CANDIDATE_INPUT" fixture_writer fixture-writer validate

python3 - "$evidence" <<'PY'
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
for phase in ('baseline', 'cutover', 'archive-seed', 'restart', 'restore', 'reopen'):
    file = Path(sys.argv[1]) / f'{phase}.junit.xml'
    suite = ET.parse(file).getroot()
    counts = tuple(suite.get(key) for key in ('tests', 'failures', 'errors', 'skipped'))
    if counts != ('1', '0', '0', '0'):
        raise SystemExit(f'BLOCKED: {phase} JUnit returned {counts}')
    print(f'{phase}: one executed JUnit pass')

import json
root = Path(sys.argv[1])
def read(phase):
    return json.loads((root / f'{phase}.json').read_text())
restart, restored, reopened = map(read, ('restart', 'restore', 'reopen'))
assert restart.pop('database') == 'maayo_synthetic'
assert restored.pop('database') == 'maayo_restored'
assert restart == restored, 'The restored archive, floor, checkpoint or durable rows differ from intact storage'
assert restored['rowsBefore'] == reopened['rowsBefore']
assert restored['archived'] == reopened['archived']
assert reopened['clockAfter'] == reopened['reopenedReceipt']
print('Intact restart and isolated restore produced identical rows, replay clock, archive floor and checkpoint.')
PY
cleanup
container=''
trap - EXIT
