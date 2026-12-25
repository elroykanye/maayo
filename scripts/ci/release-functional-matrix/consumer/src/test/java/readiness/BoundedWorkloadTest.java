package readiness;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.maayo.spring.api.MutationController;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import jakarta.servlet.Filter;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.stream.IntStream;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest(classes = BoundedWorkloadTest.App.class,
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {
        "server.address=127.0.0.1",
        "spring.jpa.hibernate.ddl-auto=create-drop",
        "spring.datasource.hikari.maximum-pool-size=4",
        "spring.datasource.hikari.minimum-idle=1"
    })
class BoundedWorkloadTest {
    private static final String CHANNEL = "org:m3-baseline";
    private static final long MIB = 1024L * 1024;

    @SpringBootConfiguration @EnableAutoConfiguration @Import({PushTiming.BodyBoundaries.class, ColdStageProbe.class})
    static class App {
        @Bean FilterRegistrationBean<Filter> fixturePushFilter(BoundedWorkloadTest.TraceHolder holder) {
            return holder.filter();
        }

        @Bean TraceHolder fixtureTraceHolder() {
            return new TraceHolder();
        }
    }

    static final class TraceHolder {
        private volatile PushTiming current;

        PushTiming current() { return current; }

        FilterRegistrationBean<Filter> filter() {
            // The delegate is replaced between cold and warm profiles.
            Filter filter = (request, response, chain) -> {
                var selected = current;
                if (selected == null) chain.doFilter(request, response);
                else selected.deliver(request, response, chain);
            };
            var registration = new FilterRegistrationBean<>(filter);
            registration.addUrlPatterns("/sync/mutations");
            registration.setOrder(org.springframework.core.Ordered.HIGHEST_PRECEDENCE);
            return registration;
        }
    }

    @LocalServerPort int port;
    @Autowired JdbcTemplate jdbc;
    @Autowired ObjectMapper json;
    @Autowired TraceHolder holder;

    private HttpClient http;
    private long timeOrigin;
    private final AtomicInteger pullOrdinal = new AtomicInteger();
    private final ReadinessAccounting.FirstWrite[] firstWrites = new ReadinessAccounting.FirstWrite[2];
    private final Map<String, String> originals = new ConcurrentHashMap<>();
    private final ConcurrentLinkedQueue<Acknowledgement> acknowledgements = new ConcurrentLinkedQueue<>();
    private final ConcurrentLinkedQueue<RequestSample> requests = new ConcurrentLinkedQueue<>();
    private final ConcurrentLinkedQueue<Double> scheduleDelay = new ConcurrentLinkedQueue<>();
    private final List<LagSample> replayAge = new ArrayList<>();
    private final List<ResourceSample> resources = new ArrayList<>();

