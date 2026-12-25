package readiness;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.maayo.spring.api.MutationController;
import dev.maayo.spring.jpa.MaayoMutationJpaRepository;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.ServletRequest;
import jakarta.servlet.ServletResponse;
import java.io.IOException;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.core.MethodParameter;
import org.springframework.orm.jpa.JpaTransactionManager;
import org.springframework.transaction.TransactionExecution;
import org.springframework.transaction.TransactionExecutionListener;
import org.springframework.http.HttpInputMessage;
import org.springframework.http.MediaType;
import org.springframework.http.converter.HttpMessageConverter;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.web.bind.annotation.ControllerAdvice;
import org.springframework.web.servlet.mvc.method.annotation.RequestBodyAdviceAdapter;
import org.springframework.web.servlet.mvc.method.annotation.ResponseBodyAdvice;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.lang.reflect.Type;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.atomic.AtomicInteger;

/** Timing hooks for the synchronous, disposable benchmark consumer only. */
final class PushTiming {
    static final String HEADER = "X-Maayo-Fixture-Push";
    private static final ThreadLocal<RequestTrace> ACTIVE = new ThreadLocal<>();
    private static final ThreadLocal<RepositoryTrace> ACTIVE_REPOSITORY = new ThreadLocal<>();

    private final AtomicInteger next = new AtomicInteger();
    private final AtomicInteger nextDiagnostic = new AtomicInteger();
    private final ConcurrentLinkedQueue<Map<String, Object>> diagnosticEvents = new ConcurrentLinkedQueue<>();
    private final AtomicInteger nextRepositoryCall = new AtomicInteger();
    private final Set<String> issued = ConcurrentHashMap.newKeySet();
    private final ConcurrentLinkedQueue<Map<String, Object>> events = new ConcurrentLinkedQueue<>();
    private final ConcurrentLinkedQueue<Map<String, Object>> transactionEvents = new ConcurrentLinkedQueue<>();
    private final long origin = System.nanoTime();
    private final boolean diagnosticProfile;

    PushTiming() { this(""); }

    PushTiming(String profile) { diagnosticProfile = "cold".equals(profile) || "warm".equals(profile); }


    String open(Long scheduled, Long awake) {
        var id = "push-%02d".formatted(next.incrementAndGet());
        issued.add(id);
        if (scheduled != null && awake != null && awake >= scheduled) {
            mark(id, "scheduled", scheduled);
            mark(id, "worker_awake", awake);
        }
        return id;
    }

    void mark(String id, String mark, long stamp) {
        events.add(event(id, mark, stamp));
    }

    private boolean diagnosticRequest(String id) {
        return diagnosticProfile && ("push-01".equals(id) || "push-02".equals(id));
    }

    void diagnosticBoundary(String id, String mark) {
        if (diagnosticRequest(id) && issued.contains(id)) {
            diagnosticEvents.add(event(id, mark, System.nanoTime()));
        }
    }

    static boolean diagnosticActive() {
        var active = ACTIVE.get();
        return active != null && active.timing().diagnosticRequest(active.id());
    }

    static DiagnosticSpan diagnosticStart(String category) {
        var active = ACTIVE.get();
        if (active == null || !active.timing().diagnosticRequest(active.id())) return null;
        var span = new DiagnosticSpan(active, active.timing().nextDiagnostic.incrementAndGet(), category);
        span.record("start", false);
        return span;
    }

    record DiagnosticSpan(RequestTrace request, int spanId, String category) {
        void record(String edge, boolean failed) {
            var row = request.timing().event(request.id(), edge, System.nanoTime());
            row.put("span", spanId);
            row.put("category", category);
            row.put("failed", failed);
            request.timing().diagnosticEvents.add(row);
        }
    }

    void complete(String id, long stamp, int status) {
        var row = event(id, "client_body_read", stamp);
        row.put("http_status", status);
        events.add(row);
    }

    private Map<String, Object> event(String id, String mark, long stamp) {
        var row = new LinkedHashMap<String, Object>();
        row.put("request_id", id);
        row.put("mark", mark);
        row.put("ns", stamp - origin);
        return row;
    }

