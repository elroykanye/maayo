package dev.maayo.spring

import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import dev.maayo.spring.api.AcceptedMutation
import dev.maayo.spring.api.BatchMutationsRequest
import dev.maayo.spring.api.BatchMutationsResponse
import dev.maayo.spring.api.Mutation
import jakarta.servlet.Filter
import jakarta.servlet.ServletException
import jakarta.servlet.http.HttpServletResponse
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import org.springframework.http.MediaType
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.jdbc.datasource.DriverManagerDataSource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.post
import org.springframework.test.web.servlet.setup.MockMvcBuilders
import org.springframework.transaction.support.TransactionTemplate
import org.springframework.web.util.ContentCachingResponseWrapper
import java.io.IOException
import java.time.Instant
import java.time.OffsetDateTime
import java.util.UUID

@EnabledIfEnvironmentVariable(named = "MAAYO_TEST_POSTGRES_URL", matches = ".+")
class PostgresBusinessEffectIntegrationTest {
    @Test
    fun `lost response after commit can be retried by a recreated adapter`() = Fixture().use { fixture ->
        fixture.createAccount()
        var lostReceipt: AcceptedMutation? = null
        val firstAdapter = fixture.newAdapter(Filter { request, response, chain ->
            val buffered = ContentCachingResponseWrapper(response as HttpServletResponse)
            chain.doFilter(request, buffered)
            assertEquals(200, buffered.status)
            lostReceipt = fixture.readReceipt(buffered.contentAsByteArray)
            // The controller completed, but the client never gets the buffered response.
            throw IOException("fixture dropped the response after commit")
        })

        val lost = assertThrows(IOException::class.java) { fixture.push(firstAdapter) }
        assertEquals("fixture dropped the response after commit", lost.message)
        val original = checkNotNull(lostReceipt)
        assertEquals(fixture.mutation.id, original.id)
        assertEquals(original.receivedAt, fixture.storedReceipt())
        assertEquals(7, fixture.balance())

        val recreatedAdapter = fixture.newAdapter()
        assertEquals(original, fixture.retry(recreatedAdapter))
        assertEquals(1, fixture.mutationCount())
        assertEquals(7, fixture.balance())
    }

    @Test
    fun `a failed application credit rolls back the mutation receipt`() = Fixture().use { fixture ->
        val failed = assertThrows(ServletException::class.java) { fixture.push(fixture.newAdapter()) }
        assertEquals("fixture account is missing", failed.cause?.message)
        assertEquals(0, fixture.mutationCount())

        fixture.createAccount()
        assertEquals(fixture.mutation.id, fixture.retry(fixture.newAdapter()).id)
        assertEquals(1, fixture.mutationCount())
        assertEquals(7, fixture.balance())
    }

    private class Fixture : AutoCloseable {
        private val schema = "effect_" + UUID.randomUUID().toString().replace("-", "")
        private val mapper = jacksonObjectMapper()
        val mutation = Mutation(
            id = "fixture-credit-1", channel = "org:fixture", entityType = "Account",
            entityId = "account-1", op = "UPDATE", payload = """{"credit":7}""",
            authorIdentityId = "fixture-user", deviceId = "fixture-device",
            clientTs = "2026-12-18T00:00:00Z",
        )

        init {
            val jdbc = JdbcTemplate(newDataSource())
            jdbc.execute("CREATE SCHEMA $schema")
            jdbc.execute("CREATE TABLE $schema.accounts (id text PRIMARY KEY, balance integer NOT NULL)")
            jdbc.execute("""
                CREATE TABLE $schema.mutations (
                    id text PRIMARY KEY,
                    body text NOT NULL,
                    received_at timestamptz NOT NULL DEFAULT clock_timestamp()
                )
            """.trimIndent())
        }

        private fun newDataSource() = DriverManagerDataSource(
            checkNotNull(System.getenv("MAAYO_TEST_POSTGRES_URL")),
            System.getenv("MAAYO_TEST_POSTGRES_USER") ?: "postgres",
            System.getenv("MAAYO_TEST_POSTGRES_PASSWORD") ?: "",
        )

        fun newAdapter(vararg filters: Filter): MockMvc {
            val dataSource = newDataSource()
            val jdbc = JdbcTemplate(dataSource)
            val transaction = TransactionTemplate(DataSourceTransactionManager(dataSource))
            val repository = object : MaayoRepository {
                override fun insertOrRead(mutations: List<Mutation>): List<SavedMutation> =
                    checkNotNull(transaction.execute {
                        mutations.distinctBy { it.id }.map { mutation ->
                            val inserted = jdbc.update("""
                                INSERT INTO $schema.mutations (id, body) VALUES (?, ?)
                                ON CONFLICT (id) DO NOTHING
                            """.trimIndent(), mutation.id, mapper.writeValueAsString(mutation))
                            if (inserted == 1) {
                                val credit = mapper.readTree(mutation.payload).required("credit").asInt()
                                check(jdbc.update(
                                    "UPDATE $schema.accounts SET balance = balance + ? WHERE id = ?",
                                    credit, mutation.entityId,
                                ) == 1) { "fixture account is missing" }
                            }
                            checkNotNull(jdbc.queryForObject(
                                "SELECT body, received_at FROM $schema.mutations WHERE id = ?",
                                { row, _ -> SavedMutation(
                                    mapper.readValue(row.getString("body"), Mutation::class.java),
                                    row.getObject("received_at", OffsetDateTime::class.java).toInstant(),
                                ) },
                                mutation.id,
                            ))
                        }
                    })

                override fun findChanges(channel: String, since: Instant?, limit: Int): List<SavedMutation> =
                    error("write-only application fixture")
            }

            val controller = MaayoAutoConfiguration().maayoMutationController(repository, PermitAllChannelAuthorizer())
            return MockMvcBuilders.standaloneSetup(controller)
                .setMessageConverters(MappingJackson2HttpMessageConverter(mapper))
                .addFilters<org.springframework.test.web.servlet.setup.StandaloneMockMvcBuilder>(*filters)
                .build()
        }

        fun push(adapter: MockMvc) = adapter.post("/sync/mutations") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(BatchMutationsRequest(listOf(mutation)))
        }

        fun readReceipt(content: ByteArray): AcceptedMutation =
            mapper.readValue(content, BatchMutationsResponse::class.java).let {
                assertEquals(emptyList<Any>(), it.rejected)
                it.accepted.single()
            }

        fun retry(adapter: MockMvc): AcceptedMutation =
            readReceipt(push(adapter).andExpect { status { isOk() } }.andReturn().response.contentAsByteArray)

        fun createAccount() {
            JdbcTemplate(newDataSource()).update("INSERT INTO $schema.accounts VALUES (?, 0)", mutation.entityId)
        }

        fun mutationCount(): Int = checkNotNull(JdbcTemplate(newDataSource()).queryForObject(
            "SELECT count(*) FROM $schema.mutations", Int::class.javaObjectType,
        ))

        fun balance(): Int = checkNotNull(JdbcTemplate(newDataSource()).queryForObject(
            "SELECT balance FROM $schema.accounts WHERE id = ?", Int::class.javaObjectType, mutation.entityId,
        ))

        fun storedReceipt(): String = checkNotNull(JdbcTemplate(newDataSource()).queryForObject(
            "SELECT received_at FROM $schema.mutations WHERE id = ?", OffsetDateTime::class.java, mutation.id,
        )).toInstant().toString()

        override fun close() {
            JdbcTemplate(newDataSource()).execute("DROP SCHEMA $schema CASCADE")
        }
    }
}