    @Test
    void steadyAndQueuedReconnectReconcileAllReceiptsAndEffects() throws Exception {
        var artifact = Path.of(MutationController.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        assertEquals(-1L, Files.mismatch(Path.of(System.getProperty("candidate.jar")), artifact));
        var database = jdbc.queryForObject("select version()", String.class);
        assertTrue(database.startsWith("PostgreSQL "));
        assertTrue(Runtime.getRuntime().maxMemory() <= 512 * MIB);

        assertEquals("github-hosted-functional", System.getenv("MAAYO_M3_MODE"));
        var evidence = Path.of(System.getenv("MAAYO_M3_EVIDENCE_DIR"));
        jdbc.execute("""
            create table fixture_credit_effects (
                replica text not null,
                mutation_id text not null,
                credit integer not null,
                receipt timestamptz not null,
                primary key (replica, mutation_id)
            )
            """);
        String probeMode = System.getenv().getOrDefault("MAAYO_M3_READINESS_PROBE", "off");
        assertTrue(List.of("on", "off").contains(probeMode), "Expected readiness probe mode on or off");
        assertEquals("off", probeMode);
        var cold = runProfile("cold", database, evidence.resolve("cold.json"), false, 12);
        assertEquals("maayo_m3", jdbc.queryForObject("select current_database()", String.class));
        jdbc.execute("truncate fixture_credit_effects, maayo_mutations, maayo_replay_clock");
        var warm = runProfile("warm", database, evidence.resolve("warm.json"), false, 12);
        jdbc.execute("truncate fixture_credit_effects, maayo_mutations, maayo_replay_clock");
        var sustained = runProfile("sustained", database, evidence.resolve("sustained.json"), false, 240);
        json.writeValue(evidence.resolve("recorder-calibration.json").toFile(), PushTiming.calibrate());
        json.writeValue(evidence.resolve("diagnostic-overhead.json").toFile(), PushTiming.calibrateDiagnostic());
        assertAll("Release-form workload matrix",
            () -> verifyThresholds("cold", cold),
            () -> verifyThresholds("warm", warm),
            () -> verifyThresholds("sustained", sustained));
    }

    private RunLimits runProfile(String startState, String database, Path output, boolean probeEnabled, int writesPerProducer)
        throws Exception {
        var timing = new PushTiming(startState);
        holder.current = timing;
        originals.clear();
        acknowledgements.clear();
        requests.clear();
        scheduleDelay.clear();
        replayAge.clear();
        resources.clear();
        // Both profiles get a new client and connections. Only the already-started
        // Spring process, its connection pool and the PostgreSQL process stay warm.
        http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(1)).build();
        var expected = new TreeMap<String, Integer>();
        int steadyCount = writesPerProducer * 2;
        int originalCount = steadyCount + 12;
        int duplicateCount = steadyCount / 4 + 12;
        int pushCount = steadyCount + steadyCount / 4 + 4;
        boolean online = writesPerProducer > 12;
        IntStream.rangeClosed(1, originalCount).forEach(number -> expected.put(id(number), number));
        var resumed = new Replica("resumed", originalCount);
        var fresh = new Replica("fresh", originalCount);
        var executor = Executors.newFixedThreadPool(online ? 3 : 2);
        var startedAt = Instant.now();
        long started = System.nanoTime();
        timeOrigin = started;
        pullOrdinal.set(0);
        double drainMs;
        long reconnect;
        double steadyMs;
        // Both first offers exist before the probe. Release them together after readiness.
        firstWrites[0] = null;
        firstWrites[1] = null;
        try {
            guard("before-steady");
            long offered = System.nanoTime();
            if (probeEnabled) probeReadiness(output.resolveSibling(startState + "-readiness-probe.json"), offered);
            long admitted = System.nanoTime();
            long steadyStart = admitted + TimeUnit.MILLISECONDS.toNanos(100);
            var writing = new AtomicBoolean(true);
            var follower = online ? executor.submit(() -> {
                int cycles = 0;
                while (writing.get()) {
                    if (cycles++ % 10 == 0) guard("steady-online-sample");
                    resumed.replay("steady-online");
                    TimeUnit.SECONDS.sleep(1);
                }
                return null;
            }) : null;
            try {
                runPair(executor, writesPerProducer / 2L + 30,
                    () -> steady(1, steadyStart, offered, admitted, writesPerProducer),
                    () -> steady(2, steadyStart, offered, admitted, writesPerProducer));
            } finally {
                writing.set(false);
            }
            if (follower != null) follower.get(10, TimeUnit.SECONDS);
            steadyMs = elapsed(steadyStart);
            assertEquals(steadyCount, originals.size());
            resumed.replay("steady-catch-up");
            assertEquals(steadyCount, resumed.seen.size());
            assertEquals(id(steadyCount), jdbc.queryForObject(
                "select max(mutation_id) from fixture_credit_effects where replica='resumed'", String.class));

            var leftQueue = reconnectQueue(steadyCount + 1);
            var rightQueue = reconnectQueue(steadyCount + 2);
            guard("before-queue-pause");
            long queuedAt = System.nanoTime();
            Thread.sleep(2000);
            reconnect = System.nanoTime();
            runPair(executor, 12, () -> push("reconnect", "primary", leftQueue, queuedAt, System.nanoTime(), null),
                () -> push("reconnect", "primary", rightQueue, queuedAt, System.nanoTime(), null));
            drainMs = elapsed(reconnect);
            runPair(executor, 12, () -> push("reconnect-retry", "duplicate", leftQueue),
                () -> push("reconnect-retry", "duplicate", rightQueue));

            guard("before-final-replay");
            resumed.replay("resumed-catch-up");
            fresh.replay("fresh-replay");
            assertTrue(resumed.replay("terminal-check").isEmpty());
            guard("after-final-replay");
        } finally {
            executor.shutdownNow();
            assertTrue(executor.awaitTermination(3, TimeUnit.SECONDS));
            timing.write(json, output.resolveSibling(startState + "-timing.json"), startState);
            json.writeValue(output.resolveSibling(startState + "-raw-progress.json").toFile(),
                Map.of("requests", requests, "acknowledgements", acknowledgements, "replays", replayAge,
                    "resources", resources, "scheduleDelayMillis", scheduleDelay));
        }
        var totalMs = elapsed(started);
        json.writeValue(output.resolveSibling(startState + "-first-writes.json").toFile(),
            Map.of("probeEnabled", probeEnabled, "firstWrites",
                ReadinessAccounting.requirePair(firstWrites[0], firstWrites[1])));

        assertEquals(originalCount, originals.size());
        assertEquals(originalCount + duplicateCount, acknowledgements.size());
        assertEquals(duplicateCount, acknowledgements.stream().filter(item -> item.kind().equals("duplicate")).count());
        assertEquals(originalCount * 2, replayAge.size());
        if (!online) assertEquals(73, requests.stream().filter(sample -> sample.operation().equals("pull")).count());
        assertEquals(pushCount, requests.stream().filter(sample -> sample.operation().equals("push")).count());
        assertEquals(steadyCount, scheduleDelay.size());

        var stored = jdbc.query("""
                select maayo_id, payload, received_at from maayo_mutations
                where channel = ? order by maayo_id
                """, (row, index) -> new MutationRow(row.getString(1), row.getString(2),
                    row.getObject(3, OffsetDateTime.class).toInstant().toString()), CHANNEL);
        assertEquals(new ArrayList<>(expected.keySet()), stored.stream().map(MutationRow::id).toList());
        for (var saved : stored) {
            assertEquals(expected.get(saved.id()).intValue(), credit(saved.payload()));
            assertEquals(originals.get(saved.id()), saved.receipt());
        }
        assertEquals(expected, resumed.seen);
        assertEquals(expected, fresh.seen);
        var effects = jdbc.query("""
                select replica, mutation_id, credit, receipt from fixture_credit_effects
                order by replica, mutation_id
                """, (row, index) -> new Effect(row.getString(1), row.getString(2), row.getInt(3),
                    row.getObject(4, OffsetDateTime.class).toInstant().toString()));
        assertEquals(originalCount * 2, effects.size());
        for (String replica : List.of("resumed", "fresh")) {
            var ledger = effects.stream().filter(effect -> effect.replica().equals(replica)).toList();
            assertEquals(new ArrayList<>(expected.keySet()), ledger.stream().map(Effect::id).toList());
            assertEquals(originalCount * (originalCount + 1) / 2, ledger.stream().mapToInt(Effect::credit).sum());
            for (var effect : ledger) {
                assertEquals(expected.get(effect.id()).intValue(), effect.credit());
                assertEquals(originals.get(effect.id()), effect.receipt());
            }
        }

        var push = percentile(requests.stream().filter(sample -> sample.operation().equals("push"))
            .map(RequestSample::millis).toList());
        var pull = percentile(requests.stream().filter(sample -> sample.operation().equals("pull"))
            .map(RequestSample::millis).toList());
        var ageByPhase = new TreeMap<String, Percentiles>();
        for (String phase : replayAge.stream().map(LagSample::phase).distinct().sorted().toList()) {
            ageByPhase.put(phase, percentile(replayAge.stream().filter(sample -> sample.phase().equals(phase))
                .map(LagSample::millis).toList()));
        }
        var delay = percentile(new ArrayList<>(scheduleDelay));
        var summary = new TreeMap<String, Object>();
        summary.put("database", database);
        summary.put("scope", "github-hosted-functional");
        summary.put("startState", startState);
        summary.put("startedAt", startedAt.toString());
        summary.put("finishedAt", Instant.now().toString());
        summary.put("springPid", ProcessHandle.current().pid());
        summary.put("acceptedOriginals", originals.size());
        summary.put("duplicateReceipts", acknowledgements.size() - originals.size());
        summary.put("replayedReceipts", replayAge.size());
        summary.put("durableEffects", effects.size());
        summary.put("steadyMillis", steadyMs);
        summary.put("reconnectDrainMillis", drainMs);
        summary.put("reconnectReleasedAtNs", reconnect - timeOrigin);
        summary.put("workloadMillis", totalMs);
        summary.put("pushMillis", push);
        summary.put("pullMillis", pull);
        summary.put("startDelayMillis", delay);
        summary.put("replayAgeMillisByPhase", ageByPhase);
        summary.put("resources", resources);
        summary.put("steadyOffers", steadyCount);
        summary.put("intervalMillisPerProducer", 500);
        summary.put("payloadEncoding", "JSON credit integer with fixture ordinal");
        summary.put("modeledClients", 2);
        summary.put("concurrentReplay", online);
        var evidence = Map.of("summary", summary, "requestSamples", requests, "scheduleDelayMillis", scheduleDelay,
            "acknowledgements", acknowledgements, "storedMutations", stored, "replayedReceipts", replayAge,
            "durableEffects", effects, "snapshots", Map.of("resumed", resumed.seen, "fresh", fresh.seen));
        json.writerWithDefaultPrettyPrinter().writeValue(output.toFile(), evidence);
        System.out.println(json.writeValueAsString(summary));

        return new RunLimits(push, pull, delay, drainMs);
    }