    void write(ObjectMapper json, Path output, String profile) throws Exception {
        var eventList = events.stream().toList();
        json.writerWithDefaultPrettyPrinter().writeValue(output.toFile(), Map.of(
            "schema", 1, "clock", "jvm-monotonic-ns", "profile", profile, "mode", "fixture", "events", eventList));
        json.writerWithDefaultPrettyPrinter().writeValue(output.resolveSibling(profile + "-cold-stage-probe.json").toFile(),
            Map.of("schema", 1, "clock", "jvm-monotonic-ns", "profile", profile, "events", diagnosticEvents));
        json.writerWithDefaultPrettyPrinter().writeValue(output.resolveSibling(profile + "-transaction-timing.json").toFile(),
            Map.of("schema", 1, "clock", "jvm-monotonic-ns", "profile", profile,
                "events", transactionEvents.stream().toList()));
    }

    void deliver(ServletRequest request, ServletResponse response, FilterChain chain)
                 throws ServletException, IOException {
        var id = ((HttpServletRequest) request).getHeader(HEADER);
        if (id == null || !issued.contains(id)) {
            chain.doFilter(request, response);
            return;
        }
        ACTIVE.set(new RequestTrace(this, id));
        activeMark("server_enter");
        try {
            chain.doFilter(request, response);
        } finally {
            activeMark("server_exit");
            ACTIVE.remove();
        }
    }

    @ControllerAdvice(assignableTypes = MutationController.class)
    static final class BodyBoundaries extends RequestBodyAdviceAdapter implements ResponseBodyAdvice<Object> {
        @Override public boolean supports(MethodParameter parameter, Type type,
                                          Class<? extends HttpMessageConverter<?>> converter) {
            return parameter.getContainingClass() == MutationController.class;
        }
        @Override public Object afterBodyRead(Object body, HttpInputMessage input, MethodParameter parameter,
                                              Type type, Class<? extends HttpMessageConverter<?>> converter) {
            activeMark("request_bound");
            return body;
        }
        @Override public boolean supports(MethodParameter parameter, Class<? extends HttpMessageConverter<?>> converter) {
            return parameter.getContainingClass() == MutationController.class;
        }
        @Override public Object beforeBodyWrite(Object body, MethodParameter parameter, MediaType mediaType,
                                                Class<? extends HttpMessageConverter<?>> converter,
                                                ServerHttpRequest request, ServerHttpResponse response) {
            activeMark("response_ready");
            return body;
        }
    }

    static BeanPostProcessor repositoryProbe() {
        return new BeanPostProcessor() {
            @Override public Object postProcessAfterInitialization(Object bean, String beanName) {
                if (bean instanceof JpaTransactionManager manager) {
                    manager.addListener(transactionListener());
                }
                if (!(bean instanceof MaayoMutationJpaRepository)) return bean;
                return Proxy.newProxyInstance(MaayoMutationJpaRepository.class.getClassLoader(),
                    new Class<?>[]{MaayoMutationJpaRepository.class}, (proxy, method, args) -> {
                        String span = switch (method.getName()) {
                            case "saveAllAndFlush" -> "repository_insert";
                            case "findAllByMaayoIdIn" -> "repository_read";
                            default -> null;
                        };
                        var request = ACTIVE.get();
                        RepositoryTrace previous = ACTIVE_REPOSITORY.get();
                        var active = span == null || request == null ? null
                            : new RepositoryTrace(request, span, request.timing().nextRepositoryCall.incrementAndGet());
                        if (active != null) {
                            ACTIVE_REPOSITORY.set(active);
                            repositoryBoundary(active, "start");
                        }
                        try {
                            return method.invoke(bean, args);
                        } catch (InvocationTargetException e) {
                            throw e.getCause();
                        } finally {
                            if (active != null) {
                                try {
                                    repositoryBoundary(active, "end");
                                } finally {
                                    if (previous == null) ACTIVE_REPOSITORY.remove();
                                    else ACTIVE_REPOSITORY.set(previous);
                                }
                            }
                        }
                    });
            }
        };
    }

    private static TransactionExecutionListener transactionListener() {
        return new TransactionExecutionListener() {
            @Override public void beforeBegin(TransactionExecution tx) { transactionEvent("begin_start", null); }
            @Override public void afterBegin(TransactionExecution tx, Throwable failure) {
                transactionEvent("begin_end", failure);
            }
            @Override public void beforeCommit(TransactionExecution tx) { transactionEvent("commit_start", null); }
            @Override public void afterCommit(TransactionExecution tx, Throwable failure) {
                transactionEvent("commit_end", failure);
            }
            @Override public void beforeRollback(TransactionExecution tx) { transactionEvent("rollback_start", null); }
            @Override public void afterRollback(TransactionExecution tx, Throwable failure) {
                transactionEvent("rollback_end", failure);
            }
        };
    }

