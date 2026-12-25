package readiness;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.maayo.spring.ChannelAuthorizer;
import dev.maayo.spring.api.MutationController;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.JdbcTemplate;

import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.Principal;
import java.time.Duration;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest(classes = BrowserReplayTest.App.class,
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {
        "server.address=127.0.0.1",
        "spring.jpa.hibernate.ddl-auto=create-drop",
        "maayo.default-limit=1"
    })
class BrowserReplayTest {
    private static final String CHANNEL = "org:m2-credits";
    private static final String WRITER = "fixture-credit-writer";
    private static final String READER = "fixture-credit-reader";

    static final class CreditAuthorizer implements ChannelAuthorizer {
        @Override public boolean canPush(Principal principal, String channel) {
            return granted(principal, channel, WRITER);
        }

        @Override public boolean canPull(Principal principal, String channel) {
            return granted(principal, channel, READER);
        }

        @Override public String resolveAuthorIdentityId(Principal principal, String channel) {
            return canPush(principal, channel) ? WRITER : null;
        }

        private boolean granted(Principal principal, String channel, String identity) {
            return CHANNEL.equals(channel) && principal != null && identity.equals(principal.getName());
        }
    }

    @SpringBootConfiguration @EnableAutoConfiguration
    static class App {
        @Bean ChannelAuthorizer fixtureAuthorizer() {
            return new CreditAuthorizer();
        }

        @Bean Filter fixturePrincipalFilter() {
            // Two static, disposable loopback credentials. Each maps to exactly one route and role.
            return (request, response, chain) -> {
                var http = (HttpServletRequest) request;
                var token = http.getHeader("Authorization");
                Principal principal;
                if ("Bearer local-m2-writer".equals(token) && "POST".equals(http.getMethod())
                    && "/sync/mutations".equals(http.getRequestURI())) {
                    principal = () -> WRITER;
                } else if ("Bearer local-m2-reader".equals(token) && "GET".equals(http.getMethod())
                    && "/sync/changes".equals(http.getRequestURI())) {
                    principal = () -> READER;
                } else {
                    principal = null;
                }
                chain.doFilter(new HttpServletRequestWrapper(http) {
                    @Override public Principal getUserPrincipal() { return principal; }
                }, response);
            };
        }
    }

    @LocalServerPort int port;
    @Autowired JdbcTemplate jdbc;
    @Autowired ObjectMapper json;
    @Autowired ChannelAuthorizer authorizer;

