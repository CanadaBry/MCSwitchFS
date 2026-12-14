/*
 * Phase 4 kaiHEN bridge — the BedROP/Minecraft adaptation of the
 * CivSwitchFS-kaiHEN fork's chain-sd.mjs split-persist part-1 tail.
 *
 * After a retained promotion the run hands off here: the two-bucket endpoint
 * snapshot the promotion published (globalThis.fsMemory) and the retained god
 * session (globalThis.fspSrv) are reshaped into the fsKaihen ledger the chain
 * consumes, the kaiHEN bundle (part 2) is read from the SD card through the
 * promoted session, and the bundle is direct-evaled in this payload's scope.
 * One self-contained send; no second payload, no sender, no network.
 *
 * The fork's model (chain-sd.mjs, user decision 2026-11-16): presence-only
 * gate on part 2 — a torn copy almost always fails to parse inside its own
 * try/catch, and the chain's one-launch-per-boot ledger keeps a parse failure
 * from consuming the boot.
 */

import runtime from "./core/runtime.mjs";
import {SD_MANIFEST, ensureArena, arenaSlots} from "./kaihen/state.mjs";
import {openSdCard, sdGetEntryType, sdReadFile} from "./kaihen/sdcard.mjs";

const {log, read_bytes} = runtime;

// The bridge reads at most this many bytes of part 2 (fork PART2_MAX).
const PART2_MAX = 512 * 1024;

function bytesToSource(bytes) {
    // Chunked conversion: String.fromCharCode.apply has an argument limit
    // far below payload sizes.
    let out = "";
    for (let at = 0; at < bytes.length; at += 8192) {
        out += String.fromCharCode.apply(null,
                                         bytes.slice(at, Math.min(at + 8192, bytes.length)));
    }
    return out;
}

/**
 * Reshape the promotion's retained-boot snapshot into the fsKaihen ledger the
 * chain re-derives from. Returns null when the run did not retain a usable
 * session (promotion lottery loss, stopped run, or proof-only build).
 */
function retainedKaihenState() {
    const memory = globalThis.fsMemory;
    const session = globalThis.fspSrv;

    if (!memory || !memory.endpoint || !session || !session.handle) {
        return null;
    }

    return {
        domainSession: {handle: session.handle, rootObj: session.rootObj},
        candidateHandle: memory.candidateHandle,
        storageSize: memory.storageSize,
        endpoint: memory.endpoint,
        domainLayout: memory.domainLayout,
        identityObjects: memory.identityObjects
    };
}

/*
 * SDK diagnostic (bedrop-fs addition, 2026-12-14; MC-adapted same day).
 * V1 showed the chain's hardcoded sdk_base+ offsets — derived for the
 * fork's Civ 7 host — do not match Minecraft's SDK. The chain sources are
 * now adapted to MC (bedrop-fs/offsets/mc-offsets.json "kaihen" section,
 * derived offline against the image-B dump; verify-mc-offsets 79/0), and
 * this table mirrors the adapted offsets + expected bytes so diagnostic
 * mode confirms the chain's own byte verifications against the live SDK.
 * Native offsets are decimal exactly as NATIVE declares them. Every
 * checked entry must have len === expect.length/2 (guarded in the runner —
 * the V2 table's len/expect mismatches could never match even with correct
 * offsets). Local reads only — no SD card, no chain eval, no boot risk.
 */
