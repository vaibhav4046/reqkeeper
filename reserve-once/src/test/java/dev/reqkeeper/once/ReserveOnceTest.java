package dev.reqkeeper.once;

import static dev.reqkeeper.once.db.Tables.COMMANDS;
import static dev.reqkeeper.once.db.Tables.READINGS;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import dev.reqkeeper.once.SimulatedBattery.Fault;
import dev.reqkeeper.once.db.tables.records.CommandsRecord;
import java.io.IOException;
import java.math.BigDecimal;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.jooq.DSLContext;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

/** Real PostgreSQL (RK_DB_URL), real HTTP, and the SIMULATED battery as the device. */
@SpringBootTest(properties = {"rk.send-timeout=1s", "rk.clock-skew=0s", "rk.resolve-interval=1h"})
class ReserveOnceTest {

    static final SimulatedBattery battery = start();

    @Autowired CommandService commands;
    @Autowired CommandStore store;
    @Autowired Api api;
    @Autowired DSLContext db;

    @DynamicPropertySource
    static void device(DynamicPropertyRegistry registry) {
        registry.add("rk.command-url", () -> "http://127.0.0.1:" + battery.port() + "/commands");
        registry.add("rk.journal-url", () -> "http://127.0.0.1:" + battery.port() + "/journal");
    }

