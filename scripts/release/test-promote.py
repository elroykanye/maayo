import copy
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from promote import ARTIFACT, PACKAGES, require_publish_approval, sha256, verify_archive_metadata, verify_inputs, verify_qualification, verify_release_review


class ReleaseGateTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.inputs = self.root / "inputs"
        self.source = "a" * 40
        self.version = "0.4.0"
        self.manifest = {"source": self.source, "version": self.version,
                         "reviewedRun": 13, "approvedForPublish": False}
        for kind, identifier in (("npm", 11), ("maven", 12)):
            name = f"maayo-{kind}-{self.source}"
            self.manifest[kind] = {"name": name, "id": identifier, "files": {}, "archiveDigest": "sha256:" + "b" * 64}
            folder = self.inputs / name
            folder.mkdir(parents=True)
            (folder / "SOURCE_SHA").write_text(self.source + "\n")
            (folder / "SHA256SUMS").touch()
        self.npm = self.inputs / self.manifest["npm"]["name"]
        self.spring = self.inputs / self.manifest["maven"]["name"]
        for name in PACKAGES:
            with tarfile.open(self.npm / f"maayo-{name}-{self.version}.tgz", "w:gz") as bundle:
                data = json.dumps({"name": f"@maayo/{name}", "version": self.version}).encode()
                entry = tarfile.TarInfo("package/package.json")
                entry.size = len(data)
                bundle.addfile(entry, io.BytesIO(data))
        directory = self.spring / "dev" / "maayo" / ARTIFACT / self.version
        directory.mkdir(parents=True)
        jar = directory / f"{ARTIFACT}-{self.version}.jar"
        jar.write_bytes(b"synthetic jar")
        jar.with_suffix(".pom").write_text(f"""
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <groupId>dev.maayo</groupId><artifactId>{ARTIFACT}</artifactId><version>{self.version}</version>
</project>""")
        jar.with_suffix(".module").write_text(json.dumps({
            "component": {"group": "dev.maayo", "module": ARTIFACT, "version": self.version},
            "variants": [{"name": name, "files": [{"name": jar.name, "url": jar.name, "sha256": sha256(jar)}]}
                         for name in ("apiElements", "runtimeElements")],
        }))
        for kind, folder in (("npm", self.npm), ("maven", self.spring)):
            self.manifest[kind]["files"] = {
                p.relative_to(folder).as_posix(): sha256(p)
                for p in folder.rglob("*") if p.is_file() and p.name != "SHA256SUMS"
            }
        self.archive_metadata = {"artifacts": [
            {"id": a["id"], "name": a["name"], "digest": a["archiveDigest"], "expired": False,
             "workflow_run": {"id": self.manifest["reviewedRun"], "head_sha": self.source}}
            for a in (self.manifest["npm"], self.manifest["maven"])
        ]}

    def test_exact_set_passes(self):
        npm, maven = verify_inputs(self.manifest, self.inputs)
        self.assertEqual((len(npm), len(maven)), (6, 3))
        verify_archive_metadata(self.manifest, self.archive_metadata)

    def test_tampered_and_missing_files_fail(self):
        npm_file = next(self.npm.glob("*.tgz"))
        npm_file.write_bytes(b"different")
        with self.assertRaisesRegex(ValueError, "Digest mismatch"):
            verify_inputs(self.manifest, self.inputs)
        npm_file.unlink()
        with self.assertRaisesRegex(ValueError, "Unexpected npm bundle contents"):
            verify_inputs(self.manifest, self.inputs)

    def test_wrong_archive_run_source_and_digest_fail(self):
        for field, value in (("digest", "bad"), ("expired", True),
                             ("workflow_run", {"id": 99, "head_sha": self.source}),
                             ("workflow_run", {"id": 13, "head_sha": "c" * 40})):
            with self.subTest(field=field, value=value):
                metadata = copy.deepcopy(self.archive_metadata)
                metadata["artifacts"][0][field] = value
                with self.assertRaises(ValueError):
                    verify_archive_metadata(self.manifest, metadata)

    def test_qualification_must_match_successful_head_and_receipt(self):
        fixture = "c" * 40
        digest = "sha256:" + "d" * 64
        self.manifest.update(fixture=fixture, qualification={"run": 14, "receipt": 15, "digest": digest})
        run = {"id": 14, "head_sha": fixture, "conclusion": "success", "status": "completed",
               "path": ".github/workflows/packaged-browser.yml"}
        receipt = {"id": 15, "name": f"packaged-browser-receipts-{fixture}", "digest": digest,
                   "expired": False, "workflow_run": {"id": 14, "head_sha": fixture}}
        artifacts = {"artifacts": [receipt]}
        verify_qualification(self.manifest, run, artifacts)
        with self.assertRaisesRegex(ValueError, "did not succeed"):
            verify_qualification(self.manifest, {**run, "conclusion": "failure"}, artifacts)
        with self.assertRaisesRegex(ValueError, "receipt mismatch"):
            verify_qualification(self.manifest, run, {"artifacts": [{**receipt, "digest": "bad"}]})

    def test_release_review_rejects_missing_or_wrong_approval(self):
        approved = {"state": "approved", "environments": [{"name": "release"}],
                    "user": {"login": "reviewer", "type": "User"}}
        actors = ["initiator", "trigger"]
        verify_release_review([approved], actors)
        for reviews in (
            [],
            [{**approved, "environments": [{"name": "staging"}]}],
            [{**approved, "user": {"login": "Initiator", "type": "User"}}],
            [{**approved, "user": {"login": "trigger", "type": "User"}}],
            [{**approved, "user": {"login": "robot", "type": "Bot"}}],
            [approved, {**approved, "state": "rejected"}],
        ):
            with self.subTest(reviews=reviews), self.assertRaises(ValueError):
                verify_release_review(reviews, actors)

    def test_rerun_stops_before_reading_approval_history(self):
        self.manifest["approvedForPublish"] = True
        env = {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/tags/v0.4.0",
               "GITHUB_RUN_ATTEMPT": "2"}
        with patch.dict("os.environ", env), patch("promote.git", return_value=b"same"), patch("promote.run") as command:
            with self.assertRaisesRegex(ValueError, "fresh dispatch"):
                require_publish_approval(self.manifest)
            command.assert_not_called()

    def test_publication_requires_explicit_approval(self):
        with patch.dict("os.environ", {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/tags/v0.4.0"}):
            with self.assertRaisesRegex(ValueError, "holds publication"):
                require_publish_approval(self.manifest)
        self.manifest["approvedForPublish"] = True
        with patch.dict("os.environ", {"GITHUB_EVENT_NAME": "pull_request"}):
            with self.assertRaisesRegex(ValueError, "manually dispatched"):
                require_publish_approval(self.manifest)


if __name__ == "__main__":
    unittest.main()