    private void verifyThresholds(String startState, RunLimits limits) {
        assertAll(startState,
            () -> assertTrue(limits.push().p95() <= 500, "Push p95 exceeded 500 ms"),
            () -> assertTrue(limits.pull().p95() <= 500, "Pull p95 exceeded 500 ms"),
            () -> assertTrue(Math.max(limits.push().max(), limits.pull().max()) <= 2000, "Request exceeded 2 s"),
            () -> assertTrue(limits.delay().max() <= 500, "Scheduled write started more than 500 ms late"),
            () -> assertTrue(limits.drainMs() <= 2000, "Reconnection queue took more than 2 s to acknowledge"));
    }

    private void steady(int initial, long start, long offered, long admitted, int writesPerProducer) throws Exception {
        for (int index = 0; index < writesPerProducer; index++) {
            long scheduled = start + TimeUnit.MILLISECONDS.toNanos(500L * index);
            long remaining = scheduled - System.nanoTime();
            if (remaining > 0) TimeUnit.NANOSECONDS.sleep(remaining);
            long awake = System.nanoTime();
            scheduleDelay.add((awake - scheduled) / 1_000_000.0);
            var number = initial + 2 * index;
            var batch = List.of(number);
            var firstOffer = index == 0 ? new ReadinessAccounting.Offer(initial, offered, admitted) : null;
            push("steady", "primary", batch, scheduled, awake, firstOffer);
            if ((index + 1) % 4 == 0) push("steady-retry", "duplicate", batch);
        }
    }

