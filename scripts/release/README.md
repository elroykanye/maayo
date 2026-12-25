# Promote reviewed Maayo release files

The manifest binds the reviewed version to the package source, the browser fixture
head, the exact GitHub Actions run and bundle IDs, and the archive and file
SHA-256 values. It also pins the successful browser qualification run and receipt
bundle and checks that the fixture checksum list matches the release manifest. Commit and independently review any manifest update. The current
0.4.0 manifest holds publication.

The Publish workflow validates pull requests and manual branch runs. Its verification
job downloads the two first-party artifacts with Actions read permission, checks the
checkout against the qualified source, verifies all nine package payloads, and
rehearses transfer of the exact Spring JAR, POM and Gradle module to a disposable
file repository. It checks the three resulting bytes against their originals.
There is no build step in either job. Changes to package source, build configuration
or dependencies require fresh artifacts and qualification.

Actual promotion requires the reviewed manifest to permit publication, an explicit
manual dispatch on the matching version tag, and the release environment. Confirm
that this environment requires an authenticated reviewer and that the npm trusted
publishers and GitHub Packages repository permissions are configured before lifting
the manifest hold. Before uploading, the promotion command independently requires
an authenticated approval for the current run's `release` environment from a user
other than the dispatcher. A fresh dispatch is required because the review history
is keyed by run ID across attempts. The workflow re-verifies the entire artifact set before its first
upload and passes the retained tarballs and Maven files directly to the registry
clients. Any missing or changed artifact stops the workflow. Registry-generated
checksums and Maven repository index metadata are transport metadata.

Keep the original qualification artifacts available until release. If artifacts
expire, obtain and qualify a new set; a rebuild has no authority to substitute bytes
under this manifest. Cross-registry promotion is sequential. If a registry upload
fails partway, stop and reconcile the already-published files against this manifest
before any recovery. Older tag-triggered repacking and the npm-only bypass have
been removed.

The populated Spring migration, exact local performance gate, and authenticated
approval remain separate release gates. A successful local-file rehearsal qualifies
artifact transfer mechanics only.
