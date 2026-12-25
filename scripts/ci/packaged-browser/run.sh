#!/usr/bin/env bash
set -euo pipefail

fixture="$(cd -- "$(dirname -- "$0")" && pwd)"
source_sha=eb284b13b7a3ac393d2768c855aa42f7640a494f
npm="$INPUT_DIR/maayo-npm-$source_sha"
export MAAYO_MAVEN_ROOT="$INPUT_DIR/maayo-maven-$source_sha"
mkdir -p "$EVIDENCE_DIR"
cp "$fixture/"*.SHA256SUMS "$EVIDENCE_DIR/"
printf '%s\n' "$source_sha" > "$EVIDENCE_DIR/candidate-source.txt"
git -C "$fixture" rev-parse HEAD > "$EVIDENCE_DIR/fixture-source.txt"

(
    cd "$INPUT_DIR"
    sha256sum -c "$fixture/candidate.SHA256SUMS"
    test "$(cat "$npm/SOURCE_SHA")" = "$source_sha"
    test "$(cat "$MAAYO_MAVEN_ROOT/SOURCE_SHA")" = "$source_sha"
) | tee "$EVIDENCE_DIR/candidate-verification.txt"

cd "$fixture"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
(
    cd "$scratch"
    base=https://registry.npmjs.org
    curl -fsS --max-time 30 -o maayo-client-0.3.6.tgz "$base/@maayo/client/-/client-0.3.6.tgz"
    curl -fsS --max-time 30 -o maayo-protocol-0.3.3.tgz "$base/@maayo/protocol/-/protocol-0.3.3.tgz"
    for version in 4.4.7 4.4.3; do
        curl -fsS --max-time 30 -o "dexie-$version.tgz" "$base/dexie/-/dexie-$version.tgz"
    done
    sha256sum -c "$fixture/public.SHA256SUMS"
) | tee "$EVIDENCE_DIR/public-verification.txt"

mkdir -p assets/{old,new}
tar -xOf "$scratch/maayo-client-0.3.6.tgz" package/dist/index.js > assets/old/client.js
tar -xOf "$scratch/maayo-protocol-0.3.3.tgz" package/dist/index.js > assets/old/protocol.js
tar -xOf "$scratch/dexie-4.4.7.tgz" package/dist/dexie.mjs > assets/old/dexie.js
tar -xOf "$npm/maayo-client-0.4.0.tgz" package/dist/index.js > assets/new/client.js
tar -xOf "$npm/maayo-protocol-0.4.0.tgz" package/dist/index.js > assets/new/protocol.js
tar -xOf "$scratch/dexie-4.4.3.tgz" package/dist/dexie.mjs > assets/new/dexie.js
(cd assets && sha256sum -c "$fixture/browser.SHA256SUMS") | tee "$EVIDENCE_DIR/browser-verification.txt"

{
    node --version
    java -version
    google-chrome --version
    docker exec "$POSTGRES_CONTAINER" psql -U postgres -Atc 'select version()'
} > "$EVIDENCE_DIR/runtime.txt" 2>&1

export SPRING_DATASOURCE_USERNAME=postgres SPRING_DATASOURCE_PASSWORD=fixture
status=0
for scenario in upgrade rollback fallback replay cursor-floor lost-receipt; do
    export MAAYO_BROWSER_ROLLBACK=0 MAAYO_BROWSER_ABORT_UPGRADE=0
    locale=()
    case "$scenario" in
        upgrade) test_class=BrowserUpgradeTest ;;
        rollback) test_class=BrowserUpgradeTest; MAAYO_BROWSER_ROLLBACK=1 ;;
        fallback) test_class=BrowserUpgradeTest; MAAYO_BROWSER_ABORT_UPGRADE=1 ;;
        replay) test_class=BrowserReplayTest; locale=(--template=template0 --locale=C) ;;
        cursor-floor) test_class=BrowserCursorFloorTest ;;
        lost-receipt) test_class=BrowserLostReceiptTest ;;
    esac
    database="browser_${scenario//-/_}"
    docker exec "$POSTGRES_CONTAINER" createdb -U postgres "${locale[@]}" "$database"
    export SPRING_DATASOURCE_URL="jdbc:postgresql://127.0.0.1:$POSTGRES_PORT/$database"
    export MAAYO_BROWSER_EVIDENCE_DIR="$EVIDENCE_DIR/$scenario"
    export MAAYO_RECOVERY_EVIDENCE="$EVIDENCE_DIR/$scenario"
    mkdir "$MAAYO_BROWSER_EVIDENCE_DIR"
    xml="consumer/build/test-results/test/TEST-readiness.$test_class.xml"
    rm -f "$xml"
    if ! timeout 210 ../../../packages/spring/gradlew --no-daemon -p consumer test \
        --tests "readiness.$test_class" 2>&1 | tee "$MAAYO_BROWSER_EVIDENCE_DIR/gradle.log"; then
        status=1
    fi
    if [[ -s "$xml" ]]; then
        cp "$xml" "$MAAYO_BROWSER_EVIDENCE_DIR/junit.xml"
    else
        status=1
    fi
    docker exec "$POSTGRES_CONTAINER" dropdb --force -U postgres "$database"
    printf '%s dropped\n' "$database" >> "$EVIDENCE_DIR/database-cleanup.txt"
done
exit "$status"