    @Test
    void reloadResumesTiedReceiptPagesAndMatchesFreshCredits() throws Exception {
        var resolved = Path.of(MutationController.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        assertEquals(-1L, Files.mismatch(Path.of(System.getProperty("candidate.jar")), resolved));
        assertInstanceOf(CreditAuthorizer.class, authorizer);
        var database = jdbc.queryForObject("select version()", String.class);
        assertTrue(database.startsWith("PostgreSQL "));
        assertEquals("C", jdbc.queryForObject(
                "select datcollate from pg_catalog.pg_database where datname = current_database()", String.class));
        System.out.println(database);

        var batch = json.createArrayNode();
        var ids = List.of("\uE000", "\uD800\uDC00", "\uD800\uDC01", "\uD800\uDC02");
        var credits = List.of(7, 3, 11, 99);
        for (int index = 0; index < ids.size(); index++) {
            var payload = json.createObjectNode().put("credit", credits.get(index));
            var mutation = batch.addObject();
            mutation.put("id", ids.get(index));
            mutation.put("channel", CHANNEL);
            mutation.put("entityType", "Account");
            mutation.put("entityId", "fixture-account");
            mutation.put("op", "UPDATE");
            mutation.put("payload", json.writeValueAsString(payload));
            mutation.put("authorIdentityId", WRITER);
            mutation.put("deviceId", "fixture-writer-device");
            mutation.put("clientTs", "2026-12-18T10:00:00Z");
            mutation.putArray("parentIds");
        }
        var upstream = "http://127.0.0.1:" + port;
        var client = HttpClient.newHttpClient();
        HttpResponse<String> result = client.send(
            HttpRequest.newBuilder(URI.create(upstream + "/sync/mutations"))
                .header("Authorization", "Bearer local-m2-writer")
                .header("Content-Type", "application/json")
                .timeout(Duration.ofSeconds(5))
                .POST(HttpRequest.BodyPublishers.ofString(json.createObjectNode().set("mutations", batch).toString()))
                .build(),
            HttpResponse.BodyHandlers.ofString());
        assertEquals(200, result.statusCode(), result.body());
        var pushed = json.readTree(result.body());
        var accepted = pushed.required("accepted");
        assertEquals(4, accepted.size());
        assertTrue(pushed.required("rejected").isEmpty());
        var cutoffReceipt = accepted.get(2);
        var cutoffId = cutoffReceipt.required("id").textValue();
        var cutoffTime = cutoffReceipt.required("receivedAt").textValue();
        assertEquals(ids.get(2), cutoffId);

        // Unfenced upstream read through the packaged adapter before Chrome starts.
        // Instant.toString() emits ISO-8601 UTC without a '+' query delimiter.
        var tail = client.send(HttpRequest.newBuilder(URI.create(upstream
                + "/sync/changes?channel=org:m2-credits&limit=1&since=" + cutoffTime
                + "&lastMutationId=" + URLEncoder.encode(cutoffId, StandardCharsets.UTF_8)))
            .header("Authorization", "Bearer local-m2-reader")
            .timeout(Duration.ofSeconds(5)).GET().build(), HttpResponse.BodyHandlers.ofString());
        assertEquals(200, tail.statusCode(), tail.body());
        var tailPage = json.readTree(tail.body());
        assertEquals(1, tailPage.required("mutations").size());
        assertEquals(ids.get(3), tailPage.required("mutations").get(0).required("id").textValue());
        assertEquals(99, json.readTree(tailPage.required("mutations").get(0).required("payload").textValue())
            .required("credit").asInt());
        assertEquals(ids.get(3), tailPage.required("cursor").required("lastMutationId").textValue());
        assertEquals(cutoffTime, tailPage.required("cursor").required("lastReceivedAt").textValue());
        assertFalse(tailPage.required("hasMore").booleanValue());

        var resultFile = Path.of(System.getenv("MAAYO_RECOVERY_EVIDENCE"), "cutoff-browser-result.json").toAbsolutePath().normalize();
        Files.deleteIfExists(resultFile);
        var browser = new ProcessBuilder("node", "../m2-replay/exercise.mjs", upstream,
            resultFile.toString(), cutoffId, cutoffTime).inheritIO().start();
        try {
            assertTrue(browser.waitFor(75, TimeUnit.SECONDS), "Chrome fixture exceeded 75 seconds");
            assertEquals(0, browser.exitValue());
        } finally {
            if (browser.isAlive()) browser.destroyForcibly().waitFor();
        }

        var proof = json.readTree(resultFile.toFile());
        var stored = jdbc.query("""
                select maayo_id, payload, received_at from maayo_mutations
                where channel = ? order by received_at, maayo_id
                """, (rs, i) -> new Stored(rs.getString(1), rs.getString(2),
                    rs.getObject(3, OffsetDateTime.class).toInstant().toString()), CHANNEL);
        assertEquals(ids, stored.stream().map(Stored::id).toList());
        assertEquals(1, stored.stream().map(Stored::receipt).distinct().count());
        for (int index = 0; index < ids.size(); index++) {
            var saved = stored.get(index);
            assertEquals(saved.id(), accepted.get(index).required("id").textValue());
            assertEquals(saved.receipt(), accepted.get(index).required("receivedAt").textValue());
            assertEquals(credits.get(index), json.readTree(saved.payload()).required("credit").asInt());
        }
        var expectedCutoff = json.createObjectNode().put("lastMutationId", cutoffId)
            .put("lastReceivedAt", cutoffTime);
        assertEquals(expectedCutoff, proof.required("fixtureCutoff"));
        var pages = proof.required("pages");
        assertEquals(7, pages.size());
        for (int terminal : List.of(3, 6)) {
            assertEquals(expectedCutoff, pages.get(terminal).required("cursor"));
            assertTrue(pages.get(terminal).required("upstreamHasMore").booleanValue());
            assertFalse(pages.get(terminal).required("hasMore").booleanValue());
        }
        for (JsonNode page : pages) {
            var cursor = page.required("cursor");
            var durable = stored.stream()
                .filter(row -> row.id().equals(cursor.required("lastMutationId").textValue()))
                .findFirst().orElseThrow();
            assertEquals(durable.receipt(), cursor.required("lastReceivedAt").textValue());
        }
        assertEquals(proof.required("fresh"), proof.required("resumed"));
        var visible = stored.subList(0, 3);
        var suffix = stored.get(3);
        assertEquals(ids.get(3), suffix.id());
        var unfenced = tailPage.required("mutations").get(0);
        assertEquals(suffix.id(), unfenced.required("id").textValue());
        assertEquals(suffix.payload(), unfenced.required("payload").textValue());
        assertEquals(suffix.receipt(), tailPage.required("cursor").required("lastReceivedAt").textValue());

        for (String replica : List.of("resumed", "fresh")) {
            var state = proof.required(replica);
            var history = state.required("history");
            assertEquals(visible.size(), history.size());
            var applied = state.required("account").required("applied");
            assertEquals(visible.size(), applied.size());
            var payloadsById = new java.util.HashMap<String, String>();
            history.forEach(row -> payloadsById.put(row.required("id").textValue(), row.required("payload").textValue()));
            assertEquals(visible.size(), payloadsById.size());
            for (int index = 0; index < visible.size(); index++) {
                var expected = visible.get(index);
                assertEquals(expected.payload(), payloadsById.get(expected.id()));
                assertEquals(expected.id(), applied.get(index).textValue());
            }
        }
        var backend = json.createObjectNode();
        backend.set("unfencedTail", tailPage);
        backend.set("stored", json.valueToTree(stored));
        Files.writeString(resultFile.resolveSibling("cutoff-backend-receipts.json"),
            json.writerWithDefaultPrettyPrinter().writeValueAsString(backend));
    }

    record Stored(String id, String payload, String receipt) {}
}
