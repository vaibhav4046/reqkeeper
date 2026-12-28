package dev.reqkeeper.once;

import static dev.reqkeeper.once.db.Tables.COMMANDS;

import dev.reqkeeper.once.db.tables.records.CommandsRecord;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Optional;
import org.jooq.DSLContext;
import org.springframework.stereotype.Repository;

/**
 * Every write to a command. Each one is a single statement that states, in its WHERE clause, the
 * state it expects. Losing a race therefore means changing no row, and the caller is told so.
 *
 * <p>There are no transactions on purpose. Each statement commits on its own, so the claim is
 * durable before anything leaves this process.
 */
@Repository
public class CommandStore {

    private final DSLContext db;

    public CommandStore(DSLContext db) {
        this.db = db;
    }

    /** Claims the command id. A second claim of the same id changes nothing. */
    void reserve(CommandsRecord command) {
        db.insertInto(COMMANDS).set(command).onConflictDoNothing().execute();
    }

    Optional<CommandsRecord> find(String key) {
        return db.fetchOptional(COMMANDS, COMMANDS.COMMAND_KEY.eq(key));
    }

    List<CommandsRecord> latest(int limit) {
        return db.selectFrom(COMMANDS).orderBy(COMMANDS.CREATED_AT.desc()).limit(limit).fetch();
    }

    List<CommandsRecord> open() {
        return db.selectFrom(COMMANDS)
                .where(COMMANDS.STATE.in(State.RESERVED.name(), State.SENDING.name(), State.UNKNOWN.name()))
                .fetch();
    }

    /** The right to send, given to exactly one caller, once. */
    boolean claimSend(String key, OffsetDateTime now) {
        return db.update(COMMANDS)
                        .set(COMMANDS.STATE, State.SENDING.name())
                        .set(COMMANDS.FIRST_SEND_AT, now)
                        .set(COMMANDS.UPDATED_AT, now)
                        .where(COMMANDS.COMMAND_KEY.eq(key))
                        .and(COMMANDS.STATE.eq(State.RESERVED.name()))
                        .and(COMMANDS.VALID_UNTIL.gt(now))
                        .execute()
                == 1;
    }

    /** Moves the command to {@code to}, only if it is still in one of {@code from}. */
    boolean move(String key, State to, String deviceRef, State... from) {
        var update = db.update(COMMANDS)
                .set(COMMANDS.STATE, to.name())
                .set(COMMANDS.UPDATED_AT, OffsetDateTime.now());
        if (deviceRef != null) {
            update = update.set(COMMANDS.DEVICE_REF, deviceRef);
        }
        var expected = java.util.Arrays.stream(from).map(State::name).toList();
        return update.where(COMMANDS.COMMAND_KEY.eq(key)).and(COMMANDS.STATE.in(expected)).execute() == 1;
    }
}