    private List<Integer> reconnectQueue(int initial) {
        return IntStream.range(0, 6).map(index -> initial + 2 * index).boxed().toList();
    }

    private void push(String phase, String kind, List<Integer> numbers) throws Exception {
        push(phase, kind, numbers, null, null, null);
    }

    private void push(String phase, String kind, List<Integer> numbers, Long scheduled, Long awake,
                      ReadinessAccounting.Offer firstOffer) throws Exception {
        var timing = holder.current;
        var traceId = timing.open(scheduled, awake);
        var body = json.createObjectNode();
        var batch = body.putArray("mutations");
        for (int number : numbers) {
            var mutation = batch.addObject();
            mutation.put("id", id(number));
            mutation.put("channel", CHANNEL);
            mutation.put("entityType", "Account");
            mutation.put("entityId", "fixture-account");
            mutation.put("op", "UPDATE");
            mutation.put("payload", json.createObjectNode().put("credit", number).toString());
            mutation.put("authorIdentityId", "baseline-user");
            mutation.put("deviceId", "producer-" + (number % 2));
            mutation.put("clientTs", "2026-12-18T11:00:00Z");
            mutation.putArray("parentIds");
        }
        var reply = request("push", phase, builder("/sync/mutations")
            .header("Content-Type", "application/json")
            .header(PushTiming.HEADER, traceId)
            .POST(HttpRequest.BodyPublishers.ofString(body.toString())).build(), traceId, firstOffer, scheduled);
        var accepted = reply.required("accepted");
        assertEquals(numbers.size(), accepted.size());
        assertTrue(reply.required("rejected").isEmpty());
        for (int index = 0; index < numbers.size(); index++) {
            var receipt = accepted.get(index);
            var key = receipt.required("id").textValue();
            var timestamp = receipt.required("receivedAt").textValue();
            assertEquals(id(numbers.get(index)), key);
            assertNotNull(Instant.parse(timestamp));
            if (kind.equals("primary")) {
                assertNull(originals.putIfAbsent(key, timestamp));
            } else {
                assertEquals(originals.get(key), timestamp);
            }
            acknowledgements.add(new Acknowledgement(phase, kind, key, timestamp, traceId));
        }
    }