const SDK_DIAG_OFFSETS = [
    {label: "event initialize", offset: 0x13c070, len: 36,
        expect: "280080525f04007108040039e8179f1a3f000072080000394800805208119f1a080400b9"},
    {label: "event finalize", offset: 0x13c0a0, len: 36, expect: null},
    {label: "event signal", offset: 0x13c0b0, len: 36,
        expect: "ff0301d1fd7b01a9f65702a9f44f03a9fd430091f30300aa68464038e802003454008052"},
    {label: "event clear", offset: 0x13c1d0, len: 36,
        expect: "08100091bf3b03d51f2003d51f2003d509fd5f883f090071a10000541ffd098889ffff35"},
    {label: "event wait", offset: 0x13c210, len: 36,
        expect: "ff0301d1fd7b01a9f65702a9f44f03a9fd430091f30300aa684640384805003435008052"},
    {label: "event tryWait", offset: 0x13c370, len: 36, expect: null},
    {label: "pthread create", offset: 0x14c440, len: 24,
        expect: "ff4302d1fd7b04a9fa6705a9f85f06a9f65707a9f44f08a9"},
    {label: "pthread tryWait", offset: 0x140c80, len: 20,
        expect: "48510090e10300aa08d546f900c10391b82c1414"},
    {label: "pthread tryWaitImpl", offset: 0x1484f0, len: 24,
        expect: "ff0301d1fd7b01a9f51300f9f44f03a9fd43009128b041b9"},
    {label: "pthread join", offset: 0x14c760, len: 24,
        expect: "e803202a1f0940f261020054fd7bbea9f44f01a9fd030091"},
    {label: "sm GetService", offset: 0x159120, len: 16, expect: null},
    {label: "svc queryMemory", offset: 0x17556c, len: 16, expect: null},
    {label: "bare svc send", offset: 0x1756b4, len: 8,
        expect: "410400d4c0035fd6"},
    {label: "native threadId", offset: 1529556, len: 24,
        expect: "e00f1ff8a10400d4e20340f9410000f9ff430091c0035fd6"},
    {label: "native waitZero", offset: 1529428, len: 24,
        expect: "e00f1ff8010300d4e20340f9410000b9ff430091c0035fd6"},
    {label: "native cancelSync", offset: 1529452, len: 8,
        expect: "210300d4c0035fd6"},
    {label: "native processInfo", offset: 1529596, len: 24,
        expect: "e00f1ff8210500d4e20340f9410000f9ff430091c0035fd6"},
    {label: "native event scan region", offset: 1529184, len: 0x120,
        expect: null}
];

function diagToHex(bytes) {
    let out = "";

    for (const byte of bytes) {
        out += (byte < 16 ? "0" : "") + byte.toString(16);
    }

    return out;
}

function diagHex(value) {
    return "0x" + BigInt(value).toString(16);
}

/**
 * SDK diagnostic mode (config.KAIHEN_DIAG_SDK). Dumps the actual bytes at
 * every sdk_base+ offset the chain uses, against this host's SDK. Local reads
 * only — no SD card, no chain eval, no boot risk. Runs regardless of whether a
 * promotion was retained.
 */
async function runSdkDiagnostic() {
    if (!sdk_base) {
        await log("KAIHEN SDK DIAG: sdk_base is not set — cannot diagnose");
        return false;
    }

    await log("KAIHEN SDK DIAGNOSTIC — dumping the actual bytes at every " +
        "sdk_base+ offset the chain verifies or calls, against this host's SDK");
    await log("sdk_base = " + diagHex(sdk_base));

    // Table consistency: every checked entry must dump exactly the bytes it
    // expects (len === expect.length/2). The V2 table shipped with
    // len/expect mismatches that could never match even at correct offsets.
    for (const entry of SDK_DIAG_OFFSETS) {
        if (entry.expect && entry.len * 2 !== entry.expect.length) {
            await log("KAIHEN SDK DIAG: TABLE ERROR '" + entry.label +
                "': len=" + entry.len + " but expect covers " +
                (entry.expect.length / 2) + " bytes");
        }
    }

    const layout = globalThis.fsMemory && globalThis.fsMemory.domainLayout;

    if (layout && Number.isSafeInteger(layout.captureStart)) {
        const captureSdk = BigInt(layout.captureStart) + 0x500000n;
        await log("capture sdk = " + diagHex(captureSdk) +
            " (captureStart + 0x500000; equals sdk_base: " +
            String(captureSdk === BigInt(sdk_base)) + ")");
    }

    let matched = 0;
    let checked = 0;

    for (const entry of SDK_DIAG_OFFSETS) {
        const address = BigInt(sdk_base) + BigInt(entry.offset);
        let actual;

        try {
            actual = diagToHex(read_bytes(address, entry.len));
        } catch (error) {
            actual = "READ-ERROR " + String(error?.message || error);
        }

        let verdict = "dumped";

        if (entry.expect) {
            checked++;

            if (actual === entry.expect) {
                verdict = "MATCH";
                matched++;
            } else {
                verdict = "DIFFER";
            }
        }

        await log("SDK[" + entry.label + "] @" + diagHex(address) + " len=" +
            entry.len + " " + verdict + "\n  actual:   " + actual +
            (entry.expect ? "\n  expected: " + entry.expect : ""));
    }

    await log("KAIHEN SDK DIAGNOSTIC: " + matched + "/" + checked +
        " expected-byte checks matched; " + SDK_DIAG_OFFSETS.length +
        " offsets dumped");
    return true;
}

