#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${GITHUB_ACTIONS:-} == true &&
   ${GITHUB_REPOSITORY:-} == elroykanye/maayo && ${GITHUB_RUN_ATTEMPT:-} == 1 &&
   ${GITHUB_REF:-} == refs/heads/verification/spring-040-cold-stage-probe ]]
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
[[ ! -e receipts && ! -e state && ! -e consumer/build ]]
mkdir receipts

fail() { printf 'BLOCKED: %s\n' "$*" >&2; exit 1; }
export PATH=/usr/bin:/bin
for tool in bash cat cp date df dirname docker du env free git ls lscpu mkdir python3 readlink sed sleep tee timeout tr uname vmstat xargs; do
  command -v "$tool" >/dev/null || fail "runner command unavailable: $tool"
done
[[ -x "$JAVA_HOME/bin/java" ]] || fail "Java setup did not supply an executable"
java_version=$("$JAVA_HOME/bin/java" -version 2>&1)
[[ "$java_version" == *'version "17.'* ]] || fail "Java 17 required"
[[ -x ../../../packages/spring/gradlew && -s ../../../packages/spring/gradle/wrapper/gradle-wrapper.jar &&
   -s ../../../packages/spring/gradle/wrapper/gradle-wrapper.properties ]] || fail "checked-out Gradle wrapper incomplete"
python3 -B - <<'PY'
import hashlib
import resource
import sys
if sys.version_info < (3, 11) or not hasattr(hashlib, "file_digest") or not hasattr(resource, "RLIMIT_FSIZE"):
    raise SystemExit("BLOCKED: require Python 3.11+ and resource limits")
PY
docker info --format '{{.ServerVersion}} {{.OSType}} {{.Architecture}}' > receipts/docker-daemon.txt
read -r docker_version docker_os docker_arch < receipts/docker-daemon.txt
[[ -n "$docker_version" && "$docker_os" == linux && ( "$docker_arch" == x86_64 || "$docker_arch" == amd64 ) ]] ||
  fail "expected Docker Linux x86_64 daemon"
printf '%s\n' "$GITHUB_SHA" > receipts/fixture-source.txt
printf '%s\n' 'CI-only functional scope. Original controlled-host gate of 60 GiB free, representative host and 60% idle is not qualified by this workflow. Raw push/pull p95 gates remain 500 ms.' > receipts/scope.txt
python3 -B verify-inputs.py "$MAAYO_INPUT_DIR" "$MAAYO_ARTIFACT_METADATA" | tee receipts/artifacts.txt
cp "$MAAYO_ARTIFACT_METADATA" receipts/actions-artifacts.json
{
  lscpu
  free -b
  df -B1 "$root"
  "$JAVA_HOME/bin/java" -version
  vmstat -y -w -t 1 4
} > receipts/runner.txt 2>&1

mkdir -p state/gradle-home state/user-dir state/tmp
gradle_run() {
  env -i PATH=/usr/bin:/bin LC_ALL=C TZ=UTC JAVA_HOME="$JAVA_HOME" \
    GRADLE_USER_HOME="$root/state/gradle-home" TMPDIR="$root/state/tmp" \
    JAVA_TOOL_OPTIONS="-Duser.home=$root/state/user-dir -Djava.io.tmpdir=$root/state/tmp -Duser.timezone=UTC" \
    MAAYO_MAVEN_ROOT="$MAAYO_INPUT_DIR/maayo-maven-eb284b13b7a3ac393d2768c855aa42f7640a494f" \
    "$@"
}

# Resolve the public pinned toolchain/dependencies and compile before starting
# PostgreSQL. The only test invocation uses these warmed, private inputs offline.
gradle_run python3 -B guarded-run.py timeout --kill-after=10 160 ../../../packages/spring/gradlew \
  -p consumer --project-cache-dir "$root/state/gradle-project" --no-daemon --max-workers=1 \
  "-Dorg.gradle.jvmargs=-Xmx512m -XX:MaxMetaspaceSize=384m" compileTestJava resolveFixtureRuntime \
  2>&1 | tee receipts/preparation.log
printf 'Pinned consumer compiled and its runtime classpath resolved. No database or traffic started.\n' > receipts/preparation.txt

id=$(docker run --detach --label "maayo.fixture=$GITHUB_RUN_ID" -e POSTGRES_PASSWORD=fixture-matrix-only \
  --memory=512m --tmpfs /var/lib/postgresql/data:rw,size=192m --log-opt max-size=10m \
  -p 127.0.0.1::5432 postgres@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084 \
  -c shared_buffers=32MB -c max_connections=16)
sampler=''
cleanup() {
  if [[ -n "$sampler" ]]; then kill "$sampler" 2>/dev/null || true; wait "$sampler" 2>/dev/null || true; fi
  docker logs "$id" > receipts/postgresql.log 2>&1 || true
  docker rm -fv "$id" >/dev/null || return 1
  if docker container inspect "$id" >/dev/null 2>&1; then return 1; fi
  printf 'Removed isolated PostgreSQL container and its ephemeral data.\n' > receipts/cleanup.txt
}
trap cleanup EXIT
trap 'exit 143' TERM
ready=false
for _ in {1..30}; do
  if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then ready=true; break; fi
  sleep 1
done
[[ "$ready" == true ]]
port=$(docker port "$id" 5432/tcp)
[[ "$port" =~ ^127\.0\.0\.1:[0-9]+$ ]]
docker exec "$id" createdb -U postgres -T template0 --locale=C maayo_m3
docker exec "$id" psql -XAt -U postgres -d maayo_m3 \
  -c "select current_database(), current_setting('server_version_num'), datcollate
      from pg_catalog.pg_database where datname = current_database()" > receipts/postgresql-identity.txt
[[ $(< receipts/postgresql-identity.txt) == 'maayo_m3|160016|C' ]] ||
  fail "unexpected disposable PostgreSQL name, version or collation"
vmstat -y -w -t 1 > receipts/vmstat.txt &
sampler=$!
date -u --iso-8601=seconds > receipts/workload-started
status=0
if ! gradle_run env MAAYO_M3_MODE=github-hosted-functional MAAYO_M3_READINESS_PROBE=off \
    MAAYO_M3_EVIDENCE_DIR="$root/receipts" SPRING_DATASOURCE_URL="jdbc:postgresql://$port/maayo_m3" \
    SPRING_DATASOURCE_USERNAME=postgres SPRING_DATASOURCE_PASSWORD=fixture-matrix-only \
    python3 -B guarded-run.py timeout --kill-after=10 310 ../../../packages/spring/gradlew \
    -p consumer --project-cache-dir "$root/state/gradle-project" --offline --no-daemon --max-workers=1 \
    "-Dorg.gradle.jvmargs=-Xmx512m -XX:MaxMetaspaceSize=384m" test --tests readiness.BoundedWorkloadTest \
    2>&1 | tee receipts/workload.log; then status=1; fi
result=consumer/build/test-results/test/TEST-readiness.BoundedWorkloadTest.xml
if [[ -s "$result" ]]; then cp "$result" receipts/workload.junit.xml; else status=1; fi
python3 -B reconcile.py receipts > receipts/independent-report.json 2> receipts/independent-errors.txt || status=1
python3 -B inspect-diagnostic.py receipts > receipts/diagnostic-report.json 2> receipts/diagnostic-errors.txt || status=1
cleanup
trap - EXIT TERM
exit "$status"
