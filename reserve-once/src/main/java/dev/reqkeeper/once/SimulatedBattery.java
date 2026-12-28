package dev.reqkeeper.once;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * A SIMULATED battery. No hardware, no real data.
 *
 * <p>It does not remove duplicate commands. If the service sends a command twice, it runs twice and
 * {@link #executions} shows 2. So a count of 1 is the service's work and not the device's.
 *
 * <p>Two rules make its journal usable as evidence: it refuses a command after validUntil, and it
 * says when the journal started. The journal is in memory, so a restart forgets it.
 */
public class SimulatedBattery implements AutoCloseable {

    /** Ways to lose an answer. HANG keeps the caller waiting after the command ran, HANG_BEFORE instead of running it. */
    public enum Fault { NONE, REPLY_LOST, REQUEST_LOST, REJECT, GARBLED, HANG, HANG_BEFORE, LONG_REF }

    private final ObjectMapper json = new ObjectMapper();
    private final Map<String, List<String>> journal = new ConcurrentHashMap<>();
    private final Instant startedAt = Instant.now();
    private final HttpServer server;

    private volatile Fault fault = Fault.NONE;
    private double socPercent = 50;
    private double powerKw = 0;

    public SimulatedBattery(int port, String bind) throws IOException {
        server = HttpServer.create(new InetSocketAddress(bind, port), 100);
        server.setExecutor(Executors.newCachedThreadPool(r -> {
            var thread = new Thread(r, "simulated-battery");
            thread.setDaemon(true);
            return thread;
        }));
        server.createContext("/commands", this::command);
        server.createContext("/journal/", this::journal);
        server.createContext("/faults/", exchange -> {
            fault = Fault.valueOf(last(exchange));
            reply(exchange, 200, Map.of("fault", fault.name()));
        });
        server.start();
    }

    public int port() {
        return server.getAddress().getPort();
    }

    public void fault(Fault next) {
        fault = next;
    }

    /** How many times this command ran. */
    public int executions(String key) {
        return journal.getOrDefault(key, List.of()).size();
    }

    @Override
    public void close() {
        server.stop(0);
    }

    private void command(HttpExchange exchange) throws IOException {
        JsonNode body = json.readTree(exchange.getRequestBody().readAllBytes());
        Fault now = fault;
        if (now == Fault.HANG_BEFORE) {
            sleep(Duration.ofSeconds(60));
        }
        if (now == Fault.REQUEST_LOST || now == Fault.HANG_BEFORE) {
            exchange.close();
            return;
        }
        if (now == Fault.REJECT) {
            reply(exchange, 422, Map.of("executed", false, "reason", "rejected by the simulated battery"));
            return;
        }
        String ref = execute(body);
        if (ref == null) {
            reply(exchange, 422, Map.of("executed", false, "reason", "the command expired"));
            return;
        }
        switch (now) {
            case REPLY_LOST -> exchange.close();
            case GARBLED -> reply(exchange, 200, Map.of("ok", true));
            case HANG -> {
                sleep(Duration.ofSeconds(60));
                exchange.close();
            }
            case LONG_REF -> reply(exchange, 200, Map.of("status", "completed", "executionId", ref.repeat(20)));
            default -> reply(exchange, 200, Map.of("status", "completed", "executionId", ref));
        }
    }

    /** Expiry check and record under one lock, so a journal read cannot fall between them. */
    private synchronized String execute(JsonNode command) {
        if (Instant.now().isAfter(Instant.parse(command.path("validUntil").asString("")))) {
            return null;
        }
        var runs = journal.computeIfAbsent(command.path("commandKey").asString(""), k -> new ArrayList<>());
        String ref = "sim-" + startedAt.toEpochMilli() + "-" + journal.size() + "-" + runs.size();
        runs.add(ref);
        double kw = command.path("powerKw").asDouble(0);
        powerKw = switch (command.path("action").asString("")) {
            case "CHARGE" -> kw;
            case "DISCHARGE" -> -kw;
            default -> 0;
        };
        return ref;
    }

    private synchronized void journal(HttpExchange exchange) throws IOException {
        var runs = journal.getOrDefault(last(exchange), List.of());
        var out = new java.util.LinkedHashMap<String, Object>();
        out.put("executed", !runs.isEmpty());
        out.put("executionId", runs.isEmpty() ? null : runs.getFirst());
        out.put("executions", runs.size());
        out.put("deviceTime", Instant.now().toString());
        out.put("journalStartedAt", startedAt.toString());
        reply(exchange, 200, out);
    }

    /** One step of the simulation: a 13.5 kWh pack, and a little noise-free warming under load. */
    synchronized Map<String, Object> reading(String batteryId, Duration step) {
        socPercent = Math.clamp(socPercent + powerKw * step.toMillis() / 3_600_000.0 / 13.5 * 100, 0, 100);
        return Map.of(
                "batteryId", batteryId,
                "takenAt", Instant.now().truncatedTo(ChronoUnit.MILLIS).toString(),
                "socPercent", round(socPercent),
                "powerKw", round(powerKw),
                "temperatureC", round(20 + Math.abs(powerKw) * 0.4),
                "simulated", true);
    }

    private static double round(double value) {
        return Double.parseDouble(String.format(Locale.ROOT, "%.2f", value));
    }

    private static String last(HttpExchange exchange) {
        String path = exchange.getRequestURI().getPath();
        return path.substring(path.lastIndexOf('/') + 1);
    }

    private void reply(HttpExchange exchange, int status, Object body) throws IOException {
        byte[] bytes = json.writeValueAsString(body).getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("content-type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        try (var out = exchange.getResponseBody()) {
            out.write(bytes);
        }
    }

    private static void sleep(Duration time) {
        try {
            TimeUnit.MILLISECONDS.sleep(time.toMillis());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    /**
     * Runs the simulated battery and sends one reading each interval. A reading the service does not
     * accept stays in the buffer and goes again. The service stores it once.
     *
     * <p>Settings: RK_BATTERY_PORT (8210), RK_BATTERY_BIND (127.0.0.1), RK_SERVICE_URL, RK_BATTERY_ID.
     */
    public static void main(String[] args) throws Exception {
        var battery = new SimulatedBattery(
                Integer.parseInt(env("RK_BATTERY_PORT", "8210")), env("RK_BATTERY_BIND", "127.0.0.1"));
        var target = URI.create(env("RK_SERVICE_URL", "http://127.0.0.1:8200") + "/api/readings");
        var id = env("RK_BATTERY_ID", "sim-battery-1");
        var interval = Duration.ofSeconds(2);
        var http = HttpClient.newHttpClient();
        var buffer = new ArrayDeque<String>();
        System.out.println("SIMULATED battery " + id + " on port " + battery.port() + ", readings to " + target);
        while (true) {
            // Keep about an hour. After that the oldest reading is dropped.
            if (buffer.size() >= 1800) {
                buffer.removeFirst();
            }
            buffer.addLast(battery.json.writeValueAsString(battery.reading(id, interval)));
            try {
                while (!buffer.isEmpty()) {
                    var request = HttpRequest.newBuilder(target)
                            .timeout(Duration.ofSeconds(5))
                            .header("content-type", "application/json")
                            .header("authorization", "Bearer " + env("RK_API_TOKEN", ""))
                            .POST(HttpRequest.BodyPublishers.ofString(buffer.peekFirst()))
                            .build();
                    int status = http.send(request, HttpResponse.BodyHandlers.discarding()).statusCode();
                    if (status >= 500) {
                        break;
                    }
                    // 4xx will never succeed. Drop it rather than block the queue.
                    buffer.removeFirst();
                }
            } catch (IOException e) {
                System.out.println("service unreachable, " + buffer.size() + " reading(s) buffered");
            }
            sleep(interval);
        }
    }

    private static String env(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }
}