    private static void repositoryBoundary(RepositoryTrace call, String edge) {
        long stamp = System.nanoTime();
        var request = call.request();
        request.timing().mark(request.id(), call.operation() + "_" + edge, stamp);
        call.record("method_" + edge, stamp, false);
    }

    private static void transactionEvent(String mark, Throwable failure) {
        var call = ACTIVE_REPOSITORY.get();
        if (call != null) call.record(mark, System.nanoTime(), failure != null);
    }

    private static void activeMark(String mark) {
        var trace = ACTIVE.get();
        if (trace != null) trace.timing().mark(trace.id(), mark, System.nanoTime());
    }

    static Map<String, Long> calibrate() {
        // Only a local recorder microcheck, performed after both profiles.
        // No subtraction from the measured HTTP times.
        var timing = new PushTiming();
        var elapsed = new long[1024];
        for (int index = 0; index < elapsed.length; index++) {
            var start = System.nanoTime();
            timing.mark("synthetic", "client_send", start);
            elapsed[index] = System.nanoTime() - start;
        }
        Arrays.sort(elapsed);
        return Map.of("samples", (long) elapsed.length, "appendAndClockMedianNs", elapsed[511],
            "appendAndClockP95Ns", elapsed[972]);
    }


    // Exercise only the extra proxy and event recorder on a database-free stub,
    // after measurements have finished. Alternate order to reduce drift.
    static Map<String, Object> calibrateDiagnostic() throws java.sql.SQLException {
        var sink = new java.util.concurrent.atomic.AtomicLong();
        var control = (java.sql.Connection) Proxy.newProxyInstance(PushTiming.class.getClassLoader(),
            new Class<?>[]{java.sql.Connection.class}, (delegate, method, args) -> {
                if (!method.getName().equals("commit")) throw new UnsupportedOperationException(method.getName());
                sink.incrementAndGet();
                return null;
            });
        var wrapped = ColdStageProbe.wrapConnection(control);
        final int repetitions = 1024;
        long[] direct = new long[repetitions];
        long[] instrumented = new long[repetitions];
        long[] difference = new long[repetitions];
        var recorder = new PushTiming("cold");
        ACTIVE.set(new RequestTrace(recorder, "push-01"));
        try {
            for (int index = 0; index < repetitions; index++) {
                if (index % 2 == 0) {
                    direct[index] = elapsedCommit(control);
                    instrumented[index] = elapsedCommit(wrapped);
                } else {
                    instrumented[index] = elapsedCommit(wrapped);
                    direct[index] = elapsedCommit(control);
                }
                difference[index] = instrumented[index] - direct[index];
            }
        } finally {
            ACTIVE.remove();
        }
        if (sink.get() != repetitions * 2L || recorder.diagnosticEvents.size() != repetitions * 2) {
            throw new IllegalStateException("incomplete diagnostic overhead microcheck");
        }
        return Map.of("scope", "post-workload inert JDBC commit delegation and event recorder, no database",
            "samples", repetitions, "directNs", calibrationPercentiles(direct),
            "wrappedNs", calibrationPercentiles(instrumented), "pairedDifferenceNs", calibrationPercentiles(difference));
    }

    private static long elapsedCommit(java.sql.Connection connection) throws java.sql.SQLException {
        long start = System.nanoTime();
        connection.commit();
        return System.nanoTime() - start;
    }

    private static Map<String, Long> calibrationPercentiles(long[] values) {
        Arrays.sort(values);
        return Map.of("p50", values[511], "p95", values[972]);
    }

    private record RequestTrace(PushTiming timing, String id) {}

    private record RepositoryTrace(RequestTrace request, String operation, int call) {
        void record(String mark, long stamp, boolean failed) {
            var timing = request.timing();
            var row = timing.event(request.id(), mark, stamp);
            row.put("operation", operation);
            row.put("call", call);
            row.put("failed", failed);
            timing.transactionEvents.add(row);
        }
    }
}
