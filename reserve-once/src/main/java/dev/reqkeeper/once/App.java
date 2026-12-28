package dev.reqkeeper.once;

import java.time.Duration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.ConfigurationPropertiesScan;
import org.springframework.scheduling.annotation.EnableScheduling;

@SpringBootApplication
@EnableScheduling
@ConfigurationPropertiesScan
public class App {

    @ConfigurationProperties("rk")
    public record Settings(
            String commandUrl, String journalUrl, Duration sendTimeout, Duration clockSkew, String apiToken, int rateLimit) {}

    public static void main(String[] args) {
        SpringApplication.run(App.class, args);
    }
}