    private final class Replica {
        private final String name;
        private final Map<String, Integer> seen = new TreeMap<>();
        private String lastId;
        private String since;
        private final int total;

        Replica(String name, int total) {
            this.name = name;
            this.total = total;
        }

        List<String> replay(String phase) throws Exception {
            var observed = new ArrayList<String>();
            for (int page = 0; page <= total; page++) {
                var query = "/sync/changes?channel=" + encode(CHANNEL) + "&limit=1";
                if (lastId != null) query += "&since=" + encode(since) + "&lastMutationId=" + encode(lastId);
                var reply = request("pull", phase, builder(query).GET().build());
                assertEquals(CHANNEL, reply.required("channel").textValue());
                var entries = reply.required("mutations");
                assertTrue(entries.size() <= 1);
                if (!entries.isEmpty()) {
                    var mutation = entries.get(0);
                    var cursor = reply.required("cursor");
                    var key = mutation.required("id").textValue();
                    var receipt = cursor.required("lastReceivedAt").textValue();
                    var instant = Instant.parse(receipt);
                    assertEquals(key, cursor.required("lastMutationId").textValue());
                    // Live replay can see a committed row before the producer records its ACK.
                    // Final ledger reconciliation checks every replay against that exact ACK.
                    if (since != null) {
                        int order = instant.compareTo(Instant.parse(since));
                        assertTrue(order > 0 || (order == 0 && key.compareTo(lastId) > 0),
                            "Compound replay cursor failed to advance");
                    }
                    var value = credit(mutation.required("payload").textValue());
                    assertNull(seen.putIfAbsent(key, value), "Mutation replayed twice by " + name);
                    assertEquals(1, jdbc.update("""
                        insert into fixture_credit_effects (replica, mutation_id, credit, receipt)
                        values (?, ?, ?, ?)
                        """, name, key, value, OffsetDateTime.parse(receipt)));
                    replayAge.add(new LagSample(name, phase, key, receipt, mutation.required("payload").textValue(),
                        Duration.between(instant, Instant.now()).toNanos() / 1_000_000.0));
                    observed.add(key);
                    lastId = key;
                    since = receipt;
                }
                if (!reply.required("hasMore").booleanValue()) return observed;
                assertFalse(entries.isEmpty(), "Empty nonterminal page");
            }
            throw new AssertionError("Replay exceeded bounded page count");
        }
    }

    private void guard(String phase) throws Exception {
        var memory = procValue(Path.of("/proc/meminfo"), "MemAvailable:");
        var peakRss = procValue(Path.of("/proc/self/status"), "VmHWM:");
        var disk = Files.getFileStore(Path.of(".")).getUsableSpace();
        var databaseBytes = jdbc.queryForObject("select pg_database_size(current_database())", Long.class);
        var cpuMillis = ProcessHandle.current().info().totalCpuDuration().orElseThrow().toMillis();
        var hostLoad = Double.parseDouble(Files.readString(Path.of("/proc/loadavg")).split(" ")[0]);
        resources.add(new ResourceSample(phase, memory, peakRss, cpuMillis, hostLoad, disk, databaseBytes));
        assertTrue(memory >= 4 * 1024L * 1024, "Host available memory below 4 GiB");
        assertTrue(disk >= 4 * 1024 * MIB, "CI-only free space below 4 GiB");
        assertTrue(databaseBytes <= 128 * MIB, "Database exceeded 128 MiB");
    }

    private static long procValue(Path path, String field) throws Exception {
        return Files.readAllLines(path).stream().filter(line -> line.startsWith(field))
            .map(line -> line.trim().split("\\s+")[1]).mapToLong(Long::parseLong).findFirst().orElseThrow();
    }

