package dev.reqkeeper.once;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = "rk.resolve-interval=1h")
class ApiValidationTest {

    @LocalServerPort int port;

    int post(String path, String body) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .header("content-type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body))
                .build();
        return HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.ofString()).statusCode();
    }

    @Test
    void refusesACommandOutsideItsLimits() throws Exception {
        assertEquals(400, post("/api/commands",
                "{\"commandId\":\"a\",\"batteryId\":\"b\",\"action\":\"CHARGE\",\"powerKw\":101}"));
        assertEquals(400, post("/api/commands",
                "{\"commandId\":\"a b\",\"batteryId\":\"b\",\"action\":\"CHARGE\",\"powerKw\":1}"));
        assertEquals(400, post("/api/commands",
                "{\"commandId\":\"a\",\"batteryId\":\"b\",\"action\":\"EXPLODE\",\"powerKw\":1}"));
    }

    @Test
    void refusesAReadingThatDoesNotSayItIsSimulated() throws Exception {
        assertEquals(400, post("/api/readings",
                "{\"batteryId\":\"b\",\"takenAt\":\"2026-01-01T00:00:00Z\",\"socPercent\":50,\"powerKw\":0,"
                        + "\"temperatureC\":20,\"simulated\":false}"));
    }
}
