package readiness;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.maayo.spring.ChannelAuthorizer;
import dev.maayo.spring.CheckpointProvider;
import dev.maayo.spring.CheckpointReplayRequest;
import dev.maayo.spring.CheckpointRequest;
import dev.maayo.spring.CheckpointRow;
import dev.maayo.spring.CheckpointSnapshot;
import dev.maayo.spring.MaayoRepository;
import dev.maayo.spring.RetainedReplay;
import dev.maayo.spring.SavedMutation;
import dev.maayo.spring.api.Cursor;
import dev.maayo.spring.api.Mutation;
import dev.maayo.spring.api.MutationController;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import kotlin.jvm.functions.Function0;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

import java.nio.file.Files;
import java.nio.file.Path;
import java.security.Principal;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest(classes = BrowserCursorFloorTest.App.class,
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {"server.address=127.0.0.1", "spring.jpa.hibernate.ddl-auto=create-drop", "maayo.default-limit=1"})
class BrowserCursorFloorTest {
    private static final String CHANNEL = "org:m2-note-floor";
    private static final String READER = "fixture-note-reader";

    @SpringBootConfiguration @EnableAutoConfiguration
    static class App {
        @Bean NoteCheckpoint fixtureCheckpoint(MaayoRepository repository) {
            return new NoteCheckpoint(repository);
        }

        @Bean FloorEndpoint fixtureFloorEndpoint(NoteCheckpoint checkpoint) {
            return new FloorEndpoint(checkpoint);
        }

        @Bean ChannelAuthorizer fixtureReaderAuthorizer() {
            return new ChannelAuthorizer() {
                @Override public boolean canPush(Principal principal, String channel) { return false; }
                @Override public String resolveAuthorIdentityId(Principal principal, String channel) { return null; }
                @Override public boolean canPull(Principal principal, String channel) {
                    return CHANNEL.equals(channel) && principal != null && READER.equals(principal.getName());
                }
            };
        }

        @Bean Filter fixtureReaderPrincipal() {
            return (request, response, chain) -> {
                var http = (HttpServletRequest) request;
                var authorized = "Bearer local-m2-note-reader".equals(http.getHeader("Authorization"));
                chain.doFilter(new HttpServletRequestWrapper(http) {
                    @Override public Principal getUserPrincipal() {
                        return authorized && "GET".equals(http.getMethod()) ? () -> READER : null;
                    }
                }, response);
            };
        }
    }

    @RestController
    static class FloorEndpoint {
        private final NoteCheckpoint checkpoint;

        FloorEndpoint(NoteCheckpoint checkpoint) {
            this.checkpoint = checkpoint;
        }

        @PostMapping("/fixture/advance-floor")
        Cursor advance() {
            return checkpoint.advance();
        }
    }

    static final class NoteCheckpoint implements CheckpointProvider {
        private final MaayoRepository repository;
        private Cursor floor;

        NoteCheckpoint(MaayoRepository repository) {
            this.repository = repository;
        }

        synchronized void seed() {
            repository.insertOrRead(List.of(note("note-01", "First note")));
        }

        synchronized Cursor advance() {
            if (floor != null) throw new IllegalStateException("Fixture floor was already advanced");
            var inserted = repository.insertOrRead(List.of(note("note-02", "Recovered note"), note("note-03", "Tail note")));
            if (!inserted.get(0).getReceivedAt().equals(inserted.get(1).getReceivedAt())) {
                throw new IllegalStateException("The snapshot floor and tail need a tied receipt timestamp");
            }
            floor = cursor(inserted.get(0));
            return floor;
        }

