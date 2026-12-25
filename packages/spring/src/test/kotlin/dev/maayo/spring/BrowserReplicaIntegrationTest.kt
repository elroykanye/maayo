package dev.maayo.spring

import com.fasterxml.jackson.databind.JsonNode
import dev.maayo.spring.api.Cursor
import dev.maayo.spring.api.Mutation
import dev.maayo.spring.jpa.MaayoMutationJpaRepository
import dev.maayo.spring.test.TestApplication
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.boot.test.web.server.LocalServerPort
import org.springframework.context.annotation.Bean
import org.springframework.core.io.ClassPathResource
import org.springframework.core.io.FileSystemResource
import org.springframework.core.io.Resource
import org.springframework.http.HttpStatus
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RestController
import org.springframework.web.server.ResponseStatusException
import java.io.IOException
import java.io.UncheckedIOException
import java.nio.file.Files
import java.nio.file.Path
import java.security.Principal
import java.time.Instant
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import kotlin.io.path.readText

private const val CHANNEL = "org:browser/term:一"
private const val AUTHOR = "browser-fixture"
private val snapshotMutations = listOf(
    fixtureMutation("snapshot-001", "student-1", """{"name":"Zoë","coefficient":0.0000001,"scores":{"z":2,"a":1}}"""),
    fixtureMutation("snapshot-002", "student-2", """{"name":"Ada","coefficient":120000000000000000000,"scores":{"b":0.5}}"""),
)
private val staleUpdate = fixtureMutation("tail-003", "student-1", """{"name":"Stale update"}""")
    .copy(op = "UPDATE", clientTs = "2026-08-01T00:00:00Z")
private val fractionalUpdate = fixtureMutation("tail-004", "student-2", """{"name":"Ada revised"}""")
    .copy(op = "UPDATE", clientTs = "2026-09-01T00:00:00.001Z")
private val tailMutation = fixtureMutation("tail-005", "student-tail", """{"name":"Remote tail"}""")
private val retainedTail = listOf(staleUpdate, fractionalUpdate, tailMutation)

private fun fixtureMutation(id: String, entityId: String, payload: String) = Mutation(
    id = id, channel = CHANNEL, entityType = "Student", entityId = entityId, op = "CREATE",
    payload = payload, authorIdentityId = AUTHOR, deviceId = "fixture-server", clientTs = "2026-09-01T00:00:00Z",
)

@Tag("browser-interop")
@SpringBootTest(
    classes = [TestApplication::class, BrowserReplicaIntegrationTest.FixtureConfiguration::class],
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = [
        "server.address=127.0.0.1",
        "maayo.snapshot-signing-key=local-browser-fixture-key-never-deploy",
        "maayo.snapshot-chunk-rows=1",
        "maayo.default-limit=1",
        "spring.datasource.url=jdbc:h2:mem:spring_browser_replica;DB_CLOSE_DELAY=-1",
    ],
)
class BrowserReplicaIntegrationTest {
    @Autowired lateinit var repository: MaayoRepository
    @Autowired lateinit var fixture: BrowserFixture
    @LocalServerPort var port: Int = 0

