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
        override fun insertOrRead(mutations: List<Mutation>): List<SavedMutation> {
            saved += mutations
            return mutations.map { SavedMutation(it, Instant.EPOCH) }
        }
        override fun findChanges(channel: String, since: Instant?, limit: Int) = emptyList<SavedMutation>()
    }

    @Test
    fun `unrelated persistence failure remains visible`() {
        val failure = IllegalStateException("database offline")
        val repository = object : MaayoRepository {
            override fun insertOrRead(mutations: List<Mutation>): List<SavedMutation> = throw failure
            override fun findChanges(channel: String, since: Instant?, limit: Int) = emptyList<SavedMutation>()
        }
        val controller = MutationController(repository, PermitAllChannelAuthorizer())

        val thrown = assertThrows(IllegalStateException::class.java) {
            controller.push(BatchMutationsRequest(listOf(mutation("01HTEST0000000000000000023"))), null)
        }

        assertEquals(failure, thrown)
    }

    @Test
    fun `conflicting duplicate ids use one coherent first-entry outcome`() {
        val saved = mutableListOf<Mutation>()
        val repository = object : MaayoRepository {
            override fun insertOrRead(mutations: List<Mutation>): List<SavedMutation> {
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
}
