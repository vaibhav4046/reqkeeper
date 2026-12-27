package dev.reqkeeper.once;

import dev.reqkeeper.once.db.tables.records.CommandsRecord;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.HexFormat;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

/**
 * Reserve once, send once, and never resolve uncertainty by sending again.
 *
 * <p>This is the rule of {@code src/store.ts} and {@code src/settle.ts}, applied to a command for
 * a device in place of a payment for a debt.
 */
@Service
public class CommandService {

    /** The same id arrived with a different command. */
    public static class Conflict extends RuntimeException {
        Conflict(String message) {
            super(message);
        }
    }

    private static final Logger log = LoggerFactory.getLogger(CommandService.class);

    private final CommandStore store;
    private final Device device;
    private final App.Settings settings;

    public CommandService(CommandStore store, Device device, App.Settings settings) {
        this.store = store;
        this.device = device;
        this.settings = settings;
    }

    /**
     * Safe to call again with the same id, from any instance, at any time. At most one of those
     * calls sends. The others report what is stored.
     */
    public CommandsRecord submit(String commandId, String batteryId, String action, BigDecimal powerKw, Duration ttl) {
        String key = framedHash("reqkeeper.command.v1", "battery", commandId);
        // The lifetime is left out: a retry of one command must match, whenever it is made.
        String fingerprint = framedHash(
                "reqkeeper.fingerprint.v1", batteryId, action, powerKw.stripTrailingZeros().toPlainString());
        OffsetDateTime now = now();

        var intent = new CommandsRecord();
        intent.setCommandKey(key);
        intent.setCommandId(commandId);
        intent.setBatteryId(batteryId);
        intent.setAction(action);
        intent.setPowerKw(powerKw);
        intent.setFingerprint(fingerprint);
        intent.setState(State.RESERVED.name());
        intent.setValidUntil(now.plus(ttl));
        intent.setCreatedAt(now);
        intent.setUpdatedAt(now);
        store.reserve(intent);

        var held = store.find(key).orElseThrow();
        if (!held.getFingerprint().equals(fingerprint)) {
            throw new Conflict("command id " + commandId + " already names a different command");
        }
        // The claim is committed before the send. A crash from here on leaves SENDING, never RESERVED.
        if (store.claimSend(key, now())) {
            record(key, device.send(key, Map.of(
                    "commandKey", key,
                    "batteryId", batteryId,
                    "action", action,
                    "powerKw", powerKw,
                    "validUntil", held.getValidUntil().toInstant().toString())));
        }
        return store.find(key).orElseThrow();
    }

    private void record(String key, Device.Verdict verdict) {
        if (verdict.state() == State.UNKNOWN) {
            store.move(key, State.UNKNOWN, null, State.SENDING);
            return;
        }
        if (!store.move(key, verdict.state(), verdict.deviceRef(), State.SENDING, State.UNKNOWN)
                && verdict.state() == State.SUCCEEDED) {
            // It ran, after something else had proved it could not. Do not hide that.
            store.move(key, State.CONFLICT, verdict.deviceRef(), State.NOT_EXECUTED, State.REFUSED);
        }
    }

    /**
     * Looks, and never sends. A bug here can leave a command open. It cannot run one twice.
     */
    @Scheduled(fixedDelayString = "${rk.resolve-interval:5s}")
    public void resolve() {
        for (var command : store.open()) {
            try {
                resolve(command);
            } catch (RuntimeException e) {
                // One bad row must not stop the rows after it. It stays open for the next pass.
                log.warn("could not resolve command {}", command.getCommandKey(), e);
            }
        }
    }

    private void resolve(CommandsRecord command) {
        String key = command.getCommandKey();
        switch (State.valueOf(command.getState())) {
            case RESERVED -> {
                // Never claimed, so never sent. The claim also refuses an expired command.
                if (command.getValidUntil().isBefore(now())) {
                    store.move(key, State.NOT_EXECUTED, null, State.RESERVED);
                }
            }
            case SENDING -> {
                // The sender may still be waiting for its reply. Give it twice its own limit.
                if (command.getFirstSendAt().isBefore(now().minus(settings.sendTimeout().multipliedBy(2)))) {
                    store.move(key, State.UNKNOWN, null, State.SENDING);
                }
            }
            case UNKNOWN -> device.journal(key).ifPresent(journal -> judge(command, journal));
            default -> { }
        }
    }

    private void judge(CommandsRecord command, Device.Journal journal) {
        if (journal.executed()) {
            store.move(command.getCommandKey(), State.SUCCEEDED, journal.deviceRef(), State.UNKNOWN);
            return;
        }
        // "Not in the journal" alone proves nothing: the command can still be on its way. Two facts
        // close that. The device refuses a command past validUntil, and its clock is past it. And
        // the journal is old enough to have seen the send; a restarted device has forgotten.
        boolean cannotRunNow = journal.deviceTime().isAfter(command.getValidUntil().toInstant());
        boolean journalCoversTheSend = journal.journalStartedAt()
                .isBefore(command.getFirstSendAt().toInstant().minus(settings.clockSkew()));
        if (cannotRunNow && journalCoversTheSend) {
            store.move(command.getCommandKey(), State.NOT_EXECUTED, null, State.UNKNOWN);
        }
    }

    private static OffsetDateTime now() {
        return OffsetDateTime.now(ZoneOffset.UTC);
    }

    /** Length-prefixed, so ("a", "b:c") and ("a:b", "c") cannot give one hash. */
    static String framedHash(String domain, String... parts) {
        var framed = new StringBuilder(domain);
        for (String part : parts) {
            framed.append(':').append(part.length()).append(':').append(part);
        }
        try {
            var digest = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(digest.digest(framed.toString().getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
