package readiness;

import com.fasterxml.jackson.databind.JsonNode;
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
import dev.maayo.spring.api.MutationController;
import dev.maayo.spring.jpa.JpaMaayoRepository;
import kotlin.jvm.functions.Function0;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

import java.nio.file.Files;
import java.nio.file.Path;
import java.security.Principal;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(classes = ForwardRecoveryTest.App.class)
@AutoConfigureMockMvc
class ForwardRecoveryTest {
    private static final String PHASE = System.getenv("MAAYO_MIGRATION_PHASE");
    private static final String HOT = "org:synthetic-upgrade";
    private static final String ARCHIVE = "org:synthetic-archive";
    private static final String USER = "fixture-writer";
    private static final String FIRST = "01MAAY00000000000000000001";
    private static final String SECOND = "01MAAY00000000000000000002";
    private static final String THIRD = "01MAAY00000000000000000003";
    private static final String ARCHIVED = "01MAAY00000000000000000004";
    private static final String REOPENED = "01MAAY00000000000000000005";
    private static final Instant TEST_CLOCK = Instant.parse("2099-01-01T00:00:00Z");

    @SpringBootConfiguration @EnableAutoConfiguration
    static class App {
        @Bean ChannelAuthorizer grants() {
            return new ChannelAuthorizer() {
                @Override public boolean canPush(Principal principal, String channel) {
                    return canPull(principal, channel) &&
                        (("archive-seed".equals(PHASE) && ARCHIVE.equals(channel)) ||
                         ("reopen".equals(PHASE) && HOT.equals(channel)));
                }

                @Override public boolean canPull(Principal principal, String channel) {
                    return principal != null && USER.equals(principal.getName()) &&
                        (HOT.equals(channel) || ARCHIVE.equals(channel));
                }

                @Override public String resolveAuthorIdentityId(Principal principal, String channel) {
                    return canPush(principal, channel) ? USER : null;
                }
            };
        }

        @Bean CheckpointProvider persistedFixtureFloor(JdbcTemplate jdbc) {
            return new CheckpointProvider() {
                @Override public CheckpointSnapshot createCheckpoint(CheckpointRequest request) {
                    if (!ARCHIVE.equals(request.getChannel())) throw new IllegalArgumentException("Unexpected channel");
                    var archived = archived(jdbc);
                    return new CheckpointSnapshot("v1", archived.cursor(),
                        List.of(new CheckpointRow("Account", archived.entity(), archived.payload(), false, null,
                            Map.of("policy", "LWW", "clientTs", archived.clientTs(), "deviceId", archived.device(),
                                "mutationId", archived.id()))), Map.of());
                }

                @Override public RetainedReplay readRetainedChanges(CheckpointReplayRequest request,
                                                                                    Function0<? extends List<SavedMutation>> load) {
                    // This provider only models a fenced, immutable archive. The fixture
                    // never runs it concurrently with the transaction that moves rows.
                    if (!ARCHIVE.equals(request.getChannel())) return new RetainedReplay.Available(load.invoke());
                    var floor = archived(jdbc).cursor();
                    var after = request.getAfterCursor();
                    if (after == null || compare(after, floor) < 0) return new RetainedReplay.CheckpointRequired(floor);
                    return new RetainedReplay.Available(load.invoke());
                }
            };
        }
    }

    @Autowired MockMvc http;
    @Autowired JdbcTemplate jdbc;
    @Autowired MaayoRepository repository;
    @Autowired ObjectMapper json;