    static SimulatedBattery start() {
        try {
            return new SimulatedBattery(0, "127.0.0.1");
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    @AfterAll
    static void stop() {
        battery.close();
    }

    @BeforeEach
    void healthy() {
        battery.fault(Fault.NONE);
    }

    static String newId() {
        return UUID.randomUUID().toString();
    }

    static String key(String commandId) {
        return CommandService.framedHash("reqkeeper.command.v1", "battery", commandId);
    }

    CommandsRecord send(String id, Duration ttl) {
        return commands.submit(id, "sim-1", "CHARGE", new BigDecimal("5"), ttl);
    }

    static State state(CommandsRecord c) {
        return State.valueOf(c.getState());
    }

    State stateOf(String id) {
        return state(store.find(key(id)).orElseThrow());
    }

    static void pause(Duration time) throws InterruptedException {
        Thread.sleep(time.toMillis());
    }

    @Test
    void fiftyConcurrentSubmitsRunTheCommandOnce() throws Exception {
        String id = newId();
        var barrier = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(50)) {
            var calls = new ArrayList<Future<CommandsRecord>>();
            for (int i = 0; i < 50; i++) {
                calls.add(pool.submit(() -> {
                    barrier.await();
                    return send(id, Duration.ofMinutes(1));
                }));
            }
            barrier.countDown();
            for (var call : calls) {
                call.get();
            }
        }
        assertEquals(1, battery.executions(key(id)));
        assertEquals(State.SUCCEEDED, stateOf(id));
    }

    @Test
    void theSameIdWithADifferentCommandIsRefused() {
        String id = newId();
        send(id, Duration.ofMinutes(1));
        assertThrows(CommandService.Conflict.class,
                () -> commands.submit(id, "sim-1", "DISCHARGE", new BigDecimal("5"), Duration.ofMinutes(1)));
        assertEquals(1, battery.executions(key(id)));
    }

    @Test
    void aRetryWithAnotherSpellingOfOnePowerIsTheSameCommand() {
        String id = newId();
        send(id, Duration.ofMinutes(1));
        commands.submit(id, "sim-1", "CHARGE", new BigDecimal("5.00"), Duration.ofMinutes(2));
        assertEquals(1, battery.executions(key(id)));
    }

    @Test
    void aLostReplyIsUnknownIsNeverResentAndTheJournalSettlesIt() {
        String id = newId();
        battery.fault(Fault.REPLY_LOST);
        assertEquals(State.UNKNOWN, state(send(id, Duration.ofMinutes(1))));
        battery.fault(Fault.NONE);
        assertEquals(State.UNKNOWN, state(send(id, Duration.ofMinutes(1))), "a retry must not send");
        commands.resolve();
        assertEquals(State.SUCCEEDED, stateOf(id));
        assertEquals(1, battery.executions(key(id)));
    }

    @Test
    void aReplyThatSaysNothingIsNotAVerdict() {
        String id = newId();
        battery.fault(Fault.GARBLED);
        assertEquals(State.UNKNOWN, state(send(id, Duration.ofMinutes(1))));
    }

    @Test
    void aSlowDeviceIsUnknownAfterTheSendTimeout() {
        String id = newId();
        battery.fault(Fault.HANG);
        assertEquals(State.UNKNOWN, state(send(id, Duration.ofMinutes(1))));
        assertEquals(1, battery.executions(key(id)));
    }

    @Test
    void anAbsentCommandStaysUnknownUntilItCanNoLongerRun() throws Exception {
        String id = newId();
        battery.fault(Fault.REQUEST_LOST);
        send(id, Duration.ofSeconds(2));
        commands.resolve();
        assertEquals(State.UNKNOWN, stateOf(id), "not in the journal yet is not proof");
        pause(Duration.ofSeconds(3));
        commands.resolve();
        assertEquals(State.NOT_EXECUTED, stateOf(id));
        assertEquals(0, battery.executions(key(id)));
    }

    @Test
    void aJournalYoungerThanTheSendProvesNothing() {
        // The device restarted after the send: an empty journal that cannot have seen it.
        String id = newId();
        var past = OffsetDateTime.now(ZoneOffset.UTC).minusHours(1);
        deadSender(id, State.UNKNOWN, past, past.plusMinutes(1));
        commands.resolve();
        assertEquals(State.UNKNOWN, stateOf(id));
    }

    @Test
    void anExplicitRefusalIsFinal() {
        String id = newId();
        battery.fault(Fault.REJECT);
        assertEquals(State.REFUSED, state(send(id, Duration.ofMinutes(1))));
        battery.fault(Fault.NONE);
        assertEquals(State.REFUSED, state(send(id, Duration.ofMinutes(1))));
        assertEquals(0, battery.executions(key(id)));
    }

    @Test
    void anOversizeIdFromTheDeviceDoesNotBreakTheRecord() {
        // The device chooses this string. It must not decide whether the outcome can be written.
        String id = newId();
        battery.fault(Fault.LONG_REF);
        assertEquals(State.SUCCEEDED, state(send(id, Duration.ofMinutes(1))));
    }

    // --- what a dead process leaves behind ---------------------------------

    /** A row exactly as a process leaves it when it dies at this point. */
    void deadSender(String id, State state, OffsetDateTime firstSendAt, OffsetDateTime validUntil) {
        var now = OffsetDateTime.now(ZoneOffset.UTC);
        var row = new CommandsRecord();
        row.setCommandKey(key(id));
        row.setCommandId(id);
        row.setBatteryId("sim-1");
        row.setAction("CHARGE");
        row.setPowerKw(new BigDecimal("5.00"));
        row.setFingerprint(CommandService.framedHash("reqkeeper.fingerprint.v1", "sim-1", "CHARGE", "5"));
        row.setState(state.name());
        row.setFirstSendAt(firstSendAt);
        row.setValidUntil(validUntil);
        row.setCreatedAt(now);
        row.setUpdatedAt(now);
        store.reserve(row);
    }

    @Test
    void deathBeforeTheClaimLeavesACommandThatARetrySends() {
        String id = newId();
        deadSender(id, State.RESERVED, null, OffsetDateTime.now(ZoneOffset.UTC).plusMinutes(1));
        commands.resolve();
        assertEquals(State.RESERVED, stateOf(id), "the resolver never sends");
        assertEquals(0, battery.executions(key(id)));
        assertEquals(State.SUCCEEDED, state(send(id, Duration.ofMinutes(1))));
        assertEquals(1, battery.executions(key(id)));
    }

    @Test
    void anExpiredReservationIsNeverSent() {
        String id = newId();
        deadSender(id, State.RESERVED, null, OffsetDateTime.now(ZoneOffset.UTC).minusSeconds(1));
        assertEquals(State.RESERVED, state(send(id, Duration.ofMinutes(1))));
        commands.resolve();
        assertEquals(State.NOT_EXECUTED, stateOf(id));
        assertEquals(0, battery.executions(key(id)));
    }

    @Test
    void deathAfterTheClaimIsNeverResent() {
        String id = newId();
        var now = OffsetDateTime.now(ZoneOffset.UTC);
        deadSender(id, State.SENDING, now.minusSeconds(10), now.plusMinutes(1));
        assertEquals(State.SENDING, state(send(id, Duration.ofMinutes(1))));
        commands.resolve();
        assertEquals(State.UNKNOWN, stateOf(id));
        assertEquals(0, battery.executions(key(id)));
    }

    @Test
    void aSendStillInFlightIsLeftAlone() {
        String id = newId();
        var now = OffsetDateTime.now(ZoneOffset.UTC);
        deadSender(id, State.SENDING, now, now.plusMinutes(1));
        commands.resolve();
        assertEquals(State.SENDING, stateOf(id));
    }

    // --- readings ----------------------------------------------------------

    @Test
    void aReadingDeliveredTwiceIsStoredOnce() {
        String id = "sim-" + newId().substring(0, 8);
        var reading = new Api.Reading(
                id, Instant.parse("2026-01-01T00:00:00Z"), new BigDecimal("50"), BigDecimal.ZERO,
                new BigDecimal("20"), true);
        api.ingest(reading);
        api.ingest(reading);
        assertEquals(1, db.fetchCount(READINGS, READINGS.BATTERY_ID.eq(id)));
        db.deleteFrom(READINGS).where(READINGS.BATTERY_ID.eq(id)).execute();
        db.deleteFrom(COMMANDS).where(COMMANDS.BATTERY_ID.eq("sim-1")).execute();
    }
}
