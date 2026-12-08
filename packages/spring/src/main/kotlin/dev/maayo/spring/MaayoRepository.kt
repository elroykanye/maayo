package dev.maayo.spring

import dev.maayo.spring.api.Mutation
import java.time.Instant

/**
 * Port for mutation persistence. Implement this bean (or let [dev.maayo.spring.jpa.MaayoJpaAutoConfiguration]
 * provide a default JPA implementation when Spring Data JPA is on the classpath).
 */
interface MaayoRepository {
    /**
     * Insert by unique mutation ID or return the committed winner for that ID.
     * Return one stored row per requested ID with its original receipt timestamp.
     * Preserve existing rows and continue processing unrelated IDs on duplicates.
     */
    fun insertOrRead(mutations: List<Mutation>): List<SavedMutation>

    /**
     * Returns mutations for [channel] and all sub-channels (prefix match on channel + '/')
     * received after [since], ordered by receivedAt ASC, capped at [limit].
     */
    fun findChanges(channel: String, since: Instant?, limit: Int): List<SavedMutation>

    /**
     * Compound-cursor variant used to continue safely when multiple mutations
     * share [since]. Existing repository implementations remain source-compatible
     * through this default, while implementations with stable ordering should
     * override it and filter after ([since], [lastMutationId]).
     */
    fun findChanges(
        channel: String,
        since: Instant?,
        lastMutationId: String?,
        limit: Int,
    ): List<SavedMutation> {
        if (lastMutationId != null) {
            throw UnsupportedOperationException(
                "This MaayoRepository must implement compound-cursor pagination before accepting lastMutationId",
            )
        }
        return findChanges(channel, since, limit)
    }
}

/** Raised only when a mutation id loses an atomic persistence uniqueness race. */
class DuplicateMutationException(
    message: String = "Mutation id already exists",
    cause: Throwable? = null,
) : RuntimeException(message, cause)

data class SavedMutation(
    val mutation: Mutation,
    val receivedAt: Instant,
)
