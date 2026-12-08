package dev.maayo.spring.jpa

import com.fasterxml.jackson.core.type.TypeReference
import com.fasterxml.jackson.databind.ObjectMapper
import dev.maayo.spring.MaayoRepository
import dev.maayo.spring.DuplicateMutationException
import dev.maayo.spring.SavedMutation
import dev.maayo.spring.api.Mutation
import java.time.Instant
import java.sql.SQLException

class JpaMaayoRepository(
    private val jpa: MaayoMutationJpaRepository,
    private val mapper: ObjectMapper,
) : MaayoRepository {

    override fun insertOrRead(mutations: List<Mutation>): List<SavedMutation> {
        val requested = mutations.distinctBy { it.id }
        var remaining = requested
        val stored = mutableMapOf<String, MaayoMutationRecord>()
        while (remaining.isNotEmpty()) {
            val ids = remaining.map { it.id }
            try {
                insertAll(remaining)
            } catch (error: DuplicateMutationException) {
                val winners = jpa.findAllByMaayoIdIn(ids)
                if (winners.isEmpty()) throw error
                winners.associateByTo(stored) { it.maayoId }
                remaining = remaining.filterNot { stored.containsKey(it.id) }
                continue
            }
            // Read database-normalized timestamps so a first acknowledgement
            // has the same precision as all subsequent acknowledgements.
            jpa.findAllByMaayoIdIn(ids).associateByTo(stored) { it.maayoId }
            break
        }
        return requested.map { stored.getValue(it.id).toSaved() }
    }

    private fun insertAll(mutations: List<Mutation>) {
        val now = Instant.now()
        // Acquire uniqueness locks in the same order for overlapping batches.
        val records = mutations.sortedBy { it.id }.map { m ->
            MaayoMutationRecord(
                maayoId = m.id,
                channel = m.channel,
                entityType = m.entityType,
                entityId = m.entityId,
                op = m.op,
                payload = m.payload,
                authorIdentityId = m.authorIdentityId,
                deviceId = m.deviceId,
                clientTs = runCatching { Instant.parse(m.clientTs) }.getOrElse { now },
                parentIds = mapper.writeValueAsString(m.parentIds),
                receivedAt = now,
            )
        }
        try {
            jpa.saveAllAndFlush(records)
        } catch (error: RuntimeException) {
            if (error.hasDuplicateSqlState()) {
                throw DuplicateMutationException(cause = error)
            }
            throw error
        }
    }

    override fun findChanges(channel: String, since: Instant?, limit: Int): List<SavedMutation> =
        findChanges(channel, since, null, limit)

    override fun findChanges(
        channel: String,
        since: Instant?,
        lastMutationId: String?,
        limit: Int,
    ): List<SavedMutation> =
        jpa.findByChannelAndCursor(
            channel,
            descendantPattern(channel),
            since,
            lastMutationId,
            limit,
        ).map { it.toSaved() }

    private fun descendantPattern(channel: String): String = buildString {
        channel.forEach { character ->
            when (character) {
                '!', '%', '_' -> append('!')
            }
            append(character)
        }
        append("/%")
    }

    private fun Throwable.hasDuplicateSqlState(): Boolean {
        var current: Throwable? = this
        while (current != null) {
            if (current is SQLException && current.isDuplicateKey()) return true
            current = current.cause
        }
        return false
    }

    private fun SQLException.isDuplicateKey(): Boolean =
        sqlState == "23505" || (sqlState == "23000" && errorCode == 1062)

    private val listType = object : TypeReference<List<String>>() {}

    private fun MaayoMutationRecord.toSaved() = SavedMutation(
        mutation = Mutation(
            id = maayoId,
            channel = channel,
            entityType = entityType,
            entityId = entityId,
            op = op,
            payload = payload,
            authorIdentityId = authorIdentityId,
            deviceId = deviceId,
            clientTs = clientTs.toString(),
            parentIds = runCatching { mapper.readValue(parentIds, listType) }.getOrElse { emptyList() },
        ),
        receivedAt = receivedAt,
    )
}
