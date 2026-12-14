let verboseLogging = false;

/*
 * How often a log line is allowed to yield to the game's frame loop.
 *
 * `globalThis.log` returns a promise that settles on the next display frame, and every call site
 * awaits it, so returning it on every line would make every line a frame. The line still lands in
 * the DOM when it is written; only the yield is paced, every 250 ms, keeping the game's frame
 * loop alive during a run.
 */
const LOG_FRAME_YIELD_MS = 250;

let lastLogYieldAt = 0;

export function setVerboseLogging(enabled) {
    const previous = verboseLogging;
    verboseLogging = enabled === true;
    return previous;
}

export function isVerboseLogging() {
    return verboseLogging;
}

/**
 * Write one log line and yield to the game's frame loop at a bounded rate.
 *
 * The promise the loader returns is settled on the next display frame. Callers await it, so
 * returning it on every line would make every line a frame; returning a resolved promise on all
 * but every `LOG_FRAME_YIELD_MS` keeps both the ordering of the writes and a live game loop.
 *
 * @param {string} message Line to write.
 * @returns {Promise<void>} Resolves at once, or with the frame once the pacing allows one.
 */
export function log(message) {
    const pending = globalThis.log(message);

    if (!pending || typeof pending.then !== "function") {
        return Promise.resolve();
    }

    if (typeof pending.catch === "function") {
        pending.catch(() => {});
    }

    const now = Date.now();

    if (now - lastLogYieldAt < LOG_FRAME_YIELD_MS) {
        return Promise.resolve();
    }

    lastLogYieldAt = now;
    return Promise.resolve(pending).catch(() => {});
}

/**
 * Write a line that must be on screen before the next phase starts.
 *
 * A milestone always yields one frame and resets the pacing clock. Use it for the steps a run
 * crosses once: attempt header, pin and candidate readiness, the alias verdict, the stopping
 * reason, the safety status. Repeated lines stay on the paced path.
 *
 * The overlay exposes `log.requestFrame`, which waits one real frame bounded by the frame-loop
 * probe; a run without the overlay has no hook and pays no frame at all.
 */
export async function logMilestone(message) {
    const pending = globalThis.log(message);

    lastLogYieldAt = Date.now();

    /* The frame below may replace the write promise, so its rejection is swallowed here too. */
    if (pending && typeof pending.catch === "function") {
        pending.catch(() => {});
    }

    let frameRequest = null;

    try {
        if (typeof globalThis.log?.requestFrame === "function") {
            frameRequest = globalThis.log.requestFrame();
        }
    } catch {}

    const wait = frameRequest || pending;

    if (!wait || typeof wait.then !== "function") {
        return;
    }

    await Promise.resolve(wait).catch(() => {});
}

export async function verboseLog(message) {
    if (!verboseLogging || !message) {
        return;
    }

    await log(message);
}
