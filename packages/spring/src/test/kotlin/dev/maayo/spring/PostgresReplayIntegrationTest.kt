package dev.maayo.spring

import com.fasterxml.jackson.databind.ObjectMapper
import dev.maayo.spring.api.ChangesResponse
import dev.maayo.spring.api.Cursor
import dev.maayo.spring.api.Mutation
import dev.maayo.spring.test.TestApplication
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import javax.sql.DataSource

@EnabledIfEnvironmentVariable(named = "MAAYO_TEST_POSTGRES_URL", matches = ".+")
@SpringBootTest(
    classes = [TestApplication::class],
    properties = [
        "spring.datasource.url=\${MAAYO_TEST_POSTGRES_URL}",
        "spring.datasource.username=\${MAAYO_TEST_POSTGRES_USER:postgres}",
        "spring.datasource.password=\${MAAYO_TEST_POSTGRES_PASSWORD:}",
        "spring.datasource.driver-class-name=org.postgresql.Driver",
        "spring.jpa.properties.hibernate.dialect=org.hibernate.dialect.PostgreSQLDialect",
    ],
)
@AutoConfigureMockMvc
class PostgresReplayIntegrationTest {
    @Autowired lateinit var mvc: MockMvc
    @Autowired lateinit var mapper: ObjectMapper
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var dataSource: DataSource
    @Autowired lateinit var repository: MaayoRepository

    @Test
    fun `initial and compound replay work across overlapping Postgres commits`() {
        val firstId = "01HTEST0000000000000000190"
        val secondId = "01HTEST0000000000000000191"
        val channel = "org:postgres-replay"
        val function = """
            CREATE FUNCTION pause_replay_insert() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF NEW.maayo_id = '$firstId' THEN
                    PERFORM pg_advisory_xact_lock(21001);
                END IF;
                RETURN NEW;
            END;
            $$;
        """.trimIndent()
        jdbc.execute(function)
        jdbc.execute("CREATE TRIGGER pause_replay_insert BEFORE INSERT ON maayo_mutations FOR EACH ROW EXECUTE FUNCTION pause_replay_insert()")
        val pool = Executors.newFixedThreadPool(2)
        dataSource.connection.use { lock ->
            fun advisory(sql: String) = lock.createStatement().use { it.executeQuery(sql).close() }
            advisory("SELECT pg_advisory_lock(21001)")
            try {
                val first = pool.submit<List<SavedMutation>> { repository.insertOrRead(listOf(mutation(firstId, channel))) }
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(8)
                var firstWaiting = false
                while (System.nanoTime() < deadline && !firstWaiting) {
                    firstWaiting = jdbc.queryForObject(
                        "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = 21001)",
                        Boolean::class.java,
                    ) == true
                    if (!firstWaiting) Thread.sleep(50)
                }
                assertTrue(firstWaiting, "first transaction reached the insert")
                val second = pool.submit<List<SavedMutation>> { repository.insertOrRead(listOf(mutation(secondId, channel))) }
                try {
                    second.get(2, TimeUnit.SECONDS)
                } catch (_: TimeoutException) {
                    // Try reading while the first transaction still holds the append lock.
                }
                val prefix = pull(channel)

                advisory("SELECT pg_advisory_unlock(21001)")
                val firstReceipt = first.get(10, TimeUnit.SECONDS).single().receivedAt
                val secondReceipt = second.get(10, TimeUnit.SECONDS).single().receivedAt
                val suffix = pull(channel, prefix.cursor.takeIf { it.lastMutationId != null })
                assertEquals(listOf(firstId, secondId), (prefix.mutations + suffix.mutations).map { it.id })
                assertTrue(firstReceipt < secondReceipt)
                val continued = pull(channel, Cursor(firstId, firstReceipt.toString()))
                assertEquals(listOf(secondId), continued.mutations.map { it.id })
                assertEquals(firstReceipt, repository.insertOrRead(listOf(mutation(firstId, channel))).single().receivedAt)
            } finally {
                advisory("SELECT pg_advisory_unlock(21001)")
                pool.shutdownNow()
                pool.awaitTermination(10, TimeUnit.SECONDS)
                jdbc.execute("DROP TRIGGER pause_replay_insert ON maayo_mutations")
                jdbc.execute("DROP FUNCTION pause_replay_insert")
            }
        }
    }

    private fun pull(channel: String, cursor: Cursor? = null): ChangesResponse {
        val result = mvc.get("/sync/changes") {
            param("channel", channel)
            cursor?.lastMutationId?.let { param("lastMutationId", it) }
            cursor?.lastReceivedAt?.let { param("since", it) }
        }.andExpect { status { isOk() } }.andReturn()
        return mapper.readValue(result.response.contentAsByteArray, ChangesResponse::class.java)
    }

    private fun mutation(id: String, channel: String) = Mutation(
        id = id, channel = channel, entityType = "Student", entityId = "student-$id",
        op = "CREATE", payload = "{}", authorIdentityId = "user-1", deviceId = "device-1",
        clientTs = "2026-08-30T12:00:00Z",
    )
}
