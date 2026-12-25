"""Validate and transfer Maayo release artifacts without building or repacking."""
import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tarfile
import xml.etree.ElementTree as ET
from pathlib import Path

HERE = Path(__file__).resolve().parent
PACKAGES = ("protocol", "client", "angular", "react", "nest", "express")
GROUP, ARTIFACT = "dev.maayo", "maayo-spring"
REPO = "elroykanye/maayo"
REGISTRY = "https://maven.pkg.github.com/" + REPO


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def git(*args):
    return run("git", *args, stdout=subprocess.PIPE).stdout


def sha256(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def read_manifest(path):
    manifest = json.loads(path.read_text())
    for field in ("source", "fixture"):
        require(re.fullmatch("[0-9a-f]{40}", manifest[field]), f"Invalid {field}")
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", manifest["version"]), "Invalid release version")
    require(type(manifest["approvedForPublish"]) is bool, "Invalid approval flag")
    require(type(manifest["reviewedRun"]) is int and manifest["reviewedRun"] > 0, "Invalid reviewed run")
    ids = [manifest[k]["id"] for k in ("npm", "maven")]
    require(all(type(i) is int and i > 0 for i in ids) and len(set(ids)) == 2, "Invalid bundle IDs")
    for kind in ("npm", "maven"):
        bundle = manifest[kind]
        require(bundle["name"] == f"maayo-{kind}-{manifest['source']}", "Unexpected bundle name")
        require(re.fullmatch(r"sha256:[0-9a-f]{64}", bundle["archiveDigest"]), "Invalid archive digest")
    qualification = manifest["qualification"]
    require(all(type(qualification[k]) is int and qualification[k] > 0 for k in ("run", "receipt")),
            "Invalid qualification IDs")
    require(re.fullmatch(r"sha256:[0-9a-f]{64}", qualification["digest"]), "Invalid qualification digest")
    return manifest


def verify_checkout(manifest):
    source, fixture = manifest["source"], manifest["fixture"]
    git("merge-base", "--is-ancestor", source, fixture)
    git("merge-base", "--is-ancestor", fixture, "HEAD")
    fixture_checksums = git("show", f"{fixture}:scripts/ci/packaged-browser/candidate.SHA256SUMS").decode()
    expected = {
        f"{manifest[kind]['name']}/{filename}": digest
        for kind in ("npm", "maven") for filename, digest in manifest[kind]["files"].items()
    }
    checksums = [line.split(maxsplit=1) for line in fixture_checksums.splitlines()]
    require(len(checksums) == len(expected) and {name: digest for digest, name in checksums} == expected,
            "Qualification fixture used different artifact bytes")
    allowed = {
        ".github/workflows/packaged-browser.yml",
        ".github/workflows/publish.yml",
        "apps/offline-notes/test/browser.mjs",
        "docs/packages/spring.md",
        "scripts/publish-npm-package.mjs",
        "scripts/publish-npm-package.test.mjs",
        "scripts/publish-workflow.test.mjs",
        "package.json",
    }
    changes = git("diff", "--no-renames", "--name-only", "-z", source, "HEAD").decode().split("\0")
    for path in filter(None, changes):
        require(path in allowed or path.startswith(("scripts/release/", "scripts/ci/packaged-browser/")),
                f"Checkout differs from qualified release source: {path}")
    git("diff", "--exit-code", "HEAD", "--")
    original = json.loads(git("show", f"{source}:package.json"))
    current = json.loads(git("show", "HEAD:package.json"))
    for root in (original, current):
        root["scripts"].pop("test:pack")
    require(original == current, "Root package metadata changed beyond the pack test command")


def github_metadata(manifest):
    runs = f"repos/{REPO}/actions/runs"
    qualification = manifest["qualification"]["run"]

    def get(path):
        return json.loads(run("gh", "api", path, stdout=subprocess.PIPE).stdout)

    return {
        "packages": get(f"{runs}/{manifest['reviewedRun']}/artifacts"),
        "qualificationRun": get(f"{runs}/{qualification}"),
        "qualificationArtifacts": get(f"{runs}/{qualification}/artifacts"),
    }


def verify_qualification(manifest, run_record, artifacts):
    pin = manifest["qualification"]
    fixture = manifest["fixture"]
    require(run_record["id"] == pin["run"] and run_record["head_sha"] == fixture
            and run_record["conclusion"] == "success" and run_record["status"] == "completed"
            and run_record["path"] == ".github/workflows/packaged-browser.yml",
            "Recorded browser qualification did not succeed at the pinned fixture")
    receipt, = [a for a in artifacts["artifacts"] if a["id"] == pin["receipt"]]
    require(receipt["name"] == f"packaged-browser-receipts-{fixture}" and receipt["digest"] == pin["digest"]
            and receipt["expired"] is False and receipt["workflow_run"]["id"] == pin["run"]
            and receipt["workflow_run"]["head_sha"] == fixture, "Browser qualification receipt mismatch")


def verify_archive_metadata(manifest, metadata):
    for kind in ("npm", "maven"):
        bundle = manifest[kind]
        matches = [a for a in metadata["artifacts"] if a["id"] == bundle["id"]]
        require(len(matches) == 1, f"Missing or repeated {kind} bundle ID")
        artifact = matches[0]
        require(artifact["name"] == bundle["name"] and artifact["digest"] == bundle["archiveDigest"]
                and artifact["expired"] is False, f"{kind} bundle identity or retention mismatch")
        require(artifact["workflow_run"]["id"] == manifest["reviewedRun"]
                and artifact["workflow_run"]["head_sha"] == manifest["source"],
                f"{kind} bundle run or source mismatch")


def verify_files(manifest, kind, root, filenames):
    bundle = manifest[kind]
    expected = {"SOURCE_SHA", *filenames}
    require(set(bundle["files"]) == expected, f"Wrong file set in {kind} manifest")
    folder = root / bundle["name"]
    require(folder.is_dir() and not folder.is_symlink(), f"Missing {kind} directory")
    actual = set()
    for path in folder.rglob("*"):
        mode = path.lstat().st_mode
        if stat.S_ISDIR(mode):
            continue
        require(stat.S_ISREG(mode), f"Nonregular artifact: {path}")
        actual.add(path.relative_to(folder).as_posix())
    require(actual == expected | {"SHA256SUMS"}, f"Unexpected {kind} bundle contents")
    for name, digest in bundle["files"].items():
        require(sha256(folder / name) == digest, f"Digest mismatch: {kind}/{name}")
    require((folder / "SOURCE_SHA").read_text().strip() == manifest["source"], f"Wrong {kind} source")
    return [folder / name for name in filenames]


def verify_inputs(manifest, root):
    version = manifest["version"]
    dirs = {manifest[k]["name"] for k in ("npm", "maven")}
    require({d.name for d in root.iterdir()} == dirs, "Unexpected artifact bundles")
    npm = verify_files(manifest, "npm", root, [f"maayo-{p}-{version}.tgz" for p in PACKAGES])
    stem = f"dev/maayo/{ARTIFACT}/{version}/{ARTIFACT}-{version}"
    spring = verify_files(manifest, "maven", root, [f"{stem}.{ext}" for ext in ("jar", "pom", "module")])
    for name, archive in zip(PACKAGES, npm, strict=True):
        with tarfile.open(archive) as bundle:
            with bundle.extractfile("package/package.json") as file:
                package = json.load(file)
        require((package["name"], package["version"]) == (f"@maayo/{name}", version), f"Wrong coordinate: {archive}")
        for group in ("dependencies", "optionalDependencies", "peerDependencies"):
            for dependency, pin in package.get(group, {}).items():
                if dependency.startswith("@maayo/"):
                    require(dependency.removeprefix("@maayo/") in PACKAGES and pin == version,
                            f"Wrong internal dependency: {dependency}@{pin}")
    jar, pom, module = spring
    xml = ET.parse(pom)
    ns = {"m": "http://maven.apache.org/POM/4.0.0"}
    coordinate = (GROUP, ARTIFACT, version)
    require(tuple(xml.findtext("m:" + k, namespaces=ns) for k in ("groupId", "artifactId", "version"))
            == coordinate, "Wrong Maven POM coordinate")
    metadata = json.loads(module.read_text())
    require(tuple(metadata["component"][k] for k in ("group", "module", "version"))
            == coordinate, "Wrong Gradle module coordinate")
    for variant_name in ("apiElements", "runtimeElements"):
        variant, = [v for v in metadata["variants"] if v["name"] == variant_name]
        entry, = variant["files"]
        require(entry["url"] == jar.name and entry["name"] == jar.name and entry["sha256"] == sha256(jar),
                f"Gradle module JAR mismatch: {variant_name}")
    print(f"Verified 6 npm tarballs and Spring JAR/POM/module for {version} at {manifest['source']}", flush=True)
    return npm, spring


def spring_deploy(files, url, settings=None):
    jar, pom, module = files
    settings_args = ("--settings", str(settings)) if settings else ()
    # An explicit blank classifier gives the Gradle module its original Maven filename.
    run("mvn", "--batch-mode", *settings_args, "org.apache.maven.plugins:maven-deploy-plugin:3.2.0:deploy-file",
        "-DrepositoryId=maayo", f"-Durl={url}", f"-Dfile={jar}", f"-DpomFile={pom}",
        f"-Dfiles={module}", "-Dtypes=module", "-Dclassifiers= ", "-DgeneratePom=false")


def verify_local_maven(files, target, version):
    target.mkdir()
    spring_deploy(files, target.as_uri())
    coordinate = target / "dev" / "maayo" / ARTIFACT / version
    for file in files:
        require(sha256(coordinate / file.name) == sha256(file), f"Local Maven changed {file.name}")
    print("Local Maven transfer preserved the original JAR, POM and module bytes")


def verify_release_review(reviews, actors):
    require(isinstance(reviews, list), "Invalid release approval response")
    actors = {actor.casefold() for actor in actors}
    release_reviews = [
        review for review in reviews
        if any(environment["name"] == "release" for environment in review["environments"])
    ]
    require(not any(review["state"] == "rejected" for review in release_reviews),
            "Release environment review was rejected")
    require(any(
        review["state"] == "approved" and review["user"]["type"] == "User"
        and review["user"]["login"] and review["user"]["login"].casefold() not in actors
        for review in release_reviews
    ), "Release requires a recorded approval from a different GitHub user")


def require_publish_approval(manifest):
    require(manifest["approvedForPublish"] is True, "Reviewed manifest still holds publication")
    require(os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch", "Publication must be manually dispatched")
    tag = f"refs/tags/v{manifest['version']}"
    require(os.environ.get("GITHUB_REF") == tag and git("rev-parse", tag + "^{}").strip() == git("rev-parse", "HEAD").strip(),
            "Publication requires the exact reviewed checkout at its version tag")
    require(os.environ.get("GITHUB_RUN_ATTEMPT") == "1", "Publication requires a fresh dispatch and approval")
    run_id = os.environ["GITHUB_RUN_ID"]
    require(re.fullmatch("[1-9][0-9]*", run_id), "Invalid publication run ID")
    actors = [os.environ[key] for key in ("GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR")]
    require(all(actors), "Publication actor is missing")
    endpoint = f"repos/{REPO}/actions/runs/{run_id}/approvals"
    reviews = json.loads(run("gh", "api", endpoint, stdout=subprocess.PIPE).stdout)
    verify_release_review(reviews, actors)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("action", choices=("parameters", "metadata", "verify", "verify-local-maven", "publish"))
    cli.add_argument("--artifacts", type=Path)
    cli.add_argument("--archive-metadata", type=Path)
    cli.add_argument("--local-maven", type=Path)
    args = cli.parse_args()
    manifest = read_manifest(HERE / "manifest.json")
    verify_checkout(manifest)
    if args.action == "parameters":
        print(f"run={manifest['reviewedRun']}")
        print(f"ids={manifest['npm']['id']},{manifest['maven']['id']}")
        print(f"approved={str(manifest['approvedForPublish']).lower()}")
        return
    if args.action == "metadata":
        print(json.dumps(github_metadata(manifest)))
        return
    if args.action == "publish":
        require_publish_approval(manifest)
    metadata = json.loads(args.archive_metadata.read_text())
    verify_archive_metadata(manifest, metadata["packages"])
    verify_qualification(manifest, metadata["qualificationRun"], metadata["qualificationArtifacts"])
    npm, spring = verify_inputs(manifest, args.artifacts.resolve())
    if args.action == "verify-local-maven":
        verify_local_maven(spring, args.local_maven.resolve(), manifest["version"])
    elif args.action == "publish":
        for archive in npm:
            run("npm", "publish", str(archive), "--access", "public", "--ignore-scripts", "--registry=https://registry.npmjs.org")
        spring_deploy(spring, REGISTRY, HERE / "maven-settings.xml")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as error:
        print(f"Release gate failed: {error}", file=sys.stderr)
        sys.exit(1)
