package readiness;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.maayo.spring.ChannelAuthorizer;
import dev.maayo.spring.MaayoRepository;
import dev.maayo.spring.api.MutationController;
import dev.maayo.spring.jpa.JpaMaayoRepository;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;

import java.nio.file.Files;
import java.nio.file.Path;
import java.security.Principal;
import java.sql.SQLException;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(classes = PopulatedMigrationTest.App.class)
@AutoConfigureMockMvc
class PopulatedMigrationTest {
    static final String PHASE = System.getenv("MAAYO_MIGRATION_PHASE");
    static final String CHANNEL = "org:synthetic-upgrade";
    static final String USER = "fixture-writer";
    static final String FIRST = "01MAAY00000000000000000001";
    static final String SECOND = "01MAAY00000000000000000002";
    static final String FOLLOWUP = "01MAAY00000000000000000003";

    @SpringBootConfiguration @EnableAutoConfiguration
    static class App {
        @Bean ChannelAuthorizer syntheticGrants() {
            return new ChannelAuthorizer() {
                @Override public boolean canPush(Principal principal, String channel) {
                    return !"rollback".equals(PHASE) && canPull(principal, channel);
                }

                @Override public boolean canPull(Principal principal, String channel) {
                    return principal != null && USER.equals(principal.getName()) && CHANNEL.equals(channel);
                }

                // The newer adapter calls this method. The old interface has no such member.
                public String resolveAuthorIdentityId(Principal principal, String channel) {
                    return canPush(principal, channel) ? USER : null;
                }
            };
        }
    }

    @Autowired MockMvc http;
    @Autowired JdbcTemplate jdbc;
    @Autowired MaayoRepository repository;
    @Autowired ObjectMapper json;

