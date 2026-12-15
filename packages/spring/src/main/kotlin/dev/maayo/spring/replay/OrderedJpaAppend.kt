package dev.maayo.spring.replay

import dev.maayo.spring.jpa.MaayoMutationRecord
import dev.maayo.spring.jpa.hasDuplicateSqlState
import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EntityManagerFactory
import jakarta.persistence.Id
import jakarta.persistence.LockModeType
import jakarta.persistence.Table
import org.springframework.orm.jpa.SharedEntityManagerCreator
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import java.time.Instant
import java.time.temporal.ChronoUnit

private const val REPLAY_CLOCK_ID = 1

@Entity
@Table(name = "maayo_replay_clock")
internal class MaayoReplayClock(
    @Id val id: Int,
    @Column(name = "last_received_at")
    var lastReceivedAt: Instant?,
)

internal class OrderedJpaAppend(
    entityManagerFactory: EntityManagerFactory,
    transactionManager: PlatformTransactionManager,
) {
    private val entityManager = SharedEntityManagerCreator.createSharedEntityManager(entityManagerFactory)
    private val transaction = TransactionTemplate(transactionManager).apply {
        propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
    }

    fun insert(records: (Instant) -> List<MaayoMutationRecord>) {
        try {
            append(records)
        } catch (_: ReplayClockAlreadyCreated) {
            // A concurrent first append committed the singleton. Start a new transaction to lock it.
            append(records)
        }
    }

    private fun append(records: (Instant) -> List<MaayoMutationRecord>) = transaction.executeWithoutResult {
        // Probe for the singleton without locking an empty key range. Refresh under
        // the lock so a request-bound persistence context cannot reuse an old receipt.
        val clock = entityManager.find(MaayoReplayClock::class.java, REPLAY_CLOCK_ID)
            ?.also { entityManager.refresh(it, LockModeType.PESSIMISTIC_WRITE) }
            ?: createClock()
        val now = Instant.now().truncatedTo(ChronoUnit.MICROS)
        val receivedAt = clock.lastReceivedAt?.let {
            maxOf(now, it.truncatedTo(ChronoUnit.MICROS).plus(1, ChronoUnit.MICROS))
        } ?: now
        // Readers can only see the committed batch and its timestamp together.
        records(receivedAt).forEach { entityManager.persist(it) }
        clock.lastReceivedAt = receivedAt
    }

    private fun createClock(): MaayoReplayClock {
        val lastReceivedAt = entityManager.createQuery(
            "SELECT MAX(m.receivedAt) FROM MaayoMutationRecord m", Instant::class.java,
        ).singleResult
        val clock = MaayoReplayClock(REPLAY_CLOCK_ID, lastReceivedAt)
        try {
            entityManager.persist(clock)
            entityManager.flush()
        } catch (error: RuntimeException) {
            if (error.hasDuplicateSqlState()) throw ReplayClockAlreadyCreated(error)
            throw error
        }
        return clock
    }

    private class ReplayClockAlreadyCreated(cause: Throwable) : RuntimeException(cause)
}