    @Test
    fun `Chromium installs a Spring v2 snapshot and recovers after its old log is archived`(@TempDir temp: Path) {
        val seeded = repository.insertOrRead(snapshotMutations + retainedTail)
        val expectedCursor = fixture.snapshot().throughCursor
        assertEquals(1, seeded.map { it.receivedAt }.distinct().size, "Fixture must span a tied receipt timestamp")
        val log = temp.resolve("chromium.log")
        val chromeTemp = Files.createDirectory(temp.resolve("chrome"))
        val chrome = System.getenv("MAAYO_CHROME_PATH") ?: "google-chrome"
        val args = mutableListOf(
            chrome, "--headless", "--no-first-run", "--disable-background-networking", "--disable-extensions",
            "--disable-breakpad", "--enable-logging=stderr", "--user-data-dir=${chromeTemp.resolve("profile")}",
        )
        if (System.getenv("MAAYO_CHROME_NO_SANDBOX") == "1") args += "--no-sandbox"
        args += "http://127.0.0.1:$port/browser-fixture"
        val browser = ProcessBuilder(args).redirectErrorStream(true).redirectOutput(log.toFile()).apply {
            for (key in listOf("TMPDIR", "TMP", "TEMP")) environment()[key] = chromeTemp.toString()
        }.start()
        try {
            val report = try {
                CompletableFuture.anyOf(fixture.completed, browser.onExit()).get(45, TimeUnit.SECONDS)
            } catch (error: TimeoutException) {
                throw AssertionError("Chromium did not return a report: ${log.readText().takeLast(3000)}", error)
            }
            check(report is JsonNode) { "Chromium exited without a report: ${log.readText().takeLast(3000)}" }
            assertTrue(report.path("ok").asBoolean(), report.path("error").asText())
            assertEquals(expectedCursor.lastMutationId, report.path("snapshotCursor").path("lastMutationId").asText())
            assertEquals(expectedCursor.lastReceivedAt, report.path("snapshotCursor").path("lastReceivedAt").asText())
            val recovery = report.path("recovery")
            val packRecovery = report.path("packRecovery")
            assertEquals(recovery.path("cursor"), packRecovery.path("cursor"), "Both recovery paths must reach the same cursor")
            val retained = repository.findChanges(CHANNEL, null, null, 6)
            assertEquals(
                retainedTail.map { it.id } + listOf(report.path("editId").asText(), recovery.path("editId").asText()),
                retained.map { it.mutation.id },
            )
            val saved = retained[retainedTail.size]
            assertEquals(report.path("editId").asText(), saved.mutation.id)
            assertEquals("student-offline", saved.mutation.entityId)
            assertEquals(saved.receivedAt.toString(), report.path("finalCursor").path("lastReceivedAt").asText())
            val recoveredEdit = retained.last()
            assertEquals("student-returning", recoveredEdit.mutation.entityId)
            assertEquals(recoveredEdit.receivedAt.toString(), recovery.path("cursor").path("lastReceivedAt").asText())
            println("Spring/Chromium snapshot, replay, and retained-log recovery: $report")
        } finally {
            val workers = browser.descendants().toList()
            browser.destroy()
            if (!browser.waitFor(3, TimeUnit.SECONDS)) {
                browser.destroyForcibly()
                check(browser.waitFor(3, TimeUnit.SECONDS)) { "Could not stop Chromium" }
            }
            workers.filter { it.isAlive }.forEach { it.destroy() }
            deleteChromeTemp(chromeTemp)
        }
    }

    private fun deleteChromeTemp(directory: Path) {
        // Renderer processes may still be releasing profile files just after
        // Chromium's main process exits. Retry cleanup without following links.
        repeat(20) { retry ->
            try {
                Files.walk(directory).use { paths ->
                    paths.sorted(Comparator.reverseOrder()).forEach { Files.deleteIfExists(it) }
                }
                return
            } catch (error: Exception) {
                if (retry == 19 || (error !is IOException && error !is UncheckedIOException)) throw error
                Thread.sleep(100)
            }
        }
    }

    @TestConfiguration(proxyBeanMethods = false)
    class FixtureConfiguration {
        @Bean
        fun browserFixture(repository: MaayoRepository, jpa: MaayoMutationJpaRepository) = BrowserFixture(repository, jpa)

        @Bean
        fun checkpointProvider(fixture: BrowserFixture) = object : CheckpointProvider {
            override fun createCheckpoint(request: CheckpointRequest): CheckpointSnapshot {
                require(request.channel == CHANNEL)
                return fixture.serveCheckpoint()
            }

            override fun readRetainedChanges(
                request: CheckpointReplayRequest,
                load: () -> List<SavedMutation>,
            ): RetainedReplay = fixture.readRetainedChanges(request.afterCursor, load)
        }

        @Bean
        fun browserTenant() = SnapshotTenantResolver { _, _ -> "test tenant/一" }

        @Bean
        fun browserProjection() = CheckpointProjectionResolver { _, _, projection ->
            CheckpointProjection(projection, "reader + fixture", "grants:1")
        }

        @Bean
        fun browserAuthorizer() = object : ChannelAuthorizer {
            override fun resolveAuthorIdentityId(principal: Principal?, channel: String) =
                AUTHOR.takeIf { channel == CHANNEL }
            override fun canPull(principal: Principal?, channel: String) = channel == CHANNEL
            override fun canPush(principal: Principal?, channel: String) = channel == CHANNEL
        }
    }

