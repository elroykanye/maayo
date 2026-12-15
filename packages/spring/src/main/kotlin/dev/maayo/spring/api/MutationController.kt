package dev.maayo.spring.api

import com.fasterxml.jackson.databind.JsonNode
import dev.maayo.spring.ChannelAuthorizer
import dev.maayo.spring.MaayoRepository
import dev.maayo.spring.PermitAllChannelAuthorizer
import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import org.springframework.web.server.ResponseStatusException
import java.security.Principal

@RestController
@RequestMapping("/sync")
class MutationController(
    private val repository: MaayoRepository,
    private val authorizer: ChannelAuthorizer,
) {
    fun push(request: BatchMutationsRequest, principal: Principal?): BatchMutationsResponse =
        push(MutationValidation.mapper.valueToTree<JsonNode>(request), principal)

    @PostMapping("/mutations")
    fun push(
        @RequestBody request: JsonNode,
        principal: Principal?,
    ): BatchMutationsResponse {
        val rows = MutationValidation.readBatch(request)
            ?: throw ResponseStatusException(HttpStatus.BAD_REQUEST, "mutations must be an array of rows with string IDs")
        val accepted = mutableListOf<AcceptedMutation>()
        val rejected = mutableListOf<RejectedMutation>()

        val toSave = mutableListOf<Mutation>()
        val seenIds = mutableSetOf<String>()

        for (row in rows) {
            if (!seenIds.add(row.get("id").textValue())) continue
            val invalid = MutationValidation.rejection(row)
            if (invalid != null) {
                rejected += invalid
                continue
            }
            val mutation = MutationValidation.toMutation(row)

            when {
                mutation.authorIdentityId == SYSTEM_AUTHOR ->
                    rejected += RejectedMutation(
                        mutation.id,
                        "reserved author identity",
                        "reserved_author",
                    )

                !authorizer.canPush(principal, mutation.channel) ->
                    rejected += RejectedMutation(mutation.id, "unauthorized for channel ${mutation.channel}")

                !matchesAuthor(principal, mutation) ->
                    rejected += RejectedMutation(mutation.id, "author does not match authenticated identity", "author_mismatch")

                else -> toSave += mutation
            }
        }

        if (toSave.isNotEmpty()) {
            val requested = toSave.associateBy { it.id }
            for ((mutation, receivedAt) in repository.insertOrRead(toSave)) {
                val original = requested[mutation.id] ?: continue
                if (mutation.channel != original.channel || mutation.authorIdentityId != original.authorIdentityId) {
                    rejected += RejectedMutation(mutation.id, "mutation ID already in use", "mutation_id_conflict")
                } else {
                    accepted += AcceptedMutation(mutation.id, receivedAt.toString())
                }
            }
        }

        return BatchMutationsResponse(accepted = accepted, rejected = rejected)
    }

    private fun matchesAuthor(principal: Principal?, mutation: Mutation): Boolean {
        if (principal == null && authorizer is PermitAllChannelAuthorizer) return true
        val author = authorizer.resolveAuthorIdentityId(principal, mutation.channel)
        return !author.isNullOrBlank() && author == mutation.authorIdentityId
    }

    private companion object {
        const val SYSTEM_AUTHOR = "system"
    }
}
