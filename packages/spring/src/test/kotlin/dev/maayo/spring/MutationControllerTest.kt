package dev.maayo.spring

import com.fasterxml.jackson.databind.node.ObjectNode
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import dev.maayo.spring.api.BatchMutationsRequest
import dev.maayo.spring.api.Mutation
import dev.maayo.spring.api.MutationController
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test
import org.springframework.http.MediaType
import org.springframework.test.web.servlet.post
import org.springframework.test.web.servlet.setup.MockMvcBuilders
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

    @Test
    fun `rejects a non-entity payload and commits the valid row from the same batch over HTTP`() {
        val saved = mutableListOf<Mutation>()
        val mvc = MockMvcBuilders.standaloneSetup(MutationController(
            recordingRepository(saved), PermitAllChannelAuthorizer(),
        )).build()
        val invalid = mutation("01HTEST0000000000000000060").copy(payload = "[]")
        val invalidDate = mutation("01HTEST0000000000000000061").copy(clientTs = "2026-02-30T00:00:00Z")
        val tooLong = mutation("01HTEST0000000000000000065").copy(entityId = "x".repeat(256))
        val valid = mutation("01HTEST0000000000000000062")
        val deletion = mutation("01HTEST0000000000000000063").copy(op = "DELETE", payload = "")
        val mapper = jacksonObjectMapper()

        mvc.post("/sync/mutations") {
            contentType = MediaType.APPLICATION_JSON
            val legacyDelete = mapper.valueToTree<ObjectNode>(deletion).apply { remove(listOf("parentIds", "payload")) }
            content = mapper.writeValueAsString(mapOf("mutations" to listOf(invalid, invalidDate, tooLong, valid, legacyDelete)))
        }.andExpect {
            status { isOk() }
            jsonPath("$.accepted.length()") { value(2) }
            jsonPath("$.accepted[0].id") { value(valid.id) }
            jsonPath("$.rejected[0].id") { value(invalid.id) }
            jsonPath("$.rejected[0].code") { value("invalid_payload") }
            jsonPath("$.rejected[1].id") { value(invalidDate.id) }
            jsonPath("$.rejected[1].code") { value("invalid_mutation") }
            jsonPath("$.rejected[2].id") { value(tooLong.id) }
            jsonPath("$.rejected[2].code") { value("invalid_mutation") }
        }
        assertEquals(listOf(valid, deletion.copy(payload = "{}")), saved)

        mvc.post("/sync/mutations") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("mutations" to listOf(
                mutation("01HTEST0000000000000000064"),
                mapOf("channel" to "org:test"),
            )))
        }.andExpect { status { isBadRequest() } }
        assertEquals(listOf(valid, deletion.copy(payload = "{}")), saved)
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
