package readiness;

import jakarta.servlet.ServletException;
import org.apache.catalina.connector.Request;
import org.apache.catalina.connector.Response;
import org.apache.catalina.valves.ValveBase;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.boot.web.embedded.tomcat.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.orm.jpa.JpaTransactionManager;
import org.springframework.transaction.TransactionExecution;
import org.springframework.transaction.TransactionExecutionListener;

import javax.sql.DataSource;
import java.io.IOException;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.CallableStatement;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.util.IdentityHashMap;
import java.util.Locale;

/** Diagnostic fixture only. All spans share the existing monotonic HTTP trace clock. */
@Configuration(proxyBeanMethods = false)
class ColdStageProbe {
    @Bean
    WebServerFactoryCustomizer<TomcatServletWebServerFactory> firstWriteEngineEntry(BoundedWorkloadTest.TraceHolder holder) {
        return factory -> factory.addEngineValves(new ValveBase(true) {
            @Override
            public void invoke(Request request, Response response) throws IOException, ServletException {
                var timing = holder.current();
                if (timing != null) {
                    timing.diagnosticBoundary(request.getHeader(PushTiming.HEADER), "tomcat_engine_enter");
                }
                getNext().invoke(request, response);
            }
        });
    }

    @Bean
    static BeanPostProcessor firstWriteTransactionAndJdbcSpans() {
        return new BeanPostProcessor() {
            @Override
            public Object postProcessAfterInitialization(Object bean, String beanName) {
                if (bean instanceof JpaTransactionManager manager) {
                    manager.addListener(new FirstWriteTransactions());
                }
                if (bean instanceof DataSource datasource) return new ObservedDataSource(datasource);
                return bean;
            }
        };
    }

    private static final class FirstWriteTransactions implements TransactionExecutionListener {
        private final ThreadLocal<IdentityHashMap<TransactionExecution, PushTiming.DiagnosticSpan>> current =
            new ThreadLocal<>();

        @Override
        public void beforeBegin(TransactionExecution transaction) {
            if (!PushTiming.diagnosticActive()) return;
            // This stack is inspected in-process. No stack, SQL, params or IDs leave the fixture.
            var name = transaction.getTransactionName();
            String category = name != null && name.endsWith(".findAllByMaayoIdIn") ? "tx_receipt_lookup" :
                StackWalker.getInstance().walk(stack -> stack.anyMatch(frame ->
                    frame.getClassName().equals("dev.maayo.spring.replay.OrderedJpaAppend"))) ?
                "tx_ordered_append" : "tx_other";
            var span = PushTiming.diagnosticStart(category);
            if (span == null) return;
            var transactions = current.get();
            if (transactions == null) {
                transactions = new IdentityHashMap<>();
                current.set(transactions);
            }
            transactions.put(transaction, span);
        }

        @Override public void afterBegin(TransactionExecution tx, Throwable failure) {
            mark(tx, "begin_end", failure, failure != null);
        }
        @Override public void beforeCommit(TransactionExecution tx) { mark(tx, "commit_start", null, false); }
        @Override public void afterCommit(TransactionExecution tx, Throwable failure) {
            mark(tx, "commit_end", failure, true);
        }
        @Override public void beforeRollback(TransactionExecution tx) { mark(tx, "rollback_start", null, false); }
        @Override public void afterRollback(TransactionExecution tx, Throwable failure) {
            mark(tx, "rollback_end", failure, true);
        }

        private void mark(TransactionExecution tx, String edge, Throwable failure, boolean terminal) {
            var transactions = current.get();
            if (transactions == null) return;
            var span = terminal ? transactions.remove(tx) : transactions.get(tx);
            if (span != null) span.record(edge, failure != null);
            if (transactions.isEmpty()) current.remove();
        }
    }

    private static final class ObservedDataSource extends DelegatingDataSource {
        ObservedDataSource(DataSource source) { super(source); }

        @Override public Connection getConnection() throws SQLException { return acquire(super::getConnection); }

        @Override public Connection getConnection(String user, String password) throws SQLException {
            return acquire(() -> super.getConnection(user, password));
        }

        private Connection acquire(ConnectionSupplier open) throws SQLException {
            var span = PushTiming.diagnosticStart("jdbc_connection_acquisition");
            try {
                var connection = open.get();
                var result = span == null ? connection : wrapConnection(connection);
                end(span, false);
                return result;
            } catch (SQLException | RuntimeException error) {
                end(span, true);
                throw error;
            }
        }
    }

    static Connection wrapConnection(Connection connection) {
        return (Connection) Proxy.newProxyInstance(ColdStageProbe.class.getClassLoader(),
            new Class<?>[]{Connection.class}, (proxy, method, args) -> {
                var name = method.getName();
                if (name.equals("commit") || name.equals("rollback")) {
                    return timed("jdbc_" + name, connection, proxy, method, args);
                }
                if (name.equals("prepareStatement") || name.equals("prepareCall")) {
                    String category = classify((String) args[0]);
                    var statement = (PreparedStatement) timed("jdbc_prepare_" + category, connection, proxy, method, args);
                    var type = statement instanceof CallableStatement ? CallableStatement.class : PreparedStatement.class;
                    return Proxy.newProxyInstance(ColdStageProbe.class.getClassLoader(),
                        new Class<?>[]{type}, (statementProxy, statementMethod, parameters) ->
                        statementMethod.getName().startsWith("execute") ?
                            timed("jdbc_execute_" + category, statement, statementProxy, statementMethod, parameters) :
                            invoke(statement, statementProxy, statementMethod, parameters));
                }
                return invoke(connection, proxy, method, args);
            });
    }

    private static Object timed(String category, Object delegate, Object proxy, Method method, Object[] args) throws Throwable {
        var span = PushTiming.diagnosticStart(category);
        try {
            var result = invoke(delegate, proxy, method, args);
            end(span, false);
            return result;
        } catch (Throwable error) {
            end(span, true);
            throw error;
        }
    }

    private static void end(PushTiming.DiagnosticSpan span, boolean failed) {
        if (span != null) span.record("end", failed);
    }

    private static Object invoke(Object delegate, Object proxy, Method method, Object[] args) throws Throwable {
        var name = method.getName();
        if (name.equals("equals")) return proxy == args[0];
        if (name.equals("hashCode")) return System.identityHashCode(proxy);
        if (name.equals("unwrap") && ((Class<?>) args[0]).isInstance(proxy)) return proxy;
        if (name.equals("isWrapperFor") && ((Class<?>) args[0]).isInstance(proxy)) return true;
        try {
            return method.invoke(delegate, args);
        } catch (InvocationTargetException error) {
            throw error.getCause();
        }
    }

    private static String classify(String sql) {
        var normalized = sql.toLowerCase(Locale.ROOT).replaceAll("\\s+", " ").trim();
        if (normalized.contains("maayo_replay_clock")) {
            if (normalized.startsWith("insert")) return "clock_create";
            if (normalized.startsWith("update")) return "clock_update";
            if (normalized.contains(" for no key update") || normalized.contains(" for update")) return "clock_lock";
            return "clock_lookup";
        }
        if (normalized.contains("maayo_mutations")) {
            if (normalized.startsWith("insert")) return "mutation_insert";
            if (normalized.contains("max(")) return "clock_seed_max";
            if (normalized.startsWith("select")) return "mutation_receipt_read";
        }
        return "other_statement";
    }

    @FunctionalInterface
    private interface ConnectionSupplier { Connection get() throws SQLException; }
}
