package dev.reqkeeper.once;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.ArrayList;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;

@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {"rk.resolve-interval=1h", "rk.api-token=right-token", "rk.rate-limit=5"})
class GuardTest {

    @LocalServerPort int port;

    private final HttpClient http = HttpClient.newHttpClient();

    /** A command that fails validation: it shows what the guard let through, and writes nothing. */
    private int post(String path, String authorization) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .header("content-type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString("{}"));
        if (authorization != null) {
            request.header("authorization", authorization);
        }
        return http.send(request.build(), HttpResponse.BodyHandlers.discarding()).statusCode();
    }

    @Test
    void aChangeWithoutTheTokenIsRefusedOnEveryPath() throws Exception {
        for (String path : new String[] {"/api/commands", "/api/commands/resolve", "/api/readings", "//api/commands"}) {
            assertEquals(401, post(path, null), path);
            assertEquals(401, post(path, "Bearer wrong-token"), path);
            assertEquals(401, post(path, "right-token"), path);
        }
    }

    @Test
    void readsStayOpen() throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/commands")).build();
        assertEquals(200, http.send(request, HttpResponse.BodyHandlers.discarding()).statusCode());
    }

    @Test
    void commandsOverTheLimitInOneSecondAreRefusedAndTheNextSecondIsOpen() throws Exception {
        var statuses = new ArrayList<Integer>();
        for (int i = 0; i < 20; i++) {
            statuses.add(post("/api/commands", "Bearer right-token"));
        }
        // 20 calls take less than two seconds, so at most two windows of 5 pass.
        assertTrue(statuses.stream().filter(s -> s == 429).count() >= 10, statuses.toString());
        assertTrue(statuses.contains(400), "none reached the service: " + statuses);
        Thread.sleep(1100);
        assertEquals(400, post("/api/commands", "Bearer right-token"));
    }
}
