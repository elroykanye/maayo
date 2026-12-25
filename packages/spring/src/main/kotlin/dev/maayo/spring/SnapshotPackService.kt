package dev.maayo.spring

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import dev.maayo.spring.api.CheckpointMaterializedRow
import dev.maayo.spring.api.CheckpointMergeMetadata
import dev.maayo.spring.api.Cursor
import org.erdtman.jcs.JsonCanonicalizer
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.Principal
import java.time.Clock
import java.time.Instant
import java.util.Base64
import java.util.PriorityQueue
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

private const val SNAPSHOT_PACK_PROTOCOL_VERSION = 2

fun interface SnapshotTenantResolver {
    fun resolve(principal: Principal?, channel: String): String
}

data class SnapshotPackIdentity(
    val tenantId: String,
    val channel: String,
    val projectionKey: String,
    val projectionRevision: String,
    val schemaVersion: String,
    val throughCursor: Cursor,
)

data class SnapshotPackChunk(
    val digest: String,
    val rows: List<CheckpointMaterializedRow>,
    val mergeMetadata: List<CheckpointMergeMetadata>,
)

data class SnapshotPackChunkReference(
    val digest: String,
    val byteLength: Int,
    val rowCount: Int,
    val metadataCount: Int,
)

data class SnapshotPackIntegrity(val algorithm: String = "sha-256", val manifestDigest: String)

data class SnapshotPackManifest(
    val protocolVersion: Int = SNAPSHOT_PACK_PROTOCOL_VERSION,
    val identity: SnapshotPackIdentity,
    val cacheKey: String,
    val generation: String,
    val createdAt: String,
    val expiresAt: String,
    val chunks: List<SnapshotPackChunkReference>,
    val integrity: SnapshotPackIntegrity,
    val deliveryToken: String,
)

