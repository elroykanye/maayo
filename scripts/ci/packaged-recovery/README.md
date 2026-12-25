# Packaged replay and application recovery

The hosted entry point is the **Packaged recovery qualification** PR workflow. It runs
`bash scripts/ci/packaged-recovery/run.sh` with the retained #58 npm and Maven artifact
directories, an empty evidence directory path, and a disposable PostgreSQL container
ID and mapped port. It uses the repository's Java 17 Gradle wrapper, Node 22 and
hosted Chrome. It verifies the #59 input hashes before starting a test. Each test
uses distinct database and browser state. Results include the exact JUnit, browser,
JDBC and runtime receipts.

These cases port the three previously exercised #53 synthetic scenarios to the same
published-form candidate bytes as #59. They do not repeat #59's offline version
switch. The same verified Spring candidate JAR backs each scenario.

- **Interrupted replay.** A synthetic authenticated writer seeds four tied
  receipts. A read-only principal can pull just the configured channel, and
  the browser fixture truncates a page before reloading from its saved compound
  cursor. A fixture-only response fence bounds the resumed and fresh traces at
  the same cutoff. The fourth tied row remains durable and queryable at the
  unfenced packaged endpoint. This fixture does not add a product cutoff API.
- **Retained floor.** A single read-only principal has one explicit channel.
  The provider's configured projection key and revision agree with the client
  checkpoint configuration. The fixture applies a synthetic retention floor
  with an unchanged authorized projection. The UI pauses on a 409 and failed
  checkpoint while keeping prior state, then makes a checkpoint and tied-tail
  recovery available on retry. In applications with changing effective scopes,
  the authorization rules and projection identity must account for the grants.
- **Lost response.** A custom Spring JDBC repository uses one DataSource with a
  DataSourceTransactionManager and TransactionTemplate. A unique mutation claim,
  stored receipt and application credit share that transaction. An explicit
  ChannelAuthorizer binds the synthetic principal and matching author to one
  channel. The fixture checks the committed credit before dropping the response.
  A browser reload sends the identical request and gets its original receipt,
  drains the outbox, and leaves one durable effect. The built-in ordered JPA
  adapter provides a durable mutation log and original receipts. Its independent
  transaction does not atomically include an application's own writes. External
  effects, second data sources and real authorization policy are outside this
  example.

The PostgreSQL floor and cutoff are fixture policy. This does not qualify migration
or rollback from an authentic previous Spring artifact, a production grant/archive
configuration, or performance. The shipped artifact provenance remains separate
from the synthetic hosted fixture.
