package dev.maayo.spring

import dev.maayo.spring.api.BatchMutationsRequest
import dev.maayo.spring.api.Mutation
import dev.maayo.spring.api.MutationController
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test
import java.security.Principal
import java.time.Instant

class MutationControllerTest {
    @Test
    fun `authenticated writer can record a mutation under their own identity`() {
        val row = mutation("01HTEST0000000000000000020")
        val repository = recordingRepository(mutableListOf())
        val controller = MutationController(repository, PermitAllChannelAuthorizer())
        val response = controller.push(BatchMutationsRequest(listOf(row)), Principal { "user-1" })
        assertEquals(listOf(row.id), response.accepted.map { it.id })
        assertEquals(0, response.rejected.size)
    }

    @Test
    fun `authorized channel write requires a resolved domain identity`() {
        val saved = mutableListOf<Mutation>()
        val authorizer = object : ChannelAuthorizer {
            override fun canPush(principal: Principal?, channel: String) = true
            override fun canPull(principal: Principal?, channel: String) = true
            override fun resolveAuthorIdentityId(principal: Principal?, channel: String): String? = null
        }
        val controller = MutationController(recordingRepository(saved), authorizer)
        val row = mutation("01HTEST0000000000000000019")
        val response = controller.push(BatchMutationsRequest(listOf(row)), Principal { "user-1" })
        assertEquals(0, response.accepted.size)
        assertEquals("author_mismatch", response.rejected.single().code)
        assertEquals(0, saved.size)
    }

    private fun recordingRepository(saved: MutableList<Mutation>) = object : MaayoRepository {
        override fun existsById(id: String) = saved.any { it.id == id }
        override fun saveAll(mutations: List<Mutation>): List<SavedMutation> {
            saved += mutations
            return mutations.map { SavedMutation(it, Instant.EPOCH) }
        }
        override fun findChanges(channel: String, since: Instant?, limit: Int) = emptyList<SavedMutation>()
    }

    @Test
    fun `concurrent duplicate recovery still saves unrelated rows`() {
        val raced = mutation("01HTEST0000000000000000021")
        val unrelated = mutation("01HTEST0000000000000000022")
        val repository = RacingRepository(raced.id)
        val controller = MutationController(repository, PermitAllChannelAuthorizer())

        val response = controller.push(BatchMutationsRequest(listOf(raced, unrelated)), null)

        assertEquals(setOf(raced.id, unrelated.id), response.accepted.map { it.id }.toSet())
        assertEquals(listOf(unrelated.id), repository.retryIds)
    }

    @Test
    fun `repeated duplicate races still save unrelated rows`() {
        val first = mutation("01HTEST0000000000000000031")
        val second = mutation("01HTEST0000000000000000032")
        val unrelated = mutation("01HTEST0000000000000000033")
        val persisted = mutableSetOf<String>()
        val saveBatches = mutableListOf<List<String>>()
        val repository = object : MaayoRepository {
            override fun existsById(id: String) = id in persisted
            override fun saveAll(mutations: List<Mutation>): List<SavedMutation> {
                saveBatches += mutations.map { it.id }
                when (saveBatches.size) {
                    1 -> {
                        persisted += first.id
                        throw DuplicateMutationException()
                    }
                    2 -> {
                        persisted += second.id
                        throw DuplicateMutationException()
                    }
                }
                persisted += mutations.map { it.id }
                return mutations.map { SavedMutation(it, Instant.parse("2026-09-02T00:00:00Z")) }
            }
            override fun findChanges(channel: String, since: Instant?, limit: Int) = emptyList<SavedMutation>()
        }
        val controller = MutationController(repository, PermitAllChannelAuthorizer())

        val response = controller.push(BatchMutationsRequest(listOf(first, second, unrelated)), null)

        assertEquals(
            listOf(
                listOf(first.id, second.id, unrelated.id),
                listOf(second.id, unrelated.id),
                listOf(unrelated.id),
            ),
            saveBatches,
        )
        assertEquals(setOf(first.id, second.id, unrelated.id), response.accepted.map { it.id }.toSet())
    }

