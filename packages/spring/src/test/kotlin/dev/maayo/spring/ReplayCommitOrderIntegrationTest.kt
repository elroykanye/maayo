package dev.maayo.spring

import com.fasterxml.jackson.databind.ObjectMapper
import dev.maayo.spring.api.ChangesResponse
import dev.maayo.spring.api.Cursor
import dev.maayo.spring.api.Mutation
import dev.maayo.spring.jpa.MaayoMutationJpaRepository
import dev.maayo.spring.jpa.MaayoMutationRecord
import dev.maayo.spring.test.TestApplication
import jakarta.persistence.EntityManagerFactory
import org.h2.api.Trigger
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.orm.jpa.EntityManagerHolder
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.transaction.support.TransactionSynchronizationManager
import java.sql.Connection
import java.time.Instant
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

@SpringBootTest(
    classes = [TestApplication::class],
    properties = ["spring.datasource.url=jdbc:h2:mem:maayo_commit_order;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1"],
)
@AutoConfigureMockMvc
class ReplayCommitOrderIntegrationTest {
    @Autowired lateinit var mvc: MockMvc
    @Autowired lateinit var mapper: ObjectMapper
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var repository: MaayoRepository
    @Autowired lateinit var jpa: MaayoMutationJpaRepository
    @Autowired lateinit var entityManagerFactory: EntityManagerFactory

    @BeforeEach
    fun resetLog() {
        jpa.deleteAllInBatch()
        jdbc.update("DELETE FROM maayo_replay_clock")
    }

    @ParameterizedTest
    @ValueSource(booleans = [false, true])
    fun `a replay cursor cannot skip a mutation still committing`(seeded: Boolean) {
        if (seeded) {
            repository.insertOrRead(listOf(mutation("01HTEST0000000000000000189").copy(channel = "org:seed")))
        }
        PauseFirstInsert.entered = CountDownLatch(1)
        PauseFirstInsert.release = CountDownLatch(1)
        val triggerName = PauseFirstInsert::class.java.name
        jdbc.execute("CREATE TRIGGER pause_first_replay_insert BEFORE INSERT ON maayo_mutations FOR EACH ROW CALL \"$triggerName\"")
        val pool = Executors.newFixedThreadPool(2)
        try {
            val first = pool.submit { repository.insertOrRead(listOf(mutation(FIRST_ID))) }
            assertTrue(PauseFirstInsert.entered.await(5, TimeUnit.SECONDS))
            val second = pool.submit { repository.insertOrRead(listOf(mutation(SECOND_ID))) }

            // If writes are fenced, the second transaction must wait for the first.
            // If they are not, try to read the later committed row as a client would.
            try {
                second.get(2, TimeUnit.SECONDS)
            } catch (_: TimeoutException) {
                // Keep the earlier insert paused while reading the current committed prefix.
            }
            val prefix = pull()

            PauseFirstInsert.release.countDown()
            first.get(10, TimeUnit.SECONDS)
            second.get(10, TimeUnit.SECONDS)
            val suffix = pull(prefix.cursor.takeIf { it.lastMutationId != null })
            assertEquals(listOf(FIRST_ID, SECOND_ID), (prefix.mutations + suffix.mutations).map { it.id })
        } finally {
            PauseFirstInsert.release.countDown()
            pool.shutdownNow()
            pool.awaitTermination(10, TimeUnit.SECONDS)
            jdbc.execute("DROP TRIGGER pause_first_replay_insert")
        }
    }

    @Test
    fun `the append clock starts after legacy receipts and survives archiving the log`() {
        val legacyReceipt = seedLegacyReceipt()
        val firstOrdered = repository.insertOrRead(listOf(mutation(SECOND_ID))).single()
        assertTrue(firstOrdered.receivedAt > legacyReceipt)
        assertEquals(firstOrdered.receivedAt, repository.insertOrRead(listOf(firstOrdered.mutation)).single().receivedAt)

        jpa.deleteAllInBatch()
        val next = repository.insertOrRead(listOf(mutation("01HTEST0000000000000000192"))).single()
        assertTrue(next.receivedAt > firstOrdered.receivedAt)
        assertEquals(listOf(next.mutation.id), pull(Cursor(firstOrdered.mutation.id, firstOrdered.receivedAt.toString()))
            .mutations.map { it.id })
    }

