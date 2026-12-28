package dev.reqkeeper.once;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Set;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * Two switches on every request that can change something. Both are off until they are set.
 *
 * <ul>
 *   <li>{@code RK_API_TOKEN}: the request must carry {@code Authorization: Bearer <token>}.
 *   <li>{@code RK_RATE_LIMIT}: at most this many commands in one second, from all callers together.
 * </ul>
 *
 * <p>Reads stay open. The rule is by method, not by path, so no second spelling of a path gets past
 * it. One shared token is not a login for people: run the service on a private network.
 */
@Component
public class Guard extends OncePerRequestFilter {

    private static final Set<String> READS = Set.of("GET", "HEAD", "OPTIONS");

    private final byte[] expected;
    private final int limit;
    private long second;
    private int used;

    public Guard(App.Settings settings) {
        String token = settings.apiToken();
        this.expected = token == null || token.isBlank() ? null : ("Bearer " + token).getBytes(StandardCharsets.UTF_8);
        this.limit = settings.rateLimit();
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        if (!READS.contains(request.getMethod())) {
            if (expected != null && !matches(request.getHeader("authorization"))) {
                response.setHeader("WWW-Authenticate", "Bearer");
                refuse(response, 401, "this service needs a token");
                return;
            }
            // Readings arrive on their own schedule, and a limit would only make the sender buffer them.
            if (limit > 0 && !"/api/readings".equals(request.getServletPath()) && !take()) {
                response.setHeader("Retry-After", "1");
                refuse(response, 429, "too many commands; nothing was done with this one");
                return;
            }
        }
        chain.doFilter(request, response);
    }

    /** The time taken does not depend on how much of the token was right. */
    private boolean matches(String header) {
        return header != null && MessageDigest.isEqual(expected, header.getBytes(StandardCharsets.UTF_8));
    }

    private synchronized boolean take() {
        long now = System.nanoTime() / 1_000_000_000L;
        if (now != second) {
            second = now;
            used = 0;
        }
        return ++used <= limit;
    }

    private static void refuse(HttpServletResponse response, int status, String error) throws IOException {
        response.setStatus(status);
        response.setContentType("application/json");
        response.getWriter().write("{\"error\":\"" + error + "\"}");
    }
}