    private void probeReadiness(Path evidence, long offered) throws Exception {
        // This separate client never pools a connection for a measured push.
        var probeClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(1)).build();
        var request = builder("/sync/changes?channel=" + encode(CHANNEL) + "&limit=1").GET().build();
        int status = 0;
        boolean validated = false;
        long start = System.nanoTime();
        try {
            var response = probeClient.send(request, HttpResponse.BodyHandlers.ofString());
            status = response.statusCode();
            assertEquals(200, status);
            var reply = json.readTree(response.body());
            assertEquals(CHANNEL, reply.required("channel").textValue());
            assertTrue(reply.required("mutations").isArray());
            assertTrue(reply.required("mutations").isEmpty());
            assertTrue(reply.required("hasMore").isBoolean());
            assertFalse(reply.required("hasMore").booleanValue());
            validated = true;
        } finally {
            json.writeValue(evidence.toFile(),
                ReadinessAccounting.probe(1, offered, start, System.nanoTime(), status, validated));
        }
    }

    private HttpRequest.Builder builder(String route) {
        return HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + route)).timeout(Duration.ofSeconds(2));
    }

    private JsonNode request(String operation, String phase, HttpRequest request) throws Exception {
        return request(operation, phase, request, null, null, null);
    }

    private JsonNode request(String operation, String phase, HttpRequest request, String traceId,
                             ReadinessAccounting.Offer firstOffer, Long scheduled) throws Exception {
        var timing = holder.current;
        var delegate = HttpResponse.BodyHandlers.ofString();
        HttpResponse.BodyHandler<String> handler = traceId == null ? delegate : info -> {
            timing.mark(traceId, "client_headers", System.nanoTime());
            return delegate.apply(info);
        };
        long start = System.nanoTime();
        if (traceId != null) timing.mark(traceId, "client_send", start);
        var response = http.send(request, handler);
        long read = System.nanoTime();
        if (traceId != null) timing.complete(traceId, read, response.statusCode());
        var id = traceId == null ? "pull-" + pullOrdinal.incrementAndGet() : traceId;
        long offeredAt = firstOffer != null ? firstOffer.offered() : scheduled == null ? start : scheduled;
        requests.add(new RequestSample(id, operation, phase, response.statusCode(), (read - start) / 1_000_000.0,
            offeredAt - timeOrigin, start - timeOrigin, read - timeOrigin));
        if (firstOffer != null) {
            firstWrites[firstOffer.ordinal() - 1] = firstOffer.complete(traceId, start, read);
        }
        assertEquals(200, response.statusCode(), response.body());
        return json.readTree(response.body());
    }

    private static void runPair(ExecutorService pool, long timeoutSeconds, Work left, Work right) throws Exception {
        List<Callable<Void>> work = List.of(() -> { left.run(); return null; }, () -> { right.run(); return null; });
        for (var job : pool.invokeAll(work, timeoutSeconds, TimeUnit.SECONDS)) job.get();
    }

    private int credit(String payload) throws Exception {
        var document = json.readTree(payload);
        assertTrue(document.isObject() && document.size() == 1 && document.required("credit").isInt(),
            "synthetic payload schema changed");
        return document.required("credit").intValue();
    }

    private static String id(int number) {
        return "baseline-%04d".formatted(number);
    }

    private static String encode(String raw) {
        return URLEncoder.encode(raw, UTF_8);
    }

    private static double elapsed(long start) {
        return (System.nanoTime() - start) / 1_000_000.0;
    }

    private static Percentiles percentile(List<Double> samples) {
        var sorted = samples.stream().sorted().toList();
        return new Percentiles(sorted.size(), sorted.get((int) Math.ceil(sorted.size() * 0.50) - 1),
            sorted.get((int) Math.ceil(sorted.size() * 0.95) - 1), sorted.get(sorted.size() - 1));
    }

    @FunctionalInterface interface Work { void run() throws Exception; }

    record Acknowledgement(String phase, String kind, String id, String receipt, String requestId) {}
    record RequestSample(String id, String operation, String phase, int status, double millis,
                         long offeredNs, long sentNs, long bodyReadNs) {}
    record LagSample(String replica, String phase, String id, String receipt, String payload, double millis) {}
    record ResourceSample(String phase, long memoryAvailableKiB, long jvmPeakRssKiB,
                          long jvmCpuMillis, double hostLoadAverage1m, long diskFreeBytes, long databaseBytes) {}
    record MutationRow(String id, String payload, String receipt) {}
    record Effect(String replica, String id, int credit, String receipt) {}
    record Percentiles(int samples, double p50, double p95, double max) {}
    record RunLimits(Percentiles push, Percentiles pull, Percentiles delay, double drainMs) {}
}
