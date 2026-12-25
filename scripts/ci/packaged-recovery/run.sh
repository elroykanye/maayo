#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")"
fixture=$PWD
shared="$(realpath ../packaged-browser)"
source_sha=751e0d9776ad8bb85f5e6c21d4f4fefc2d2524b8
npm="$INPUT_DIR/maayo-npm-$source_sha"
export MAAYO_MAVEN_ROOT="$INPUT_DIR/maayo-maven-$source_sha"

mkdir "$EVIDENCE_DIR"
cp "$shared/candidate.SHA256SUMS" "$EVIDENCE_DIR/"
printf '%s\n' "$source_sha" > "$EVIDENCE_DIR/candidate-source.txt"
git rev-parse HEAD > "$EVIDENCE_DIR/fixture-source.txt"
(
    cd "$INPUT_DIR"
    sha256sum -c "$shared/candidate.SHA256SUMS"
    test "$(cat "$npm/SOURCE_SHA")" = "$source_sha"
    test "$(cat "$MAAYO_MAVEN_ROOT/SOURCE_SHA")" = "$source_sha"
) | tee "$EVIDENCE_DIR/candidate-verification.txt"

scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
curl -fsS --max-time 30 -o "$scratch/dexie-4.4.3.tgz" https://registry.npmjs.org/dexie/-/dexie-4.4.3.tgz
awk '$2 == "dexie-4.4.3.tgz"' "$shared/public.SHA256SUMS" > "$EVIDENCE_DIR/dexie.SHA256SUMS"
test -s "$EVIDENCE_DIR/dexie.SHA256SUMS"
(cd "$scratch" && sha256sum -c "$EVIDENCE_DIR/dexie.SHA256SUMS")
mkdir assets
tar -xOf "$npm/maayo-client-0.4.0.tgz" package/dist/index.js > assets/client.js
tar -xOf "$npm/maayo-protocol-0.4.0.tgz" package/dist/index.js > assets/protocol.js
tar -xOf "$scratch/dexie-4.4.3.tgz" package/dist/dexie.mjs > assets/dexie.js
awk '$2 ~ /^new\// {sub("new/", "", $2); print}' "$shared/browser.SHA256SUMS" > "$EVIDENCE_DIR/browser.SHA256SUMS"
test "$(wc -l < "$EVIDENCE_DIR/browser.SHA256SUMS")" -eq 3
(cd assets && sha256sum -c "$EVIDENCE_DIR/browser.SHA256SUMS")

{
    node --version
    java -version
    google-chrome --version
    docker exec "$POSTGRES_CONTAINER" psql -U postgres -Atc 'select version()'
} > "$EVIDENCE_DIR/runtime.txt" 2>&1

export SPRING_DATASOURCE_USERNAME=postgres SPRING_DATASOURCE_PASSWORD=fixture
printf '%s\n' eb284b13b7a3ac393d2768c855aa42f7640a494f > "$EVIDENCE_DIR/corrected-client-source.txt"
for arm in original corrected; do
    if [[ "$arm" = corrected ]]; then
        cp ../../../packages/client/dist/index.js assets/client.js
        cp ../../../packages/protocol/dist/index.js assets/protocol.js
        (cd assets && sha256sum client.js protocol.js dexie.js) > "$EVIDENCE_DIR/corrected-browser.SHA256SUMS"
        test "$(awk '$2=="client.js" {print $1}' "$EVIDENCE_DIR/corrected-browser.SHA256SUMS")" != \
            "$(awk '$2=="client.js" {print $1}' "$EVIDENCE_DIR/browser.SHA256SUMS")"
    fi
    database="cursor_order_$arm"
    docker exec "$POSTGRES_CONTAINER" createdb -U postgres --template=template0 --locale=C "$database"
    export SPRING_DATASOURCE_URL="jdbc:postgresql://127.0.0.1:$POSTGRES_PORT/$database"
    export MAAYO_RECOVERY_EVIDENCE="$EVIDENCE_DIR/$arm"
    mkdir "$MAAYO_RECOVERY_EVIDENCE"
    xml="$fixture/consumer/build/test-results/test/TEST-readiness.BrowserReplayTest.xml"
    rm -f "$xml"
    status=0
    timeout 210 ../../../packages/spring/gradlew --no-daemon -p consumer test --tests readiness.BrowserReplayTest \
        2>&1 | tee "$MAAYO_RECOVERY_EVIDENCE/gradle.log" || status=$?
    docker exec "$POSTGRES_CONTAINER" dropdb --force -U postgres "$database"
    printf '%s dropped\n' "$database" >> "$EVIDENCE_DIR/database-cleanup.txt"
    cp "$xml" "$MAAYO_RECOVERY_EVIDENCE/junit.xml"
    if [[ "$arm" = original ]]; then
        test "$status" = 1
        python3 -B - "$MAAYO_RECOVERY_EVIDENCE" <<'PY_CHECK'
import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
root = Path(sys.argv[1])
suite = ET.parse(root / "junit.xml").getroot()
assert (suite.get("tests"), suite.get("failures"), suite.get("errors"), suite.get("skipped")) == ("1", "1", "0", "0")
red = json.loads((root / "cutoff-browser-result.json.resume-error.json").read_text())
assert red["status"] == "error" and len(red["pages"]) == 3
saved = red["persistedCursor"]
first, dropped, retry = red["pages"]
assert first["ids"] == [saved["lastMutationId"]] and dropped["dropped"]
assert retry["status"] == 200 and retry["hasMore"] and not retry["dropped"]
assert retry["query"]["since"] == saved["lastReceivedAt"]
assert retry["query"]["lastMutationId"] == saved["lastMutationId"]
assert retry["cursor"]["lastReceivedAt"] == saved["lastReceivedAt"]
assert retry["ids"] == dropped["ids"] and retry["ids"] != first["ids"]
state = red["afterRejectedPage"]
state.pop("instance")
assert state == red["partial"] and len(state["outbox"]) == 1
print("Expected RED: original client rejected the valid PostgreSQL page after reload without changing saved state")
PY_CHECK
    else
        test "$status" = 0
        test -s "$MAAYO_RECOVERY_EVIDENCE/cutoff-browser-result.json"
    fi
done
