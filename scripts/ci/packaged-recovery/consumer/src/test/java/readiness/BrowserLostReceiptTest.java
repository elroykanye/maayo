package readiness;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.maayo.spring.ChannelAuthorizer;
import dev.maayo.spring.MaayoRepository;
import dev.maayo.spring.SavedMutation;
import dev.maayo.spring.api.Mutation;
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
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import javax.sql.DataSource;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.Principal;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest(classes = BrowserLostReceiptTest.App.class,
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {"server.address=127.0.0.1", "spring.jpa.hibernate.ddl-auto=none"})
class BrowserLostReceiptTest {
    private static final String CHANNEL = "org:m2-lost-credit";
    private static final String USER = "fixture-credit-user";

    @SpringBootConfiguration @EnableAutoConfiguration
    static class App {
        @Bean CreditStore fixtureCreditStore(DataSource dataSource, JdbcTemplate jdbc, ObjectMapper json) {
            return new CreditStore(jdbc, json, new TransactionTemplate(new DataSourceTransactionManager(dataSource)));
        }

        @Bean ChannelAuthorizer fixtureCreditAuthorizer() {
            return new ChannelAuthorizer() {
                @Override public boolean canPush(Principal principal, String channel) { return allowed(principal, channel); }
                @Override public boolean canPull(Principal principal, String channel) { return allowed(principal, channel); }
                @Override public String resolveAuthorIdentityId(Principal principal, String channel) {
                    return allowed(principal, channel) ? USER : null;
                }

                private boolean allowed(Principal principal, String channel) {
                    return CHANNEL.equals(channel) && principal != null && USER.equals(principal.getName());
                }
            };
        }

        @Bean Filter fixtureCreditPrincipal() {
            return (request, response, chain) -> {
                var http = (HttpServletRequest) request;
                var authorized = "Bearer local-m2-credit-user".equals(http.getHeader("Authorization"));
                chain.doFilter(new HttpServletRequestWrapper(http) {
                    @Override public Principal getUserPrincipal() {
                        return authorized ? () -> USER : null;
                    }
                }, response);
            };
        }

        @Bean CommittedCreditEndpoint fixtureCommittedCredit(CreditStore store) {
            return new CommittedCreditEndpoint(store);
        }
    }

    @RestController
    static class CommittedCreditEndpoint {
        private final CreditStore store;

        CommittedCreditEndpoint(CreditStore store) {
            this.store = store;
        }

        // Test-only evidence from a separate request/JDBC transaction.
        @GetMapping("/fixture/committed-credit")
        CreditState committedCredit() {
            return store.state();
        }
    }

    static final class CreditStore implements MaayoRepository {
        private final JdbcTemplate jdbc;
        private final ObjectMapper json;
        private final TransactionTemplate transaction;

        CreditStore(JdbcTemplate jdbc, ObjectMapper json, TransactionTemplate transaction) {
            this.jdbc = jdbc;
            this.json = json;
            this.transaction = transaction;
        }

        void seed() {
            jdbc.execute("""
                create table fixture_credit_log (
                    id text primary key, channel text not null, body text not null,
                    received_at timestamptz not null default clock_timestamp()
                )
                """);
            jdbc.execute("""
                create table fixture_accounts (
                    id text primary key, balance integer not null, applications integer not null
                )
                """);
            jdbc.update("insert into fixture_accounts values ('account-1', 0, 0)");
        }

        @Override public List<SavedMutation> insertOrRead(List<Mutation> mutations) {
            return Objects.requireNonNull(transaction.execute(status -> mutations.stream().map(mutation -> {
                int inserted = jdbc.update("""
                    insert into fixture_credit_log (id, channel, body) values (?, ?, ?)
                    on conflict (id) do nothing
                    """, mutation.getId(), mutation.getChannel(), serialize(mutation));
                if (inserted == 1) {
                    int updated = jdbc.update("""
                        update fixture_accounts set balance = balance + ?, applications = applications + 1 where id = ?
                        """, credit(mutation.getPayload()), mutation.getEntityId());
                    if (updated != 1) throw new IllegalStateException("Fixture account does not exist");
                }
                return jdbc.queryForObject("select body, received_at from fixture_credit_log where id = ?",
                    saved(), mutation.getId());
            }).toList()));
        }