        @Override public synchronized CheckpointSnapshot createCheckpoint(CheckpointRequest request) {
            // The fixture models a retained floor and leaves JPA rows in place for independent verification.
            var visible = repository.findChanges(request.getChannel(), null, 3);
            var through = request.getThroughCursor() == null ? floor : request.getThroughCursor();
            if (through == null) through = cursor(visible.get(visible.size() - 1));
            var snapshotCursor = through;
            var rows = visible.stream().filter(saved -> compare(cursor(saved), snapshotCursor) <= 0).map(saved -> {
                var mutation = saved.getMutation();
                return new CheckpointRow("Note", mutation.getEntityId(), mutation.getPayload(), false, null,
                    Map.of("policy", "LWW", "clientTs", mutation.getClientTs(), "deviceId", mutation.getDeviceId(),
                        "mutationId", mutation.getId()));
            }).toList();
            return new CheckpointSnapshot("v1", snapshotCursor, rows, Map.of());
        }

        @Override public synchronized RetainedReplay readRetainedChanges(CheckpointReplayRequest request,
                                                                           Function0<? extends List<SavedMutation>> load) {
            var after = request.getAfterCursor();
            if (floor != null && (after == null || compare(after, floor) < 0)) {
                return new RetainedReplay.CheckpointRequired(floor);
            }
            return new RetainedReplay.Available(load.invoke());
        }

        private static int compare(Cursor left, Cursor right) {
            int order = Instant.parse(left.getLastReceivedAt()).compareTo(Instant.parse(right.getLastReceivedAt()));
            return order == 0 ? left.getLastMutationId().compareTo(right.getLastMutationId()) : order;
        }

        private static Cursor cursor(SavedMutation saved) {
            return new Cursor(saved.getMutation().getId(), saved.getReceivedAt().toString());
        }

        private static Mutation note(String id, String title) {
            return new Mutation(id, CHANNEL, "Note", id, "CREATE",
                "{\"id\":\"%s\",\"title\":\"%s\"}".formatted(id, title),
                "fixture-note-writer", "fixture-writer-device", "2026-12-18T11:00:00Z", List.of());
        }
    }

    @LocalServerPort int port;
    @Autowired JdbcTemplate jdbc;
    @Autowired ObjectMapper json;
    @Autowired NoteCheckpoint checkpoint;
    @Autowired MaayoRepository repository;

    @Test
    void showsRecoverableCursorFailureAndInstallsCheckpointBeforeTiedTail() throws Exception {
        var resolved = Path.of(MutationController.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        assertEquals(-1L, Files.mismatch(Path.of(System.getProperty("candidate.jar")), resolved));
        var database = jdbc.queryForObject("select version()", String.class);
        assertTrue(database.startsWith("PostgreSQL "));
        System.out.println(database);
        checkpoint.seed();
        var evidence = Path.of(System.getenv("MAAYO_RECOVERY_EVIDENCE"), "browser-result.json").toAbsolutePath().normalize();
        Files.deleteIfExists(evidence);
        var browser = new ProcessBuilder("node", "../m2-cursor-floor/exercise.mjs",
            "http://127.0.0.1:" + port, evidence.toString()).inheritIO().start();
        try {
            assertTrue(browser.waitFor(60, TimeUnit.SECONDS), "Chrome fixture exceeded 60 seconds");
            assertEquals(0, browser.exitValue());
        } finally {
            if (browser.isAlive()) browser.destroyForcibly().waitFor();
        }
        var proof = json.readTree(evidence.toFile());
        var saved = repository.findChanges(CHANNEL, null, 4);
        assertEquals(List.of("note-01", "note-02", "note-03"), saved.stream().map(row -> row.getMutation().getId()).toList());
        assertEquals(saved.get(1).getReceivedAt(), saved.get(2).getReceivedAt());
        var finalRows = proof.required("final").required("rows");
        for (int index = 0; index < saved.size(); index++) {
            var payload = json.readTree(saved.get(index).getMutation().getPayload());
            assertEquals(payload, finalRows.get(index));
        }
        assertEquals(saved.get(2).getReceivedAt().toString(), proof.required("final").required("cursor").required("lastReceivedAt").asText());
    }
}
