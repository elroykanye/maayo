package dev.maayo.spring.jpa

import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.query.Param
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import java.time.Instant

interface MaayoMutationJpaRepository : JpaRepository<MaayoMutationRecord, Long> {

    fun existsByMaayoId(maayoId: String): Boolean

    // A losing insert must roll back before looking up the committed winner,
    // even when the caller has an outer transaction.
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    override fun <S : MaayoMutationRecord> saveAllAndFlush(entities: Iterable<S>): List<S>

    // A constructor projection reads the database values even when an
    // open-in-view persistence context still holds the pre-flush entities.
    @Transactional(readOnly = true, propagation = Propagation.REQUIRES_NEW)
    @Query("""
        SELECT NEW dev.maayo.spring.jpa.MaayoMutationRecord(
            m.id, m.maayoId, m.channel, m.entityType, m.entityId, m.op, m.payload,
            m.authorIdentityId, m.deviceId, m.clientTs, m.parentIds, m.receivedAt
        )
        FROM MaayoMutationRecord m WHERE m.maayoId IN :ids
    """)
    fun findAllByMaayoIdIn(@Param("ids") ids: Collection<String>): List<MaayoMutationRecord>

    /**
     * Finds mutations for a channel (including sub-channels) after the compound
     * ([since], [lastMutationId]) cursor, ordered oldest-first, up to [limit] rows.
     */
    @Query("""
        SELECT m FROM MaayoMutationRecord m
        WHERE (m.channel = :channel OR m.channel LIKE :descendantPattern ESCAPE '!')
          AND (
            CAST(:since AS Instant) IS NULL
            OR m.receivedAt > :since
            OR (:lastMutationId IS NOT NULL AND m.receivedAt = :since AND m.maayoId > :lastMutationId)
          )
        ORDER BY m.receivedAt ASC, m.maayoId ASC
        LIMIT :limit
    """)
    fun findByChannelAndCursor(
        @Param("channel") channel: String,
        @Param("descendantPattern") descendantPattern: String,
        @Param("since") since: Instant?,
        @Param("lastMutationId") lastMutationId: String?,
        @Param("limit") limit: Int,
    ): List<MaayoMutationRecord>
}