class SnapshotPackService @JvmOverloads constructor(
    private val provider: CheckpointProvider,
    objectMapper: ObjectMapper,
    signingKey: String,
    private val maxRowsPerChunk: Int,
    private val ttlSeconds: Long,
    private val clock: Clock = Clock.systemUTC(),
) {
    private val mapper = objectMapper
    private val key = signingKey.toByteArray(StandardCharsets.UTF_8)
    private val deliveryLock = Any()
    private val storedChunks = mutableMapOf<String, StoredChunk>()
    private val grants = mutableMapOf<String, DeliveryGrant>()
    private val expirations = PriorityQueue(compareBy<DeliveryGrant> { it.expiresAt })

    init {
        require(signingKey.length >= 32) { "maayo.snapshot-signing-key must contain at least 32 characters" }
        require(maxRowsPerChunk > 0) { "maayo.snapshot-chunk-rows must be positive" }
        require(ttlSeconds > 0) { "maayo.snapshot-ttl must be positive" }
    }

    fun manifest(
        tenantId: String,
        channel: String,
        projection: CheckpointProjection,
    ): SnapshotPackManifest {
        require(tenantId.isNotBlank()) { "SnapshotTenantResolver returned a blank tenant" }
        val snapshot = provider.createCheckpoint(
            CheckpointRequest(
                channel = channel,
                projection = projection.projection,
                projectionKey = projection.projectionKey,
                projectionRevision = projection.projectionRevision,
            ),
        )
        val identity = SnapshotPackIdentity(
            tenantId,
            channel,
            projection.projectionKey,
            projection.projectionRevision,
            snapshot.schemaVersion,
            snapshot.throughCursor,
        )
        val metadata = snapshot.rows.filter { it.mergeMetadata.isNotEmpty() }.associateBy { it.entityType to it.entityId }
        val chunks = snapshot.rows.chunked(maxRowsPerChunk).ifEmpty { listOf(emptyList()) }.map { rows ->
            val wireRows = rows.map { it.toWireRow() }
            val wireMetadata = rows.mapNotNull { row -> metadata[row.entityType to row.entityId]?.let {
                CheckpointMergeMetadata(it.entityType, it.entityId, it.mergeMetadata)
            } }
            val content = mapOf("rows" to wireRows, "mergeMetadata" to wireMetadata)
            val bytes = canonicalBytes(content)
            SnapshotPackChunk(sha256(bytes), wireRows, wireMetadata) to bytes.size
        }
        val createdAt = clock.instant()
        val expiresAt = createdAt.plusSeconds(ttlSeconds)
        val cacheKey = cacheKey(identity)
        val references = chunks.map { (chunk, size) ->
            SnapshotPackChunkReference(chunk.digest, size, chunk.rows.size, chunk.mergeMetadata.size)
        }
        val core = mapOf(
            "protocolVersion" to SNAPSHOT_PACK_PROTOCOL_VERSION,
            "identity" to identity,
            "cacheKey" to cacheKey,
            "createdAt" to createdAt.toString(),
            "expiresAt" to expiresAt.toString(),
            "chunks" to references,
        )
        val generation = sha256(canonicalBytes(core))
        val token = token(generation, expiresAt.epochSecond)
        retainGrant(identity, generation, expiresAt, token, chunks.map { it.first })
        return SnapshotPackManifest(
            identity = identity,
            cacheKey = cacheKey,
            generation = generation,
            createdAt = createdAt.toString(),
            expiresAt = expiresAt.toString(),
            chunks = references,
            integrity = SnapshotPackIntegrity(manifestDigest = generation),
            deliveryToken = token,
        )
    }

    @JvmOverloads
    fun chunk(
        tenantId: String,
        channel: String,
        projectionKey: String,
        digest: String,
        deliveryToken: String,
        projectionRevision: String? = null,
    ): SnapshotPackChunk? = synchronized(deliveryLock) {
        pruneExpiredGrants(clock.instant())
        val grant = grants[deliveryToken.substringBefore('.')] ?: return@synchronized null
        if (grant.identity.tenantId != tenantId || grant.identity.channel != channel
            || grant.identity.projectionKey != projectionKey
            || (projectionRevision != null && grant.identity.projectionRevision != projectionRevision)
            || digest !in grant.digests) return@synchronized null
        if (!MessageDigest.isEqual(
                grant.token.toByteArray(),
                deliveryToken.toByteArray(),
            )) return@synchronized null
        storedChunks[digest]?.chunk
    }

    private fun retainGrant(
        identity: SnapshotPackIdentity,
        generation: String,
        expiresAt: Instant,
        token: String,
        chunks: List<SnapshotPackChunk>,
    ): Unit = synchronized(deliveryLock) {
        pruneExpiredGrants(clock.instant())
        if (generation in grants) return@synchronized
        val digests = mutableSetOf<String>()
        for (chunk in chunks) {
            if (digests.add(chunk.digest)) {
                storedChunks.getOrPut(chunk.digest) { StoredChunk(chunk) }.references++
            }
        }
        val grant = DeliveryGrant(identity, generation, expiresAt, token, digests)
        grants[generation] = grant
        expirations.add(grant)
    }

    private fun pruneExpiredGrants(now: Instant) {
        while (true) {
            val grant = expirations.peek() ?: return
            if (grant.expiresAt > now) return
            expirations.remove()
            grants.remove(grant.generation)
            for (digest in grant.digests) {
                val stored = storedChunks.getValue(digest)
                stored.references--
                if (stored.references == 0) storedChunks.remove(digest)
            }
        }
    }

    private fun CheckpointRow.toWireRow(): CheckpointMaterializedRow {
        val payloadNode: JsonNode = when {
            tombstone -> mapper.createObjectNode().apply {
                put("id", entityId)
                put("deletedAt", deletedAt)
                put("tombstone", true)
            }
            payload != null -> mapper.readTree(payload).also { require(it is ObjectNode) }
            else -> throw IllegalArgumentException("CheckpointProvider live rows must contain payload")
        }
        return CheckpointMaterializedRow(entityType, entityId, payloadNode, tombstone, deletedAt)
    }

    private fun token(generation: String, expiresAt: Long): String {
        val body = "$generation.$expiresAt"
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        val signature = Base64.getUrlEncoder().withoutPadding().encodeToString(mac.doFinal(body.toByteArray()))
        return "$body.$signature"
    }

    private fun sha256(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256")
        .digest(bytes).joinToString("") { "%02x".format(it) }

    private fun canonicalBytes(value: Any): ByteArray =
        JsonCanonicalizer(mapper.writeValueAsString(value)).getEncodedUTF8()

    private fun cacheKey(identity: SnapshotPackIdentity): String = listOf(
        identity.tenantId,
        identity.channel,
        identity.projectionKey,
        identity.projectionRevision,
        identity.schemaVersion,
        identity.throughCursor.lastReceivedAt.orEmpty(),
        identity.throughCursor.lastMutationId.orEmpty(),
    ).joinToString("|") {
        // Match the protocol's encodeURIComponent rather than HTML form encoding.
        URLEncoder.encode(it, StandardCharsets.UTF_8)
            .replace("+", "%20")
            .replace("%21", "!")
            .replace("%27", "'")
            .replace("%28", "(")
            .replace("%29", ")")
            .replace("%7E", "~")
    }

    private class StoredChunk(val chunk: SnapshotPackChunk, var references: Int = 0)

    private data class DeliveryGrant(
        val identity: SnapshotPackIdentity,
        val generation: String,
        val expiresAt: Instant,
        val token: String,
        val digests: Set<String>,
    )
}
