# @maayo/spring

Spring Boot 3 server adapter for the Maayo offline-first sync protocol. Adds `POST /sync/mutations` and `GET /sync/changes` to any Spring Boot application.

**No specific database is required.** The integration point is the `MaayoRepository` interface — implement it for whatever store your application uses (SQL via JPA, MongoDB, DynamoDB, plain JDBC, R2DBC, etc.). A JPA default is auto-configured if Spring Data JPA is already on your classpath.

## Add the dependency

```kotlin
implementation("dev.maayo:maayo-spring:0.3.1")
```

Requires Spring Boot 3.x, Java 17+.

---

## Setup — three paths

### Path 1: already using Spring Data JPA (zero config)

Add the dependency and include Spring Data JPA. When Hibernate is configured to manage the
schema, it can create `maayo_mutations` and `maayo_replay_clock` for development. With
schema validation or external schema management, provision both tables before starting
the adapter. See [JPA schema](#jpa-schema-when-using-the-built-in-jpa-adapter).

### Path 2: bring your own SQL store (PostgreSQL example)

```kotlin
@Component
class JdbcMaayoRepository(private val jdbc: JdbcTemplate) : MaayoRepository {

    @Transactional(isolation = Isolation.READ_COMMITTED)
    override fun insertOrRead(mutations: List<Mutation>): List<SavedMutation> {
        val now = Instant.now()
        return mutations.distinctBy { it.id }.sortedBy { it.id }.map { m ->
            jdbc.update(
                """INSERT INTO maayo_mutation
                   (maayo_id, channel, entity_type, entity_id, op, payload,
                    author_identity_id, device_id, client_ts, received_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (maayo_id) DO NOTHING""",
                m.id, m.channel, m.entityType, m.entityId, m.op, m.payload,
                m.authorIdentityId, m.deviceId, m.clientTs, now,
            )
            jdbc.queryForObject("SELECT * FROM maayo_mutation WHERE maayo_id = ?", { rs, _ ->
                rs.toSaved()
            }, m.id)!!
        }
    }

    override fun findChanges(channel: String, since: Instant?, limit: Int): List<SavedMutation> {
        val sql = buildString {
            append("SELECT * FROM maayo_mutation WHERE (channel = ? OR channel LIKE ?)")
            if (since != null) append(" AND received_at > ?")
            append(" ORDER BY received_at, maayo_id LIMIT ?")
        }
        val args = buildList {
            add(channel); add("$channel/%")
            if (since != null) add(since)
            add(limit)
        }
        return jdbc.query(sql, args.toTypedArray()) { rs, _ -> rs.toSaved() }
    }

    override fun findChanges(
        channel: String,
        since: Instant?,
        lastMutationId: String?,
        limit: Int,
    ): List<SavedMutation> {
        if (since == null || lastMutationId == null) return findChanges(channel, since, limit)
        val sql = """
            SELECT * FROM maayo_mutation
            WHERE (channel = ? OR channel LIKE ?)
              AND (received_at > ? OR (received_at = ? AND maayo_id > ?))
            ORDER BY received_at, maayo_id
            LIMIT ?
        """.trimIndent()
        return jdbc.query(
            sql,
            arrayOf(channel, "$channel/%", since, since, lastMutationId, limit),
        ) { rs, _ -> rs.toSaved() }
    }
}
```

### Path 3: document / NoSQL store

```kotlin
@Component
class MongoMaayoRepository(private val mongo: MongoTemplate) : MaayoRepository {

    override fun insertOrRead(mutations: List<Mutation>): List<SavedMutation> =
        mutations.map { mutation ->
            val filter = Query(Criteria.where("maayoId").`is`(mutation.id))
            try {
                mongo.insert(mutation.toDocument(Instant.now())).toSaved()
            } catch (error: DuplicateKeyException) {
                mongo.findOne(filter, MaayoDocument::class.java)?.toSaved() ?: throw error
            }
        }

    override fun findChanges(channel: String, since: Instant?, limit: Int): List<SavedMutation> {
        // Channel hierarchy: exact match OR starts with "channel/"
        val channelCriteria = Criteria().orOperator(
            Criteria.where("channel").`is`(channel),
            Criteria.where("channel").regex("^${Regex.escape(channel)}/"),
        )
        val criteria = if (since != null)
            channelCriteria.and("receivedAt").gt(since)
        else
            channelCriteria
        val query = Query(criteria).with(Sort.by("receivedAt", "maayoId")).limit(limit)
        return mongo.find(query, MaayoDocument::class.java).map { it.toSaved() }
    }

    override fun findChanges(
        channel: String,
        since: Instant?,
        lastMutationId: String?,
        limit: Int,
    ): List<SavedMutation> {
        if (since == null || lastMutationId == null) return findChanges(channel, since, limit)
        val channelCriteria = Criteria().orOperator(
            Criteria.where("channel").`is`(channel),
            Criteria.where("channel").regex("^${Regex.escape(channel)}/"),
        )
        val cursorCriteria = Criteria().orOperator(
            Criteria.where("receivedAt").gt(since),
            Criteria().andOperator(
                Criteria.where("receivedAt").`is`(since),
                Criteria.where("maayoId").gt(lastMutationId),
            ),
        )
        val query = Query(Criteria().andOperator(channelCriteria, cursorCriteria))
            .with(Sort.by("receivedAt", "maayoId"))
            .limit(limit)
        return mongo.find(query, MaayoDocument::class.java).map { it.toSaved() }
    }
}
```

---

## `MaayoRepository` interface

```kotlin
interface MaayoRepository {
    /** Insert each ID or return its existing committed row and original timestamp. */
    fun insertOrRead(mutations: List<Mutation>): List<SavedMutation>

    /**
     * Returns mutations for [channel] and all sub-channels (i.e. channel == x OR channel starts with x/)
     * received after [since], ordered by receivedAt ASC, capped at [limit].
     */
    fun findChanges(channel: String, since: Instant?, limit: Int): List<SavedMutation>

    /** Continue strictly after the compound (receivedAt, mutation id) cursor. */
    fun findChanges(
        channel: String,
        since: Instant?,
        lastMutationId: String?,
        limit: Int,
    ): List<SavedMutation>
}

data class SavedMutation(val mutation: Mutation, val receivedAt: Instant)
```

Register any implementation as a Spring bean. Once a `MaayoRepository` bean is present, the controllers register automatically.
The four-argument method has a source-compatible default, but that default throws when a compound
continuation is requested. Custom repositories must override it with ordering and filtering by
`(receivedAt, mutation.id)` before serving continuation pages.

Custom repositories must implement `insertOrRead` when upgrading. Give the mutation ID a unique
constraint or index, including `maayoId` in the MongoDB example. The JPA repository attempts the
insert in an isolated transaction, reads committed winners after a uniqueness conflict, and retries
only remaining IDs. Unrelated persistence failures remain visible.

The JDBC and Mongo examples illustrate insert-or-read behavior and compound cursor
queries. Their wall-clock receipt allocation does not order concurrent commits.
A custom repository must coordinate receipt assignment and commit order when concurrent
writers can otherwise make a lower receipt visible after a reader advances its cursor.

For an application-owned database effect, use a custom `MaayoRepository` that stores the
mutation ID and receipt and updates the application state in the same transaction. Apply the
effect only when the ID is newly inserted. On retry, read the original receipt from the database.
The built-in JPA repository commits its log inserts in a separate transaction, so an application
transaction around a call to it does not couple an application write to that insert.
[PostgreSQL fixture](../../packages/spring/src/test/kotlin/dev/maayo/spring/PostgresBusinessEffectIntegrationTest.kt)

---

## `ChannelAuthorizer`

Controls which principals can push to or pull from a given channel. The default (`PermitAllChannelAuthorizer`) allows everything — replace it in production.

```kotlin
interface ChannelAuthorizer {
    fun canPush(principal: Principal?, channel: String): Boolean
    fun canPull(principal: Principal?, channel: String): Boolean
}

@Component
class GrantBasedAuthorizer(private val grants: GrantService) : ChannelAuthorizer {
    override fun canPush(principal: Principal?, channel: String) =
        grants.hasWrite(principal?.name, channel)
    override fun canPull(principal: Principal?, channel: String) =
        grants.hasRead(principal?.name, channel)
}
```

---

## Configuration

```yaml
maayo:
  enabled: true          # false to disable endpoints without removing the dependency
  default-limit: 500     # mutations per GET /sync/changes page (max 2000)
```

Both properties have defaults — zero YAML is needed for the common case.

---

## JPA schema (when using the built-in JPA adapter)

For production, manage the tables with Flyway or Liquibase. The auto-configured JPA
adapter needs `maayo_replay_clock` to order mutation receipts by commit:

```sql
CREATE TABLE maayo_mutations (
    id                 BIGSERIAL    PRIMARY KEY,
    maayo_id           VARCHAR(26)  NOT NULL UNIQUE,
    channel            VARCHAR(255) NOT NULL,
    entity_type        VARCHAR(255) NOT NULL,
    entity_id          VARCHAR(255) NOT NULL,
    op                 VARCHAR(10)  NOT NULL,
    payload            TEXT         NOT NULL,
    author_identity_id VARCHAR(255) NOT NULL,
    device_id          VARCHAR(255) NOT NULL,
    client_ts          TIMESTAMP(6) WITH TIME ZONE NOT NULL,
    parent_ids         TEXT         NOT NULL DEFAULT '[]',
    received_at        TIMESTAMP(6) WITH TIME ZONE NOT NULL
);

CREATE INDEX idx_maayo_channel_received_id ON maayo_mutations (channel, received_at, maayo_id);

CREATE TABLE maayo_replay_clock (
    id                 INTEGER      PRIMARY KEY,
    last_received_at   TIMESTAMP(6) WITH TIME ZONE
);

INSERT INTO maayo_replay_clock (id, last_received_at)
SELECT 1, MAX(received_at) FROM maayo_mutations;
```

The logical schema works across SQL databases, but this DDL uses PostgreSQL-style identity syntax;
adapt identity and timestamp types in host-managed MySQL, SQLite, or H2 migrations. The bundled JPA
adapter translates PostgreSQL/H2 SQLSTATE `23505` and MySQL/MariaDB error `1062` to the typed
duplicate conflict without treating other integrity violations as duplicates.

On an existing deployment, pause writers and log archival while applying the migration.
Add and seed `maayo_replay_clock` as shown above, and keep microsecond precision on both
receipt columns. If you have already archived higher receipts, initialize clock row `1`
with the highest receipt ever issued. Resume writers and archival after all Spring writers
use the new adapter. Keep the clock row during future archival. When Hibernate creates an
empty clock table in development, the first append seeds it from the current log. Existing
cursors keep the same timestamp and mutation-ID format.

A server downgrade requires a compatibility rehearsal using the exact old binary, database
profile and saved client cursors. On the tested Spring Boot 3.4.5 and PostgreSQL 16.16
profile, the published Spring 0.3.3 built-in JPA adapter raised SQLSTATE `42P18` on
HTTP replay before and after cutover, even when the old adapter had read-only database
access. Use forward recovery with the compatible candidate on this profile. Keep writes
and archival paused while you verify replay and the highest receipt before resuming.
[Populated cutover and rollback evidence](https://github.com/elroykanye/maayo/actions/runs/51805833287)

If the migrated database is intact, restart the same compatible binary against it. If
you need a restore, restore into an isolated target and reconcile all accepted IDs and
original durable receipts through the write fence before serving clients. Restoring an
earlier checkpoint can lose acknowledgements and data that replicas already saw. Keep
the replay clock at or above the maximum of its existing value, the highest retained
receipt, the highest archived receipt, and the last issued receipt recorded at the
fence. Preserve the application-owned archive floor and checkpoint separately. If any
of those inputs or the retry policy for archived mutations is unknown, keep writes
paused. Verify ordered continuation from a valid saved cursor and checkpoint recovery
from an unusable cursor before resuming service.

Older writers do not advance the clock. If any ran, reconcile their mutations and
recover affected replicas from a verified checkpoint when their saved cursors may
have skipped rows. Raising the clock protects future writes; it cannot repair those
missed rows.

The exact Spring 0.4.0 candidate passed a synthetic restart on intact PostgreSQL
16.16 and a restore into a separate database from a backup taken with writers
paused. Both recovered the same tied-page replay from a JDBC-derived cursor,
archived checkpoint and replay clock. With the fixture clock set ahead of wall
time, the first reopened hot-channel write landed once, one microsecond above
the archived receipt. After the archive row was seeded, the archive channel
remained write-fenced through restart, restore and reopening the hot channel.
The rehearsal covered an HTTP checkpoint response and tail replay against a
synthetic archive. Qualify the deployment's backup, archive provider, grants
and checkpoint behavior before production recovery.
[Forward recovery evidence](https://github.com/elroykanye/maayo/actions/runs/51807289485/artifacts/17856802710)

The cached-browser rollback test covers switching client binaries against the same
candidate server.

The built-in adapter holds a row lock until its batch commits. A new batch always gets
a receipt later than the last committed batch, even when
the system clock stalls or moves backward. Duplicates keep their stored receipt. This
serializes appends within a database while reads can run concurrently. For manual
`JpaMaayoRepository` wiring, pass the matching `EntityManagerFactory` and JPA
`PlatformTransactionManager` to enable the same behavior. When configuring the persistence
unit manually, include `dev.maayo.spring.replay` in its entity scan.

---

## Testing

Spring CI runs the PostgreSQL replay integration test against a disposable database.
To run it locally, set `MAAYO_TEST_POSTGRES_URL` to an empty test database and provide
`MAAYO_TEST_POSTGRES_USER` and `MAAYO_TEST_POSTGRES_PASSWORD` if needed. The test
creates and drops tables in that database.

```kotlin
@SpringBootTest
@AutoConfigureMockMvc
class SyncTest {
    @Autowired lateinit var mvc: MockMvc
    @Autowired lateinit var mapper: ObjectMapper

    @Test
    fun `push and pull round trip`() {
        val id = "01HTEST0000000000000000001"
        mvc.post("/sync/mutations") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(
                BatchMutationsRequest(listOf(
                    Mutation(id, "org:test", "Student", "stu-1", "CREATE",
                        "{}", "user-1", "device-1", "2026-01-01T00:00:00Z")
                ))
            )
        }.andExpect { status { isOk() } }

        val result = mvc.get("/sync/changes") {
            param("channel", "org:test")
        }.andExpect { status { isOk() } }.andReturn()

        val resp = mapper.readValue(result.response.contentAsString, ChangesResponse::class.java)
        assertTrue(resp.mutations.any { it.id == id })
    }
}
```

Use H2 for fast in-memory tests:

```yaml
# src/test/resources/application.yml
spring:
  datasource:
    url: jdbc:h2:mem:testdb;DB_CLOSE_DELAY=-1
  jpa:
    hibernate.ddl-auto: create-drop
```

---

## Declared conflict policies (`GET /sync/schema`)

Declare each entity type's conflict policy and the starter serves the optional
schema endpoint, so policy-aware clients (`@maayo/client`'s `policyApply`)
merge with the same semantics your appliers enforce:

```yaml
maayo:
  policies:
    Student: LWW
    Identity: FIELD_LWW
    Payment: APPEND_ONLY
    Enrollment: OR_SET
    Grade: MANUAL
```

An empty map serves an empty list — clients treat that as "everything is LWW".
Rejections can also carry a machine-readable `code` (see `RejectedMutation`) so
clients quarantine permanent failures immediately instead of retrying them.
