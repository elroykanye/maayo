package dev.maayo.spring

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.node.ObjectNode
import dev.maayo.spring.api.Cursor
import dev.maayo.spring.api.SnapshotPackController
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotSame
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Test
import org.springframework.http.HttpHeaders
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.setup.MockMvcBuilders

class SnapshotPackServiceTest {
    @Test
    fun `refreshing a manifest keeps both downloads available until their own expiry`() {
        val clock = MutableClock(Instant.parse("2026-09-24T00:00:00Z"))
        val provider = object : CheckpointProvider {
            override fun createCheckpoint(request: CheckpointRequest) = CheckpointSnapshot(
                schemaVersion = "3",
                throughCursor = Cursor("m-9", "2026-09-24T00:00:00Z"),
                rows = listOf(CheckpointRow("Student", "s-1", """{"name":"Ada"}""")),
            )
        }
        val service = SnapshotPackService(
            provider, ObjectMapper(), "0123456789abcdef0123456789abcdef", 1, 10, clock,
        )
        val projection = CheckpointProjection("default", "teacher:42", "grants:7")
        val earlier = service.manifest("tenant-a", "org:1", projection)
        val digest = earlier.chunks.single().digest
        clock.now = clock.now.plusSeconds(4)
        val later = service.manifest("tenant-a", "org:1", projection)
        val sameGeneration = service.manifest("tenant-a", "org:1", projection)

        assertNotEquals(earlier.generation, later.generation)
        assertEquals(later.generation, sameGeneration.generation)
        assertEquals(digest, later.chunks.single().digest)
        val sharedChunk = service.chunk("tenant-a", "org:1", projection.projectionKey, digest, earlier.deliveryToken)
        assertNotNull(sharedChunk)
        assertSame(sharedChunk, service.chunk("tenant-a", "org:1", projection.projectionKey, digest, later.deliveryToken))

        clock.now = clock.now.plusSeconds(6)
        assertNull(service.chunk("tenant-a", "org:1", projection.projectionKey, digest, earlier.deliveryToken))
        assertSame(sharedChunk, service.chunk("tenant-a", "org:1", projection.projectionKey, digest, later.deliveryToken))

        clock.now = clock.now.plusSeconds(4)
        assertNull(service.chunk("tenant-a", "org:1", projection.projectionKey, digest, later.deliveryToken))
        val subsequent = service.manifest("tenant-a", "org:1", projection)
        val storedAgain = service.chunk("tenant-a", "org:1", projection.projectionKey, digest, subsequent.deliveryToken)
        assertNotNull(storedAgain)
        assertNotSame(sharedChunk, storedAgain)
    }

    @Test
    fun `emits the version 2 pack installed by the TypeScript client`() {
        val mapper = ObjectMapper().findAndRegisterModules()
        val fixture = javaClass.getResourceAsStream("/snapshot-pack-v2.json")!!.use { mapper.readTree(it) }
        val provider = object : CheckpointProvider {
            override fun createCheckpoint(request: CheckpointRequest) = CheckpointSnapshot(
                schemaVersion = "3",
                throughCursor = Cursor("m-9", "2026-09-24T00:00:00Z"),
                rows = listOf(
                    CheckpointRow(
                        entityType = "Student",
                        entityId = "s-1",
                        payload = """{"name":"Élodie","grades":{"final":80.0,"Quiz":1e-6,"essay":[72,1e-7]}}""",
                        mergeMetadata = mapOf("strategy" to "LWW"),
                    ),
                ),
            )
        }
        val clock = Clock.fixed(Instant.parse("2026-09-24T00:00:00Z"), ZoneOffset.UTC)
        val service = SnapshotPackService(
            provider, mapper, "0123456789abcdef0123456789abcdef", 1, 300, clock,
        )
        val tenant = "école / !*'()~"
        val projection = CheckpointProjection("default", "teacher:42", "grants:7")
        val manifest = service.manifest(tenant, "org:1", projection)
        val chunk = service.chunk(
            tenant, "org:1", projection.projectionKey, manifest.chunks.single().digest, manifest.deliveryToken,
        )
        val manifestJson = mapper.valueToTree<ObjectNode>(manifest)
        manifestJson.remove("deliveryToken")

        assertEquals(fixture["manifest"], manifestJson)
        assertNotNull(chunk)
        val expectedChunk = fixture["chunks"][0]
        assertEquals(expectedChunk["digest"].asText(), chunk!!.digest)
        assertEquals(expectedChunk["mergeMetadata"], mapper.valueToTree<JsonNode>(chunk.mergeMetadata))
        val payload = chunk.rows.single().payload
        assertEquals("Élodie", payload["name"].asText())
        assertEquals(80.0, payload["grades"]["final"].asDouble())
        assertEquals(0.000001, payload["grades"]["Quiz"].asDouble())
        assertEquals(0.0000001, payload["grades"]["essay"][1].asDouble())
    }

    @Test
    fun `delivery token and identity isolate immutable chunks`() {
        val provider = object : CheckpointProvider {
            override fun createCheckpoint(request: CheckpointRequest) = CheckpointSnapshot(
                schemaVersion = "3",
                throughCursor = Cursor("m-9", "2026-09-24T00:00:00.000Z"),
                rows = listOf(
                    CheckpointRow(
                        entityType = "Student",
                        entityId = "s-1",
                        payload = "{\"id\":\"s-1\",\"name\":\"Ada\"}",
                    ),
                ),
            )
        }
        val service = SnapshotPackService(
            provider,
            ObjectMapper().findAndRegisterModules(),
            "0123456789abcdef0123456789abcdef",
            1,
            300,
        )
        val projection = CheckpointProjection("default", "member:42", "grants:7")
        val manifest = service.manifest("tenant-a", "org:1", projection)
        val reference = manifest.chunks.single()

        val chunk = service.chunk(
            "tenant-a", "org:1", "member:42", reference.digest, manifest.deliveryToken,
        )
        assertNotNull(chunk)
        assertEquals(reference.digest, chunk!!.digest)
        assertNull(service.chunk("tenant-b", "org:1", "member:42", reference.digest, manifest.deliveryToken))
        assertNull(service.chunk("tenant-a", "org:1", "member:42", reference.digest, "wrong-token"))

        val controller = SnapshotPackController(
            service, PermitAllChannelAuthorizer(),
            CheckpointProjectionResolver { _, _, _ -> projection },
            SnapshotTenantResolver { _, _ -> "tenant-a" },
        )
        val response = controller.chunk(reference.digest, "org:1", "default", manifest.deliveryToken, null)
        assertSame(chunk, response.body)
        assertEquals("W/\"${reference.digest}\"", response.headers.eTag)
        val mvc = MockMvcBuilders.standaloneSetup(controller).build()
        mvc.get("/sync/snapshot-packs/chunks/{digest}", reference.digest) {
            param("channel", "org:1")
            param("token", manifest.deliveryToken)
            header(HttpHeaders.IF_NONE_MATCH, response.headers.eTag!!)
        }.andExpect {
            status { isNotModified() }
            header { string(HttpHeaders.CACHE_CONTROL, "no-cache, private") }
        }
    }

    private class MutableClock(var now: Instant) : Clock() {
        override fun instant() = now
        override fun getZone(): ZoneId = ZoneOffset.UTC
        override fun withZone(zone: ZoneId): Clock = fixed(now, zone)
    }
}
