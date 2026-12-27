package dev.reqkeeper.once;

import static dev.reqkeeper.once.db.Tables.READINGS;

import dev.reqkeeper.once.db.tables.records.CommandsRecord;
import jakarta.validation.Valid;
import jakarta.validation.constraints.AssertTrue;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.Digits;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import java.math.BigDecimal;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.List;
import org.jooq.DSLContext;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/**
 * The HTTP surface. It has no login of its own: run it on a private network, or behind the cloud
 * platform's identity check as {@code infra/} does.
 */
@RestController
@RequestMapping("/api")
public class Api {

    private static final String ID = "[A-Za-z0-9_-]{1,64}";

    public record CommandRequest(
            @NotNull @Pattern(regexp = ID) String commandId,
            @NotNull @Pattern(regexp = ID) String batteryId,
            @NotNull @Pattern(regexp = "CHARGE|DISCHARGE|IDLE") String action,
            @NotNull @DecimalMin("0") @DecimalMax("100") @Digits(integer = 3, fraction = 2) BigDecimal powerKw,
            @Min(1) @Max(3600) Integer ttlSeconds) {}

    public record CommandView(
            String commandId, String batteryId, String action, BigDecimal powerKw, String state,
            String deviceRef, Instant validUntil, Instant updatedAt) {
        static CommandView of(CommandsRecord c) {
            return new CommandView(c.getCommandId(), c.getBatteryId(), c.getAction(), c.getPowerKw(), c.getState(),
                    c.getDeviceRef(), c.getValidUntil().toInstant(), c.getUpdatedAt().toInstant());
        }
    }

    /** Only a simulator writes readings in this project, and each reading must say so. */
    public record Reading(
            @NotNull @Pattern(regexp = ID) String batteryId,
            @NotNull Instant takenAt,
            @NotNull @DecimalMin("0") @DecimalMax("100") BigDecimal socPercent,
            @NotNull @DecimalMin("-100") @DecimalMax("100") BigDecimal powerKw,
            @NotNull @DecimalMin("-40") @DecimalMax("120") BigDecimal temperatureC,
            @AssertTrue boolean simulated) {}

    private final CommandService commands;
    private final CommandStore store;
    private final DSLContext db;

    public Api(CommandService commands, CommandStore store, DSLContext db) {
        this.commands = commands;
        this.store = store;
        this.db = db;
    }

    @PostMapping("/commands")
    public CommandView submit(@Valid @RequestBody CommandRequest request) {
        var ttl = Duration.ofSeconds(request.ttlSeconds() == null ? 60 : request.ttlSeconds());
        return CommandView.of(commands.submit(
                request.commandId(), request.batteryId(), request.action(), request.powerKw(), ttl));
    }

    @GetMapping("/commands")
    public List<CommandView> commands() {
        return store.latest(20).stream().map(CommandView::of).toList();
    }

    @PostMapping("/commands/resolve")
    public List<CommandView> resolve() {
        commands.resolve();
        return commands();
    }

    /** At-least-once delivery from the sender, stored once here. */
    @PostMapping("/readings")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void ingest(@Valid @RequestBody Reading r) {
        db.insertInto(READINGS)
                .set(READINGS.BATTERY_ID, r.batteryId())
                .set(READINGS.TAKEN_AT, OffsetDateTime.ofInstant(r.takenAt(), ZoneOffset.UTC))
                .set(READINGS.SOC_PERCENT, r.socPercent())
                .set(READINGS.POWER_KW, r.powerKw())
                .set(READINGS.TEMPERATURE_C, r.temperatureC())
                .set(READINGS.SIMULATED, r.simulated())
                .onConflictDoNothing()
                .execute();
    }

    @GetMapping("/readings")
    public List<Reading> readings() {
        return db.selectFrom(READINGS)
                .orderBy(READINGS.TAKEN_AT.desc())
                .limit(30)
                .fetch(r -> new Reading(r.getBatteryId(), r.getTakenAt().toInstant(), r.getSocPercent(),
                        r.getPowerKw(), r.getTemperatureC(), r.getSimulated()));
    }

    @ExceptionHandler(CommandService.Conflict.class)
    @ResponseStatus(HttpStatus.CONFLICT)
    public java.util.Map<String, String> conflict(CommandService.Conflict e) {
        return java.util.Map.of("error", e.getMessage());
    }
}