    @Test
    void exercisePublishedAdapterAgainstTheSamePopulatedDatabase() throws Exception {
        var jar = Path.of(MutationController.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        assertEquals(-1L, Files.mismatch(Path.of(System.getProperty("expected.jar")), jar));
        assertInstanceOf(JpaMaayoRepository.class, repository);
        assertEquals("maayo_synthetic", jdbc.queryForObject("select current_database()", String.class));
        assertEquals("C", jdbc.queryForObject(
            "select datcollate from pg_catalog.pg_database where datname = current_database()", String.class));
        var evidence = Path.of(System.getenv("MAAYO_MIGRATION_EVIDENCE"));
        switch (PHASE) {
            case "baseline" -> baseline(evidence);
            case "cutover" -> cutover(evidence);
            case "rollback" -> rollback(evidence);
            default -> fail("Unexpected fixture phase");
        }
    }

    private void baseline(Path evidence) throws Exception {
        assertEquals("fixture_owner", jdbc.queryForObject("select current_user", String.class));
        assertNull(jdbc.queryForObject("select to_regclass('public.maayo_replay_clock')::text", String.class));
        assertEquals(List.of(), rows());
        var push = push(mutation(FIRST, 7), mutation(SECOND, 3));
        assertEquals(List.of(FIRST, SECOND), ids(push.required("accepted")));
        var before = rows();
        assertEquals(List.of(FIRST, SECOND), before.stream().map(Row::id).toList());
        assertEquals(before.get(0).receipt(), before.get(1).receipt());
        assertEquals(List.of(7, 3), credits(before));
        JsonNode cursor;
        String cursorSource;
        try {
            var first = pull(null);
            assertEquals(List.of(FIRST), ids(first.required("mutations")));
            assertTrue(first.required("hasMore").booleanValue());
            cursor = first.required("cursor");
            assertEquals(FIRST, cursor.required("lastMutationId").textValue());
            assertEquals(before.get(0).receipt(), cursor.required("lastReceivedAt").textValue());
            cursorSource = "published adapter HTTP replay";
        } catch (Exception problem) {
            if (!hasSqlState(problem, "42P18")) throw problem;
            cursor = json.createObjectNode().put("lastMutationId", FIRST)
                .put("lastReceivedAt", before.get(0).receipt());
            cursorSource = "JDBC starting point for candidate-only replay; prior HTTP replay blocked by 42P18";
        }
        json.writeValue(evidence.resolve("baseline.json").toFile(), Map.of(
            "rows", before, "legacyAccepted", push.required("accepted"), "savedCursor", cursor,
            "cursorSource", cursorSource));
    }

    private void cutover(Path evidence) throws Exception {
        assertEquals("fixture_writer", jdbc.queryForObject("select current_user", String.class));
        var baseline = json.readTree(evidence.resolve("baseline.json").toFile());
        var before = rows();
        assertEquals(baseline.required("rows"), json.valueToTree(before));
        var highWater = before.get(1).receipt();
        assertEquals(highWater, clock());
        var duplicate = acceptOne(push(mutation(SECOND, 3)), SECOND);
        assertEquals(highWater, duplicate);
        assertEquals(before, rows());

        var appended = acceptOne(push(mutation(FOLLOWUP, 11)), FOLLOWUP);
        assertTrue(Instant.parse(appended).isAfter(Instant.parse(highWater)));
        assertEquals(appended, acceptOne(push(mutation(FOLLOWUP, 11)), FOLLOWUP));
        assertEquals(appended, clock());
        var durable = rows();
        assertEquals(3, durable.size());
        assertEquals(before, durable.subList(0, 2));
        assertEquals(new Row(FOLLOWUP, "{\"credit\":11}", appended), durable.get(2));

        var resumed = replay(baseline.required("savedCursor"));
        var fresh = replay(null);
        assertEquals(durable.subList(1, 3), resumed);
        assertEquals(durable, fresh);
        assertEquals(List.of(), replay(json.createObjectNode()
            .put("lastMutationId", FOLLOWUP).put("lastReceivedAt", appended)));
        json.writeValue(evidence.resolve("cutover.json").toFile(), Map.of(
            "rows", durable, "originalReceipt", duplicate, "newReceipt", appended, "clock", clock(),
            "resumed", resumed, "fresh", fresh));
    }

    private void rollback(Path evidence) throws Exception {
        assertEquals("fixture_reader", jdbc.queryForObject("select current_user", String.class));
        for (var table : List.of("maayo_mutations", "maayo_replay_clock")) {
            for (var privilege : List.of("INSERT", "UPDATE", "DELETE", "TRUNCATE")) {
                assertEquals(Boolean.FALSE, jdbc.queryForObject(
                    "select has_table_privilege(current_user, ?, ?)", Boolean.class, table, privilege));
            }
        }
        var baseline = json.readTree(evidence.resolve("baseline.json").toFile());
        var cutover = json.readTree(evidence.resolve("cutover.json").toFile());
        var durable = rows();
        assertEquals(cutover.required("rows"), json.valueToTree(durable));
        List<Row> fromPriorCursor;
        try {
            fromPriorCursor = replay(baseline.required("savedCursor"));
            var afterCutoverCursor = json.createObjectNode()
                .put("lastMutationId", FOLLOWUP).put("lastReceivedAt", cutover.required("newReceipt").textValue());
            assertEquals(List.of(), replay(afterCutoverCursor));
            assertEquals(durable, replay(null));
        } catch (Exception problem) {
            if (!hasSqlState(problem, "42P18")) throw problem;
            assertEquals(durable, rows());
            assertEquals(cutover.required("clock").textValue(), clock());
            json.writeValue(evidence.resolve("rollback.json").toFile(), Map.of(
                "mode", "old adapter read-only", "rows", durable, "clock", clock(),
                "replayStatus", "BLOCKED: PostgreSQL 42P18 from published 0.3.3 replay"));
            throw new AssertionError("Published 0.3.3 HTTP replay blocked by PostgreSQL 42P18", problem);
        }
        assertEquals(durable.subList(1, 3), fromPriorCursor);
        assertEquals(durable, rows());
        assertEquals(cutover.required("clock").textValue(), clock());
        json.writeValue(evidence.resolve("rollback.json").toFile(), Map.of(
            "mode", "old adapter read-only", "rows", durable, "clock", clock(), "resumed", fromPriorCursor));
        assertEquals("published adapter HTTP replay", baseline.required("cursorSource").textValue(),
            "Baseline cursor must come from the prior HTTP adapter for full qualification");
    }

    private boolean hasSqlState(Throwable problem, String state) {
        for (var cause = problem; cause != null; cause = cause.getCause()) {
            if (cause instanceof SQLException sql && state.equals(sql.getSQLState())) return true;
        }
        return false;
    }

    private List<Row> replay(JsonNode cursor) throws Exception {
        List<Row> result = new ArrayList<>();
        for (int page = 0; page < 5; page++) {
            var response = pull(cursor);
            var items = response.required("mutations");
            var next = response.required("cursor");
            assertTrue(items.size() <= 1);
            if (items.isEmpty()) {
                assertFalse(response.required("hasMore").booleanValue());
                return result;
            }
            assertNotEquals(cursor, next);
            var item = items.required(0);
            assertEquals(item.required("id").textValue(), next.required("lastMutationId").textValue());
            result.add(new Row(item.required("id").textValue(), item.required("payload").textValue(),
                next.required("lastReceivedAt").textValue()));
            if (!response.required("hasMore").booleanValue()) return result;
            cursor = next;
        }
        return fail("Replay exceeded bounded page count");
    }

    private JsonNode pull(JsonNode cursor) throws Exception {
        var request = get("/sync/changes").principal(() -> USER).param("channel", CHANNEL).param("limit", "1");
        if (cursor != null) request
            .param("since", cursor.required("lastReceivedAt").textValue())
            .param("lastMutationId", cursor.required("lastMutationId").textValue());
        return json.readTree(http.perform(request).andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
    }

    private JsonNode push(JsonNode... mutations) throws Exception {
        var body = json.createObjectNode();
        var items = body.putArray("mutations");
        for (var mutation : mutations) items.add(mutation);
        var response = json.readTree(http.perform(post("/sync/mutations").principal(() -> USER)
            .contentType("application/json").content(json.writeValueAsBytes(body)))
            .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        assertTrue(response.required("rejected").isEmpty());
        return response;
    }

    private JsonNode mutation(String id, int credit) {
        var mutation = json.createObjectNode().put("id", id).put("channel", CHANNEL)
            .put("entityType", "Account").put("entityId", "fixture-account")
            .put("op", "UPDATE").put("payload", "{\"credit\":" + credit + "}")
            .put("authorIdentityId", USER).put("deviceId", "fixture-device").put("clientTs", "2026-12-18T10:00:00Z");
        mutation.putArray("parentIds");
        return mutation;
    }

    private String acceptOne(JsonNode response, String id) {
        var accepted = response.required("accepted");
        assertEquals(List.of(id), ids(accepted));
        return accepted.required(0).required("receivedAt").textValue();
    }

    private List<String> ids(JsonNode entries) {
        List<String> result = new ArrayList<>();
        entries.forEach(entry -> result.add(entry.required("id").textValue()));
        return result;
    }

    private List<Integer> credits(List<Row> rows) throws Exception {
        List<Integer> result = new ArrayList<>();
        for (var row : rows) result.add(json.readTree(row.payload()).required("credit").intValue());
        return result;
    }

    private List<Row> rows() {
        return jdbc.query("select maayo_id, payload, received_at from maayo_mutations order by received_at, maayo_id",
            (rs, index) -> new Row(rs.getString(1), rs.getString(2),
                rs.getObject(3, OffsetDateTime.class).toInstant().toString()));
    }

    private String clock() {
        return jdbc.queryForObject("select last_received_at from maayo_replay_clock where id=1",
            OffsetDateTime.class).toInstant().toString();
    }

    record Row(String id, String payload, String receipt) {}
}