    @RestController
    class BrowserFixture(
        private val repository: MaayoRepository,
        private val jpa: MaayoMutationJpaRepository,
    ) {
        val completed = CompletableFuture<JsonNode>()
        private var archivedSnapshot: CheckpointSnapshot? = null
        private var checkpointUnavailable = false
        private val root = Path.of(System.getProperty("maayo.repository.root"))
        private val assets = mapOf(
            "scenario.js" to ClassPathResource("browser-replica.mjs"),
            "client.js" to FileSystemResource(root.resolve("packages/client/dist/index.js")),
            "protocol.js" to FileSystemResource(root.resolve("packages/protocol/dist/index.js")),
            "dexie.js" to FileSystemResource(root.resolve("packages/client/node_modules/dexie/dist/dexie.mjs")),
        )

        @Synchronized
        fun serveCheckpoint(): CheckpointSnapshot {
            if (checkpointUnavailable) {
                checkpointUnavailable = false
                throw ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Fixture checkpoint temporarily unavailable")
            }
            return snapshot()
        }

        @Synchronized
        fun snapshot(): CheckpointSnapshot {
            archivedSnapshot?.let { return it }
            val stored = repository.findChanges(CHANNEL, null, null, 2)
            check(stored.map { it.mutation.id } == snapshotMutations.map { it.id })
            return CheckpointSnapshot(
                schemaVersion = "browser-v1",
                throughCursor = Cursor(stored.last().mutation.id, stored.last().receivedAt.toString()),
                rows = stored.map { (mutation, _) ->
                    CheckpointRow(
                        mutation.entityType,
                        mutation.entityId,
                        mutation.payload,
                        mergeMetadata = mapOf(
                            "policy" to "LWW", "clientTs" to mutation.clientTs,
                            "deviceId" to mutation.deviceId, "mutationId" to mutation.id,
                        ),
                    )
                },
            )
        }

        @Synchronized
        fun readRetainedChanges(after: Cursor?, load: () -> List<SavedMutation>): RetainedReplay {
            val floor = archivedSnapshot?.throughCursor
            if (floor != null) {
                val floorTime = Instant.parse(floor.lastReceivedAt)
                val afterTime = after?.lastReceivedAt?.let(Instant::parse)
                if (afterTime == null || afterTime < floorTime ||
                    (afterTime == floorTime && after.lastMutationId.orEmpty() < floor.lastMutationId.orEmpty())
                ) return RetainedReplay.CheckpointRequired(floor)
            }
            return RetainedReplay.Available(load())
        }

        @Synchronized
        @PostMapping("/browser-fixture/archive")
        fun archive(): Cursor {
            check(archivedSnapshot == null)
            val snapshot = snapshot()
            val archived = jpa.findAllByMaayoIdIn(snapshotMutations.map { it.id })
            check(archived.size == snapshotMutations.size)
            jpa.deleteAllByIdInBatch(archived.map { checkNotNull(it.id) })
            archivedSnapshot = snapshot
            checkpointUnavailable = true
            return snapshot.throughCursor
        }

        @GetMapping("/browser-fixture", produces = [MediaType.TEXT_HTML_VALUE])
        fun html(): String = """
            <!doctype html>
            <title>Maayo Spring browser round trip</title>
            <script type="importmap">{"imports":{"@maayo/client":"/browser-fixture/client.js",
            "@maayo/protocol":"/browser-fixture/protocol.js","dexie":"/browser-fixture/dexie.js"}}</script>
            <script type="module" src="/browser-fixture/scenario.js"></script>
        """.trimIndent()

        @GetMapping("/browser-fixture/{asset}")
        fun script(@PathVariable asset: String): ResponseEntity<Resource> {
            val resource = assets[asset]?.takeIf { it.isReadable } ?: return ResponseEntity.notFound().build()
            return ResponseEntity.ok().contentType(MediaType.parseMediaType("text/javascript")).body(resource)
        }

        @PostMapping("/browser-fixture/result")
        fun report(@RequestBody report: JsonNode) {
            completed.complete(report)
        }
    }
}
