package dev.maayo.spring

import com.fasterxml.jackson.databind.ObjectMapper
import dev.maayo.spring.api.BatchMutationsRequest
import dev.maayo.spring.api.BatchMutationsResponse
import dev.maayo.spring.api.ChangesResponse
import dev.maayo.spring.api.Cursor
import dev.maayo.spring.api.Mutation
import dev.maayo.spring.test.TestApplication
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.http.MediaType
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.post
import java.sql.Connection
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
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
class PostgresReadinessIntegrationTest {
    @Autowired lateinit var mvc: MockMvc
    @Autowired lateinit var mapper: ObjectMapper
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var dataSource: DataSource

    @Test
    fun `mixed retry preserves original receipts and resumes a paged catch-up`() {
        assertTrue(jdbc.queryForObject("select version()", String::class.java)!!.startsWith("PostgreSQL "))
        val first = mutation(1)
        val second = mutation(2)
        val third = mutation(3)
        val initial = push(first, second)
        assertEquals(listOf(first.id, second.id), initial.accepted.map { it.id })
        val retry = push(first, second, third)
        assertEquals(listOf(first.id, second.id, third.id), retry.accepted.map { it.id })
        assertEquals(initial.accepted, retry.accepted.take(2))
        assertEquals(3, rowCount(CHANNEL))

        val page = pull()
        assertEquals(listOf(first.id), page.mutations.map { it.id })
        assertTrue(page.hasMore)
        val next = pull(page.cursor)
        assertEquals(listOf(second.id), next.mutations.map { it.id })
        assertTrue(next.hasMore)
        val last = pull(next.cursor)
        assertEquals(listOf(third.id), last.mutations.map { it.id })
        assertFalse(last.hasMore)
        assertTrue(pull(last.cursor).mutations.isEmpty())
    }

    @Test
    fun `concurrent retries converge and replicas catch up through a fixed compound cutoff`() {
        val channel = "org:postgres-readiness"
        val first = mutation(5, channel)
        val tied = mutation(6, channel)
        val raced = mutation(7, channel)
        val later = mutation(8, channel)
        val initial = push(first, tied).accepted
        assertEquals(listOf(first.id, tied.id), initial.map { it.id })
        assertEquals(initial[0].receivedAt, initial[1].receivedAt, "fixture must span a receipt-time tie")

        val cutoff = raceRetries(raced)
        assertEquals(3, rowCount(channel))

        val prefix = pull(channel = channel)
        assertEquals(first, prefix.mutations.single())
        assertEquals(Cursor(first.id, initial[0].receivedAt), prefix.cursor)
        val resumed = Replica(prefix.cursor, prefix.mutations.toMutableList())
        val fresh = Replica()

        assertEquals(later.id, push(later).accepted.single().id)

        catchUp(resumed, channel, cutoff, 2)
        catchUp(fresh, channel, cutoff, 3)
        assertEquals(listOf(first, tied, raced), resumed.mutations)
        assertEquals(fresh.mutations, resumed.mutations)
        assertEquals(fresh.cursor, resumed.cursor)
        assertEquals(listOf(later.id), pull(cutoff, channel).mutations.map { it.id })
    }

