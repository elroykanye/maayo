"""Verify the retained release-form package bundles without resolving a registry."""
import hashlib
import json
from pathlib import Path
import sys
import xml.etree.ElementTree as ET

root = Path(sys.argv[1])
pins = json.loads(Path("artifact-pins.json").read_text())
metadata = json.loads(Path(sys.argv[2]).read_text())["artifacts"]
if pins["approvedForPublish"] is not False:
    raise SystemExit("release hold missing")
for kind in ("npm", "maven"):
    pin = pins[kind]
    artifact, = (item for item in metadata if item["id"] == pin["id"])
    if (artifact["digest"], artifact["name"], artifact["expired"], artifact["workflow_run"]["head_sha"],
        artifact["workflow_run"]["id"]) != (
        pin["archiveDigest"], pin["name"], False, pins["source"], pins["reviewedRun"]):
        raise SystemExit(f"mismatched {kind} artifact identity")
    folder = root / pin["name"]
    if (folder / "SOURCE_SHA").read_text().strip() != pins["source"]:
        raise SystemExit(f"mismatched {kind} source stamp")
    for name, expected in pin["files"].items():
        with (folder / name).open("rb") as file:
            actual = hashlib.file_digest(file, "sha256").hexdigest()
        if actual != expected:
            raise SystemExit(f"mismatched {kind} file: {name}")
        print(f"{actual}  {name}")
    print(f"{kind} artifact {pin['id']} {pin['archiveDigest']}")
pomfile = root / pins["maven"]["name"] / "dev/maayo/maayo-spring/0.4.0/maayo-spring-0.4.0.pom"
pom = ET.parse(pomfile).getroot()
ns = "{http://maven.apache.org/POM/4.0.0}"
if tuple(pom.findtext(ns + key) for key in ("groupId", "artifactId", "version")) != ("dev.maayo", "maayo-spring", "0.4.0"):
    raise SystemExit("bad packaged Spring coordinates")
