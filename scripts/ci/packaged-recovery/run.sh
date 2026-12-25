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
status=0
for test_class in BrowserReplayTest BrowserCursorFloorTest BrowserLostReceiptTest; do
    database="${test_class,,}"
    docker exec "$POSTGRES_CONTAINER" createdb -U postgres "$database"
    export SPRING_DATASOURCE_URL="jdbc:postgresql://127.0.0.1:$POSTGRES_PORT/$database"
    export MAAYO_RECOVERY_EVIDENCE="$EVIDENCE_DIR/$test_class"
    mkdir "$MAAYO_RECOVERY_EVIDENCE"
    xml="$fixture/consumer/build/test-results/test/TEST-readiness.$test_class.xml"
    if ! timeout 210 ../../../packages/spring/gradlew --no-daemon -p consumer test --tests "readiness.$test_class" \
        2>&1 | tee "$MAAYO_RECOVERY_EVIDENCE/gradle.log"; then
        status=1
    fi
    if [[ -s "$xml" ]]; then
        cp "$xml" "$MAAYO_RECOVERY_EVIDENCE/junit.xml"
    else
        status=1
    fi
    docker exec "$POSTGRES_CONTAINER" dropdb --force -U postgres "$database"
    printf '%s dropped\n' "$database" >> "$EVIDENCE_DIR/database-cleanup.txt"
done
exit "$status"