    @Test
    void recoversExactPackagedSpringOverFencedStorage() throws Exception {
        var jar = Path.of(MutationController.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        assertEquals(-1L, Files.mismatch(Path.of(System.getProperty("expected.jar")), jar));
        assertInstanceOf(JpaMaayoRepository.class, repository);
        var expectedDatabase = List.of("restore", "reopen").contains(PHASE) ? "maayo_restored" : "maayo_synthetic";
        assertEquals(expectedDatabase, jdbc.queryForObject("select current_database()", String.class));
        assertEquals("C", jdbc.queryForObject(
            "select datcollate from pg_catalog.pg_database where datname=current_database()", String.class));
        var evidence = Path.of(System.getenv("MAAYO_MIGRATION_EVIDENCE"));
        if ("archive-seed".equals(PHASE)) {
            assertEquals(TEST_CLOCK.toString(), clock());
            var expected = TEST_CLOCK.plus(1, ChronoUnit.MICROS).toString();
            assertEquals(expected, accepted(push(ARCHIVE, ARCHIVED, 19), ARCHIVED));
            var archiveCandidate = retained().get(3);
            assertEquals(new Row(ARCHIVED, "{\"credit\":19}", expected), archiveCandidate);
            json.writeValue(evidence.resolve("archive-seed.json").toFile(), archiveCandidate);
            return;
        }

        var archiveReceipt = json.readTree(evidence.resolve("archive-seed.json").toFile());
        var cutover = json.readTree(evidence.resolve("cutover.json").toFile());
        var archived = archived(jdbc);
        var original = retained();
        assertEquals(cutover.required("rows"), json.valueToTree(original));
        assertEquals(List.of(FIRST, SECOND, THIRD), original.stream().map(Row::id).toList());
        assertEquals(original.get(0).receipt(), original.get(1).receipt());
        assertEquals(archiveReceipt.required("id").textValue(), archived.id());
        assertEquals(archiveReceipt.required("payload").textValue(), archived.payload());
        assertEquals(archiveReceipt.required("receipt").textValue(), archived.receipt());
        assertTrue(Instant.parse(archived.receipt()).isAfter(Instant.parse(original.get(2).receipt())));
        assertEquals(archived.receipt(), clock());

        var cursor = cursor(FIRST, original.get(0).receipt());
        assertEquals(original.subList(1, 3), replay(HOT, cursor));
        assertEquals(original, replay(HOT, null));
        var rejection = pull(ARCHIVE, cursor("before-archive", "2026-12-18T00:00:00Z"), 409);
        var floor = cursor(archived.id(), archived.receipt());
        assertEquals("CHECKPOINT_REQUIRED", rejection.required("code").textValue());
        assertEquals(floor, rejection.required("retainedLogFloor"));
        var checkpoint = response(http.perform(get("/sync/checkpoint").principal(() -> USER)
            .param("channel", ARCHIVE)), 200);
        assertEquals(floor, checkpoint.required("throughCursor"));
        var checkpointRows = checkpoint.required("rows");
        assertEquals(1, checkpointRows.size());
        assertEquals(archived.entity(), checkpointRows.required(0).required("entityId").textValue());
        var checkpointValue = checkpointRows.required(0).required("payload");
        assertEquals(json.readTree(archived.payload()),
            checkpointValue.isTextual() ? json.readTree(checkpointValue.textValue()) : checkpointValue);
        assertEquals(List.of(), replay(ARCHIVE, checkpoint.required("throughCursor")));

        // Keep evidence distinct even though restart and restore have identical semantic state.
        var details = json.createObjectNode().put("database", expectedDatabase).put("clockBefore", clock());
        details.set("rowsBefore", json.valueToTree(original));
        details.set("archived", json.valueToTree(archived));
        details.set("floorResponse", rejection);
        details.set("checkpoint", checkpoint);

        if ("reopen".equals(PHASE)) {
            assertEquals("fixture_writer", jdbc.queryForObject("select current_user", String.class));
            var archivedRetry = push(ARCHIVE, ARCHIVED, 19);
            assertTrue(archivedRetry.required("accepted").isEmpty());
            assertEquals(1, archivedRetry.required("rejected").size());
            assertEquals(original, retained());
            details.put("archivedChannelRemainsFenced", true);
            assertEquals(original.get(1).receipt(), accepted(push(HOT, SECOND, 3), SECOND));
            assertEquals(original, retained());
            var expected = Instant.parse(archived.receipt()).plus(1, ChronoUnit.MICROS).toString();
            assertEquals(expected, accepted(push(HOT, REOPENED, 23), REOPENED));
            assertEquals(expected, accepted(push(HOT, REOPENED, 23), REOPENED));
            var after = retained();
            assertEquals(4, after.size());
            assertEquals(original, after.subList(0, 3));
            assertEquals(new Row(REOPENED, "{\"credit\":23}", expected), after.get(3));
            assertEquals(expected, clock());
            assertEquals(archived, archived(jdbc));
            assertEquals(after, replay(HOT, null));
            details.put("reopenedReceipt", expected).put("clockAfter", clock());
            details.set("rowsAfter", json.valueToTree(after));
        } else {
            assertEquals("fixture_reader", jdbc.queryForObject("select current_user", String.class));
            assertEquals(Boolean.FALSE, jdbc.queryForObject("select has_table_privilege(current_user, " +
                "'public.maayo_mutations', 'INSERT')", Boolean.class));
            assertEquals(original, retained());
            assertEquals(archived.receipt(), clock());
        }
        json.writeValue(evidence.resolve(PHASE + ".json").toFile(), details);
    }

    private JsonNode push(String channel, String id, int credit) throws Exception {
        var mutation = json.createObjectNode().put("id", id).put("channel", channel)
            .put("entityType", "Account").put("entityId", "fixture-account")
            .put("op", "UPDATE").put("payload", "{\"credit\":" + credit + "}")
            .put("authorIdentityId", USER).put("deviceId", "fixture-device").put("clientTs", "2026-12-18T10:00:00Z");
        mutation.putArray("parentIds");
        var request = json.createObjectNode();
        request.putArray("mutations").add(mutation);
        return response(http.perform(post("/sync/mutations").principal(() -> USER)
            .contentType("application/json").content(json.writeValueAsBytes(request))), 200);
    }

    private JsonNode pull(String channel, JsonNode cursor, int expectedStatus) throws Exception {
        var request = get("/sync/changes").principal(() -> USER).param("channel", channel).param("limit", "1");
        if (cursor != null) request.param("since", cursor.required("lastReceivedAt").textValue())
            .param("lastMutationId", cursor.required("lastMutationId").textValue());
        return response(http.perform(request), expectedStatus);
    }

    private JsonNode response(ResultActions actions, int statusCode) throws Exception {
        return json.readTree(actions.andExpect(status().is(statusCode)).andReturn().getResponse().getContentAsString());
    }

    private String accepted(JsonNode result, String id) {
        assertTrue(result.required("rejected").isEmpty());
        assertEquals(1, result.required("accepted").size());
        var ack = result.required("accepted").required(0);
        assertEquals(id, ack.required("id").textValue());
        return ack.required("receivedAt").textValue();
    }

    private List<Row> replay(String channel, JsonNode cursor) throws Exception {
        List<Row> result = new ArrayList<>();
        for (int page = 0; page < 6; page++) {
            var response = pull(channel, cursor, 200);
            var items = response.required("mutations");
            assertTrue(items.size() <= 1);
            if (items.isEmpty()) {
                assertFalse(response.required("hasMore").booleanValue());
                return result;
            }
            var next = response.required("cursor");
            var item = items.required(0);
            assertNotEquals(cursor, next);
            assertEquals(item.required("id").textValue(), next.required("lastMutationId").textValue());
            result.add(new Row(item.required("id").textValue(), item.required("payload").textValue(),
                next.required("lastReceivedAt").textValue()));
            if (!response.required("hasMore").booleanValue()) return result;
            cursor = next;
        }
        return fail("Replay exceeded bounded page count");
    }

    private JsonNode cursor(String id, String receipt) {
        return json.createObjectNode().put("lastMutationId", id).put("lastReceivedAt", receipt);
    }

    private List<Row> retained() {
        return jdbc.query("select maayo_id, payload, received_at from public.maayo_mutations order by received_at, maayo_id",
            (rs, index) -> new Row(rs.getString(1), rs.getString(2), rs.getObject(3, OffsetDateTime.class).toInstant().toString()));
    }

    private String clock() {
        return jdbc.queryForObject("select last_received_at from public.maayo_replay_clock where id=1",
            OffsetDateTime.class).toInstant().toString();
    }

    private static ArchiveRow archived(JdbcTemplate jdbc) {
        return jdbc.queryForObject("select mutation_id, entity_id, payload, client_ts, device_id, received_at " +
            "from public.fixture_archive where channel=?", (rs, index) ->
            new ArchiveRow(rs.getString(1), rs.getString(2), rs.getString(3),
                rs.getObject(4, OffsetDateTime.class).toInstant().toString(), rs.getString(5),
                rs.getObject(6, OffsetDateTime.class).toInstant().toString()), ARCHIVE);
    }

    private static int compare(Cursor left, Cursor right) {
        int order = Instant.parse(left.getLastReceivedAt()).compareTo(Instant.parse(right.getLastReceivedAt()));
        return order == 0 ? left.getLastMutationId().compareTo(right.getLastMutationId()) : order;
    }

    record Row(String id, String payload, String receipt) {}
    record ArchiveRow(String id, String entity, String payload, String clientTs, String device, String receipt) {
        Cursor cursor() { return new Cursor(id, receipt); }
    }
}
