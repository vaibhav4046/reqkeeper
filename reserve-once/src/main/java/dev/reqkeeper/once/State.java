package dev.reqkeeper.once;

/** A command's life. Nothing returns to RESERVED, so nothing is ever sent twice. */
public enum State {
    /** The id is claimed and the intent is durable. Nothing was sent. */
    RESERVED,
    /** One caller holds the right to send. The command may be on the wire. */
    SENDING,
    /** The device said it executed the command, or its journal shows it did. */
    SUCCEEDED,
    /** The device said it did not execute the command. */
    REFUSED,
    /** No verdict. Never sent again. Only evidence moves it. */
    UNKNOWN,
    /** Proved: the command did not run and cannot run now. */
    NOT_EXECUTED,
    /** Two pieces of evidence disagree. A person must look. */
    CONFLICT
}