    @Test
    fun `unrelated persistence failure remains visible`() {
        val failure = IllegalStateException("database offline")
        val repository = object : MaayoRepository {
            override fun existsById(id: String) = false
            override fun saveAll(mutations: List<Mutation>): List<SavedMutation> = throw failure
            override fun findChanges(channel: String, since: Instant?, limit: Int) = emptyList<SavedMutation>()
        }
        val controller = MutationController(repository, PermitAllChannelAuthorizer())

        val thrown = assertThrows(IllegalStateException::class.java) {
            controller.push(BatchMutationsRequest(listOf(mutation("01HTEST0000000000000000023"))), null)
        }

        assertEquals(failure, thrown)
    }

    @Test
    fun `unrelated failure remains visible when a coincidental id appears concurrently`() {
        val raced = mutation("01HTEST0000000000000000024")
        val unrelated = mutation("01HTEST0000000000000000025")
        val failure = IllegalStateException("database offline")
        val persisted = mutableSetOf<String>()
        var saveCalls = 0
        val repository = object : MaayoRepository {
            override fun existsById(id: String) = id in persisted
            override fun saveAll(mutations: List<Mutation>): List<SavedMutation> {
                saveCalls++
                if (saveCalls == 1) {
                    persisted += raced.id
                    throw failure
                }
                persisted += mutations.map { it.id }
                return mutations.map { SavedMutation(it, Instant.parse("2026-09-02T00:00:00Z")) }
            }
            override fun findChanges(channel: String, since: Instant?, limit: Int) = emptyList<SavedMutation>()
        }
        val controller = MutationController(repository, PermitAllChannelAuthorizer())

        val thrown = assertThrows(IllegalStateException::class.java) {
            controller.push(BatchMutationsRequest(listOf(raced, unrelated)), null)
        }

        assertEquals(failure, thrown)
        assertEquals(1, saveCalls)
        assertEquals(false, unrelated.id in persisted)
    }

    @Test
    fun `conflicting duplicate ids use one coherent first-entry outcome`() {
        val saved = mutableListOf<Mutation>()
        val repository = object : MaayoRepository {
            override fun existsById(id: String) = false
            override fun saveAll(mutations: List<Mutation>): List<SavedMutation> {
                saved += mutations
                return mutations.map { SavedMutation(it, Instant.parse("2026-08-30T12:00:00Z")) }
            }
            override fun findChanges(channel: String, since: Instant?, limit: Int) = emptyList<SavedMutation>()
        }
        val authorizer = object : ChannelAuthorizer {
            override fun canPush(principal: java.security.Principal?, channel: String) = channel != "forbidden"
            override fun canPull(principal: java.security.Principal?, channel: String) = true
        }
        val controller = MutationController(repository, authorizer)
        val deniedId = "01HTEST0000000000000000050"
        val reservedId = "01HTEST0000000000000000051"

        val response = controller.push(BatchMutationsRequest(listOf(
            mutation(deniedId, channel = "forbidden"),
            mutation(deniedId, channel = "allowed"),
            mutation(reservedId, channel = "allowed", authorIdentityId = "system"),
            mutation(reservedId, channel = "allowed"),
        )), null)

        assertEquals(emptyList<String>(), response.accepted.map { it.id })
        assertEquals(listOf(deniedId, reservedId), response.rejected.map { it.id })
        assertEquals(emptyList<Mutation>(), saved)
    }

    private fun mutation(
        id: String,
        channel: String = "org:test",
        authorIdentityId: String = "user-1",
    ) = Mutation(
        id = id,
        channel = channel,
        entityType = "Student",
        entityId = "student-$id",
        op = "CREATE",
        payload = "{}",
        authorIdentityId = authorIdentityId,
        deviceId = "device-1",
        clientTs = "2026-01-01T00:00:00Z",
    )

    private class RacingRepository(private val racedId: String) : MaayoRepository {
        private val persisted = mutableSetOf<String>()
        private var saveCalls = 0
        var retryIds: List<String> = emptyList()
            private set

        override fun existsById(id: String) = id in persisted

        override fun saveAll(mutations: List<Mutation>): List<SavedMutation> {
            saveCalls++
            if (saveCalls == 1) {
                persisted += racedId
                throw DuplicateMutationException()
            }
            retryIds = mutations.map { it.id }
            persisted += retryIds
            return mutations.map { SavedMutation(it, Instant.parse("2026-08-30T12:00:00Z")) }
        }

        override fun findChanges(channel: String, since: Instant?, limit: Int) = emptyList<SavedMutation>()
    }
}
