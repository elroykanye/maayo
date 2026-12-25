package readiness;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.maayo.spring.api.MutationController;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.OffsetDateTime;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest(classes = BrowserUpgradeTest.App.class,
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {"server.address=127.0.0.1", "spring.jpa.hibernate.ddl-auto=create-drop"})
class BrowserUpgradeTest {
    @SpringBootConfiguration @EnableAutoConfiguration
    static class App {}

    @LocalServerPort int port;
    @Autowired JdbcTemplate jdbc;
    @Autowired ObjectMapper json;

    @Test
    void chromiumUpgradesOfflineAndReplaysThroughTheInstalledSpringJar() throws Exception {
        var resolved = Path.of(MutationController.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        assertEquals(-1L, Files.mismatch(Path.of(System.getProperty("candidate.jar")), resolved));
        assertTrue(jdbc.queryForObject("select version()", String.class).startsWith("PostgreSQL "));
        var evidence = System.getenv().getOrDefault("MAAYO_BROWSER_EVIDENCE_DIR", "..");
        var result = Path.of(evidence, "browser-result.json").toAbsolutePath().normalize();
        Files.deleteIfExists(result);
        var browser = new ProcessBuilder("node", "../exercise.mjs", "http://127.0.0.1:" + port,
            result.toString()).inheritIO().start();
        try {
            assertTrue(browser.waitFor(75, TimeUnit.SECONDS), "Chromium fixture exceeded 75 seconds");
            assertEquals(0, browser.exitValue());
        } finally {
            if (browser.isAlive()) browser.destroyForcibly().waitFor();
        }

        var proof = json.readTree(result.toFile());
        var rows = jdbc.query("select maayo_id, payload, received_at from maayo_mutations where channel = ? order by maayo_id",
            (rs, i) -> new String[]{rs.getString(1), rs.getString(2), rs.getObject(3, OffsetDateTime.class).toInstant().toString()},
            "org:m1");
        assertEquals(2, rows.size());
        var reconciled = new TreeMap<String, Map<String, String>>();
        for (var saved : rows) {
            var expected = proof.path("mutations").path(saved[0]);
            assertEquals(expected.path("payload").textValue(), saved[1]);
            assertEquals(expected.path("receipt").textValue(), saved[2]);
            reconciled.put(saved[0], Map.of("payload", saved[1], "receipt", saved[2]));
        }
        json.writeValue(result.resolveSibling("jdbc-result.json").toFile(), reconciled);
    }
}