        @Override public List<SavedMutation> findChanges(String channel, Instant since, int limit) {
            return findChanges(channel, since, null, limit);
        }

        @Override public List<SavedMutation> findChanges(String channel, Instant since, String lastId, int limit) {
            if (since == null) {
                return jdbc.query("""
                    select body, received_at from fixture_credit_log where channel = ?
                    order by received_at, id limit ?
                    """, saved(), channel, limit);
            }
            var offset = since.atOffset(ZoneOffset.UTC);
            return jdbc.query("""
                select body, received_at from fixture_credit_log where channel = ?
                and (received_at > ? or (received_at = ? and id > ?))
                order by received_at, id limit ?
                """, saved(), channel, offset, offset, lastId == null ? "" : lastId, limit);
        }

        CreditState state() {
            var rows = jdbc.query("select body, received_at from fixture_credit_log", saved());
            var account = jdbc.queryForObject("select balance, applications from fixture_accounts where id = 'account-1'",
                (row, index) -> new int[]{row.getInt(1), row.getInt(2)});
            var original = rows.size() == 1 ? rows.get(0) : null;
            return new CreditState(rows.size(), account[0], account[1], original == null ? null : original.getMutation().getId(),
                original == null ? null : original.getMutation().getPayload(),
                original == null ? null : original.getReceivedAt().toString());
        }

        private RowMapper<SavedMutation> saved() {
            return (row, index) -> {
                try {
                    return new SavedMutation(json.readValue(row.getString("body"), Mutation.class),
                        row.getObject("received_at", OffsetDateTime.class).toInstant());
                } catch (JsonProcessingException exception) {
                    throw new IllegalStateException("Invalid fixture mutation", exception);
                }
            };
        }

        private String serialize(Mutation mutation) {
            try {
                return json.writeValueAsString(mutation);
            } catch (JsonProcessingException exception) {
                throw new IllegalArgumentException("Invalid fixture mutation", exception);
            }
        }

        private int credit(String payload) {
            try {
                return json.readTree(payload).required("credit").intValue();
            } catch (JsonProcessingException exception) {
                throw new IllegalArgumentException("Invalid fixture credit", exception);
            }
        }
    }

    record CreditState(int mutations, int balance, int applications, String id, String payload, String receipt) {}

    @LocalServerPort int port;
    @Autowired JdbcTemplate jdbc;
    @Autowired ObjectMapper json;
    @Autowired CreditStore store;

    @Test
    void browserRetriesLostReceiptAndCreditsApplicationOnce() throws Exception {
        var resolved = Path.of(MutationController.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        assertEquals(-1L, Files.mismatch(Path.of(System.getProperty("candidate.jar")), resolved));
        var database = jdbc.queryForObject("select version()", String.class);
        assertTrue(database.startsWith("PostgreSQL "));
        System.out.println(database);
        store.seed();
        assertEquals(new CreditState(0, 0, 0, null, null, null), store.state());

        var evidence = Path.of(System.getenv("MAAYO_RECOVERY_EVIDENCE"), "browser-result.json").toAbsolutePath().normalize();
        Files.deleteIfExists(evidence);
        var browser = new ProcessBuilder("node", "../m2-lost-response/exercise.mjs",
            "http://127.0.0.1:" + port, evidence.toString()).inheritIO().start();
        try {
            assertTrue(browser.waitFor(60, TimeUnit.SECONDS), "Chrome fixture exceeded 60 seconds");
            assertEquals(0, browser.exitValue());
        } finally {
            if (browser.isAlive()) browser.destroyForcibly().waitFor();
        }
        var proof = json.readTree(evidence.toFile());
        var committedBeforeLoss = json.treeToValue(proof.required("committedBeforeLoss"), CreditState.class);
        var finalState = store.state();
        assertEquals(committedBeforeLoss, finalState);
        assertEquals(1, committedBeforeLoss.mutations());
        assertEquals(1, committedBeforeLoss.applications());
        assertEquals(7, committedBeforeLoss.balance());
        assertEquals(7, json.readTree(committedBeforeLoss.payload()).required("credit").intValue());
        assertEquals(committedBeforeLoss.id(), proof.required("id").textValue());
        assertEquals(committedBeforeLoss.receipt(), proof.required("receipt").textValue());
        json.writeValue(evidence.resolveSibling("jdbc-state.json").toFile(), finalState);
    }
}