    private fun raceRetries(raced: Mutation): Cursor {
        val workers = Executors.newFixedThreadPool(2)
        jdbc.execute("""
            CREATE FUNCTION wait_for_readiness_retry() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF NEW.maayo_id = '${raced.id}' THEN
                    PERFORM pg_advisory_xact_lock(21018);
                END IF;
                RETURN NEW;
            END;
            $$;
        """.trimIndent())
        try {
            jdbc.execute("""
                CREATE TRIGGER wait_for_readiness_retry BEFORE INSERT ON maayo_mutations
                FOR EACH ROW EXECUTE FUNCTION wait_for_readiness_retry()
            """.trimIndent())
            dataSource.connection.use { gate ->
                gate.advisory("SELECT pg_advisory_lock(21018)")
                try {
                    val first = workers.submit<BatchMutationsResponse> { push(raced) }
                    val second = workers.submit<BatchMutationsResponse> { push(raced) }
                    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(8)
                    var secondWaitingForFirst = false
                    while (System.nanoTime() < deadline && !secondWaitingForFirst) {
                        // The first append holds the replay clock while waiting at the trigger.
                        // The competing append must wait for that transaction, not reach the trigger too.
                        secondWaitingForFirst = checkNotNull(jdbc.queryForObject("""
                            WITH first_append AS (
                                SELECT DISTINCT pid FROM pg_locks
                                WHERE locktype = 'advisory' AND classid = 0 AND objid = 21018
                                  AND objsubid = 1 AND NOT granted AND database = (
                                      SELECT oid FROM pg_database WHERE datname = current_database()
                                  )
                            )
                            SELECT (SELECT count(*) FROM first_append) = 1 AND EXISTS (
                                SELECT 1 FROM pg_stat_activity AS waiting
                                JOIN first_append ON first_append.pid = ANY(pg_blocking_pids(waiting.pid))
                                WHERE waiting.datname = current_database() AND waiting.wait_event_type = 'Lock'
                            )
                        """.trimIndent(), Boolean::class.javaObjectType))
                        if (!secondWaitingForFirst) Thread.sleep(25)
                    }
                    assertTrue(secondWaitingForFirst, "the competing append must wait behind the blocked writer")
                    gate.advisory("SELECT pg_advisory_unlock(21018)")
                    val winner = first.get(10, TimeUnit.SECONDS).accepted.single()
                    assertEquals(raced.id, winner.id)
                    assertEquals(winner, second.get(10, TimeUnit.SECONDS).accepted.single())
                    assertEquals(1, jdbc.queryForObject(
                        "SELECT count(*) FROM maayo_mutations WHERE maayo_id = ?",
                        Int::class.javaObjectType, raced.id,
                    ) ?: 0)
                    return Cursor(winner.id, winner.receivedAt)
                } finally {
                    gate.advisory("SELECT pg_advisory_unlock_all()")
                }
            }
        } finally {
            workers.shutdownNow()
            workers.awaitTermination(10, TimeUnit.SECONDS)
            jdbc.execute("DROP TRIGGER IF EXISTS wait_for_readiness_retry ON maayo_mutations")
            jdbc.execute("DROP FUNCTION wait_for_readiness_retry()")
        }
    }

    private fun Connection.advisory(sql: String) {
        createStatement().use { it.executeQuery(sql).close() }
    }

    private data class Replica(
        var cursor: Cursor? = null,
        val mutations: MutableList<Mutation> = mutableListOf(),
    )

    private fun catchUp(replica: Replica, channel: String, cutoff: Cursor, pages: Int) {
        repeat(pages) {
            val page = pull(replica.cursor, channel)
            assertTrue(page.hasMore, "a post-cutoff mutation remains in the log")
            replica.mutations.add(page.mutations.single())
            replica.cursor = page.cursor
        }
        assertEquals(cutoff, replica.cursor)
    }

    private fun rowCount(channel: String): Int = checkNotNull(jdbc.queryForObject(
        "SELECT count(*) FROM maayo_mutations WHERE channel = ?", Int::class.javaObjectType, channel,
    ))

    private fun push(vararg rows: Mutation): BatchMutationsResponse {
        val result = mvc.post("/sync/mutations") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(BatchMutationsRequest(rows.toList()))
        }.andExpect { status { isOk() } }.andReturn()
        return mapper.readValue(result.response.contentAsByteArray, BatchMutationsResponse::class.java)
            .also { assertTrue(it.rejected.isEmpty()) }
    }

    private fun pull(cursor: Cursor? = null, channel: String = CHANNEL): ChangesResponse {
        val result = mvc.get("/sync/changes") {
            param("channel", channel)
            param("limit", "1")
            cursor?.lastMutationId?.let { param("lastMutationId", it) }
            cursor?.lastReceivedAt?.let { param("since", it) }
        }.andExpect { status { isOk() } }.andReturn()
        return mapper.readValue(result.response.contentAsByteArray, ChangesResponse::class.java)
    }

    private fun mutation(index: Int, channel: String = CHANNEL) = Mutation(
        id = "01HTEST000000000000000010$index", channel = channel,
        entityType = "Student", entityId = "synthetic-$index", op = "CREATE",
        payload = "{}", authorIdentityId = "fixture-user", deviceId = "fixture-device",
        clientTs = "2026-12-18T00:00:00Z",
    )

    companion object { private const val CHANNEL = "org:dec18-acceptance" }
}