    @Test
    fun `a request-bound persistence context sees the receipt another writer committed`() {
        seedLegacyReceipt()
        val em = entityManagerFactory.createEntityManager()
        val otherWriter = Executors.newSingleThreadExecutor()
        TransactionSynchronizationManager.bindResource(entityManagerFactory, EntityManagerHolder(em))
        try {
            val first = repository.insertOrRead(listOf(mutation(SECOND_ID))).single()
            val other = otherWriter.submit<SavedMutation> {
                repository.insertOrRead(listOf(mutation("01HTEST0000000000000000192"))).single()
            }.get(10, TimeUnit.SECONDS)
            val last = repository.insertOrRead(listOf(mutation("01HTEST0000000000000000193"))).single()

            assertTrue(first.receivedAt < other.receivedAt)
            assertTrue(other.receivedAt < last.receivedAt)
        } finally {
            TransactionSynchronizationManager.unbindResource(entityManagerFactory)
            em.close()
            otherWriter.shutdownNow()
        }
    }

    private fun seedLegacyReceipt(): Instant {
        val legacy = mutation(FIRST_ID)
        val future = Instant.now().plusSeconds(300)
        jpa.saveAllAndFlush(listOf(MaayoMutationRecord(
            maayoId = legacy.id, channel = legacy.channel, entityType = legacy.entityType,
            entityId = legacy.entityId, op = legacy.op, payload = legacy.payload,
            authorIdentityId = legacy.authorIdentityId, deviceId = legacy.deviceId,
            clientTs = Instant.parse(legacy.clientTs), receivedAt = future,
        )))
        return jpa.findAllByMaayoIdIn(listOf(legacy.id)).single().receivedAt
    }

    private fun pull(cursor: Cursor? = null): ChangesResponse {
        val result = mvc.get("/sync/changes") {
            param("channel", CHANNEL)
            cursor?.lastMutationId?.let { param("lastMutationId", it) }
            cursor?.lastReceivedAt?.let { param("since", it) }
        }.andExpect { status { isOk() } }.andReturn()
        return mapper.readValue(result.response.contentAsByteArray, ChangesResponse::class.java)
    }

    private fun mutation(id: String) = Mutation(
        id = id,
        channel = CHANNEL,
        entityType = "Student",
        entityId = "student-$id",
        op = "CREATE",
        payload = "{}",
        authorIdentityId = "user-1",
        deviceId = "device-1",
        clientTs = "2026-08-30T12:00:00Z",
        parentIds = emptyList(),
    )

    class PauseFirstInsert : Trigger {
        override fun fire(connection: Connection, oldRow: Array<out Any?>?, newRow: Array<out Any?>?) {
            if (newRow?.contains(FIRST_ID) == true) {
                entered.countDown()
                check(release.await(15, TimeUnit.SECONDS)) { "Test did not release the paused insert" }
            }
        }

        companion object {
            lateinit var entered: CountDownLatch
            lateinit var release: CountDownLatch
        }
    }

    private companion object {
        const val CHANNEL = "org:replay-commit-order"
        const val FIRST_ID = "01HTEST0000000000000000190"
        const val SECOND_ID = "01HTEST0000000000000000191"
    }
}

@SpringBootTest(
    classes = [TestApplication::class, CustomJpaRepositoryWiringIntegrationTest.CustomRepositoryConfiguration::class],
    properties = ["spring.datasource.url=jdbc:h2:mem:maayo_custom_jpa;DB_CLOSE_DELAY=-1"],
)
class CustomJpaRepositoryWiringIntegrationTest {
    @Autowired lateinit var entityManagerFactory: EntityManagerFactory
    @Autowired lateinit var repository: MaayoRepository

    @Test
    fun `a custom repository does not require the built-in replay clock table`() {
        val entities = entityManagerFactory.metamodel.entities.map { it.name }
        assertTrue("MaayoMutationRecord" in entities)
        assertFalse("MaayoReplayClock" in entities)
        assertEquals(emptyList<SavedMutation>(), repository.insertOrRead(emptyList()))
    }

    @TestConfiguration(proxyBeanMethods = false)
    class CustomRepositoryConfiguration {
        @Bean
        fun customMaayoRepository(): MaayoRepository = object : MaayoRepository {
            override fun insertOrRead(mutations: List<Mutation>): List<SavedMutation> = emptyList()

            override fun findChanges(channel: String, since: Instant?, limit: Int): List<SavedMutation> = emptyList()
        }
    }
}