/**
 * Run the kaiHEN bridge. Gated by the caller on config.KAIHEN_ENABLED; the
 * retained-session gate here is the second one. Returns true when part 2 was
 * loaded and evaled, false when the handoff was skipped (nothing fatal: a
 * skipped bridge leaves the promotion verdict and cleanup intact).
 */
export async function runKaihenBridge(config = {}) {
    // Diagnostic mode: dump the host SDK at the chain's offsets and stop —
    // never load or eval part 2 in this mode.
    if (config.KAIHEN_DIAG_SDK) {
        return await runSdkDiagnostic();
    }

    const part2Path = config.KAIHEN_PART2_PATH || "/kaihen/payload.js";
    const state = retainedKaihenState();

    if (!state) {
        await log("KAIHEN: promotion did not retain a session — kaiHEN not " +
                        "started; hard power-off (hold Power for 15 seconds), then boot " + "again to retry");
        return false;
    }

    // Fail fast on a part-1 build that predates the identityObjects handoff:
    // the chain's loader-copy stage would die mid-run with a TypeError
    // instead of a clear verdict (observed 2026-12-14, run 043619).
    if (!Array.isArray(state.identityObjects) || !state.identityObjects.length) {
        await log("KAIHEN: retained state lacks identityObjects — this part 1 " +
                        "predates the identity handoff fix; rebuild dist/core.js and resend");
        return false;
    }

    globalThis.fsKaihen = state;
    await log("KAIHEN: promotion retained a session — loading kaiHEN from " +
        part2Path);

    // The chain's context shape: the promoted session plus the IPC arena,
    // exactly what the sdcard helpers need (proven by the fork's status mode).
    const context = {state,
        fspSrv: {handle: state.domainSession.handle,
            rootObj: state.domainSession.rootObj},
        candidateHandle: state.candidateHandle, handles: []};
    ensureArena(context);
    arenaSlots(context);

    const sd = openSdCard(context);
    const entry = sdGetEntryType(context, sd, part2Path);

    if (!(entry.transport === 0 && entry.result === 0)) {
        await log("KAIHEN: " + part2Path + " is missing on the SD card — " +
                        "copy the built bundle there (tools/build-kaihen.mjs) plus the " + "/kaihen/bin release set, then retry");
        return false;
    }

    const payload = sdReadFile(context, sd, part2Path, PART2_MAX);
    await log("KAIHEN: part 2 loaded (" + payload.size + " bytes) — eval");

    // Same prelude the fork's launcher sends before src/kaihen.js: run mode,
    // the safe default skips (dx/probes close the loader session copy), and
    // the version-pinned SD manifest.
    globalThis.__KH_MODE = "run";
    globalThis.__KH_SKIP = ["dx", "probes"];
    globalThis.__KH_MANIFEST = SD_MANIFEST;

    // Diagnostic stop (bedrop-fs addition): halt the chain cleanly after the
    // named stage. "" runs the full chain (V4, user-confirmed only); "pm" is
    // the V1 validation brake, "gate-test" the V3 one. The chain's stage
    // runner throws its sentinel at this boundary and run() returns cleanly.
    globalThis.__KH_STOP_AFTER = config.KAIHEN_STOP_AFTER || "";

    // Stale-artifact guard (bedrop-fs addition): part 2 must be the
    // stop-aware build. A pre-stop bundle ignores __KH_STOP_AFTER and would
    // run the chain through the launch stages — consuming the boot on a
    // validation send. The marker is a string literal the minifier cannot
    // alter, so its absence pins the card copy to a stale build; refusing
    // here turns that hazard into a loud, safe stop (promotion verdict and
    // cleanup are untouched either way).
    const source = bytesToSource(payload.bytes);

    if (!source.includes("kaihenDiagnosticStop")) {
        await log("KAIHEN: refusing to eval " + part2Path + " — the copy on the " +
            "SD card is not the stop-aware build (marker 'kaihenDiagnosticStop' " +
            "missing). Re-copy .build/kaihen-payload.js to the card and retry.");
        return false;
    }

    // DIRECT eval on purpose: part 2 is a self-contained strict-mode bundle,
    // but its core helpers resolve ambient names (log, read64, malloc, …)
    // through this scope chain — an indirect eval would drop them.
    const result = eval(source);

    if (result && typeof result.then === "function") {
        await result;
    }

    return true;
}