package readiness;

import java.util.List;

/** Monotonic timing used only by the synthetic workload fixture. */
final class ReadinessAccounting {
    record Probe(int ordinal, int httpStatus, boolean validated, double offerToProbeStartMs, double elapsedMs) {}

    static Probe probe(int ordinal, long offered, long start, long finished, int status, boolean validated) {
        if (ordinal < 1 || (validated && status != 200)) {
            throw new IllegalArgumentException("Invalid probe ordinal or validation status");
        }
        return new Probe(ordinal, status, validated, millis(offered, start), millis(start, finished));
    }

    record Offer(int ordinal, long offered, long admitted) {
        FirstWrite complete(String requestId, long sent, long bodyRead) {
            if (ordinal < 1 || ordinal > 2 || requestId == null || requestId.isBlank()) {
                throw new IllegalArgumentException("Invalid first-write ordinal or request ID");
            }
            return new FirstWrite(ordinal, requestId, millis(offered, admitted), millis(admitted, sent),
                millis(sent, bodyRead), millis(offered, bodyRead));
        }
    }

    record FirstWrite(int ordinal, String requestId, double admissionWaitMs, double admissionToSendMs,
                      double rawPushMs, double offerToBodyReadMs) {}

    static List<FirstWrite> requirePair(FirstWrite first, FirstWrite second) {
        if (first == null || second == null || first.ordinal() != 1 || second.ordinal() != 2
                || first.requestId().equals(second.requestId())) {
            throw new IllegalArgumentException("Expected two distinct first pushes in producer order");
        }
        return List.of(first, second);
    }

    private static double millis(long start, long end) {
        long elapsed = end - start;
        if (elapsed < 0) throw new IllegalArgumentException("Timing boundaries out of order");
        return elapsed / 1_000_000.0;
    }
}
