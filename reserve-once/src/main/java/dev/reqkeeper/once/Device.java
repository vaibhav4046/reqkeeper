package dev.reqkeeper.once;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Instant;
import java.util.Map;
import java.util.Optional;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/** The thing that acts: a battery (simulated here), or the counting fixture in the race. */
@Component
public class Device {

    /** What a send established. UNKNOWN is the default, not a kind of failure. */
    record Verdict(State state, String deviceRef) {
        static final Verdict UNKNOWN = new Verdict(State.UNKNOWN, null);
    }

    /** The device's own record. Times are on the device's clock. */
    record Journal(boolean executed, String deviceRef, Instant deviceTime, Instant journalStartedAt) {}

    private final App.Settings settings;
    private final ObjectMapper json;
    private final HttpClient http;

    public Device(App.Settings settings, ObjectMapper json) {
        this.settings = settings;
        this.json = json;
        this.http = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(settings.sendTimeout())
                .build();
    }

    /**
     * Sends once. Only two replies are verdicts: a 2xx that says "completed", and a 422 that says
     * the command was not executed. A timeout, a 500, an error page or an odd body is UNKNOWN.
     */
    Verdict send(String key, Map<String, Object> command) {
        try {
            var request = HttpRequest.newBuilder(URI.create(settings.commandUrl()))
                    .timeout(settings.sendTimeout())
                    .header("content-type", "application/json")
                    .header("idempotency-key", key)
                    .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(command)))
                    .build();
            var response = http.send(request, HttpResponse.BodyHandlers.ofString());
            JsonNode body = json.readTree(response.body());
            if (response.statusCode() / 100 == 2 && "completed".equals(body.path("status").asString(""))) {
                return new Verdict(State.SUCCEEDED, ref(body));
            }
            if (response.statusCode() == 422 && body.path("executed").isBoolean() && !body.path("executed").asBoolean()) {
                return new Verdict(State.REFUSED, null);
            }
            return Verdict.UNKNOWN;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return Verdict.UNKNOWN;
        } catch (Exception e) {
            return Verdict.UNKNOWN;
        }
    }

    /** The device chooses this string, so it is cut to what the column holds. */
    private static String ref(JsonNode body) {
        String ref = body.path("executionId").asString(null);
        return ref == null || ref.length() <= 128 ? ref : ref.substring(0, 128);
    }

    /** Empty means "could not tell", which is never the same as "did not happen". */
    Optional<Journal> journal(String key) {
        if (settings.journalUrl() == null || settings.journalUrl().isBlank()) {
            return Optional.empty();
        }
        try {
            var request = HttpRequest.newBuilder(URI.create(settings.journalUrl() + "/" + key))
                    .timeout(settings.sendTimeout())
                    .build();
            var response = http.send(request, HttpResponse.BodyHandlers.ofString());
            JsonNode body = json.readTree(response.body());
            if (response.statusCode() != 200 || !body.path("executed").isBoolean()) {
                return Optional.empty();
            }
            return Optional.of(new Journal(
                    body.path("executed").asBoolean(),
                    ref(body),
                    Instant.parse(body.path("deviceTime").asString("")),
                    Instant.parse(body.path("journalStartedAt").asString(""))));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return Optional.empty();
        } catch (Exception e) {
            return Optional.empty();
        }
    }
}
