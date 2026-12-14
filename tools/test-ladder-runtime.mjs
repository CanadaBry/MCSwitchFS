/*
 * Runtime shot-plan path test (MC port, 2026-12-13).
 *
 * The console ladder runs planAimLadder -> planShotComposition -> createFspIdentityConfig
 * -> configurePayload, the ladder branch of resolveShotPlan in core.js. The suite only
 * covered planSafeShots, so the runtime ceiling was invisible to green tests: MC logged
 * "no safe rung for run 5..12 at this guard budget" while every test passed. This file
 * replicates that branch end to end and pins the reach at the shipped SLOT_SIZE.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {createFspIdentityConfig, planAimLadder, planShotComposition,
    predictMarkerOffset} from "../src/core/config.mjs";
import {ROOT} from "./bundle.mjs";

let activeCapture = null;

globalThis.__CIVSWITCH_CORE_API__ = {
    write8(address, value) {
        activeCapture.bytes.set(address, Number(value));
    },
    writeXDesc(request, mode, buffer, length) {
        activeCapture.descriptors.push({request, mode, buffer, length});
    }
};

const {configurePayload} = await import("../src/core/helpers/wave.mjs");

const baseConfig = createFspIdentityConfig({pathSparePhase: "base"});
const tailBytes = [0xC2, 0x80, 0x02, 0x00];
const triggerBuf = 0x100000n;
const fragmentBufs = [0x200000n, 0x210000n, 0x220000n, 0x230000n];
const REQ = Array.from({length: 13}, (_, index) => 0x300000n + BigInt(index * 0x10000));

/*
 * The ladder branch of resolveShotPlan, replicated: the rung source is planAimLadder at the
 * configured guard count and run cap, and every rung is composed at the configured SLOT_SIZE.
 * The slot-size pass-through is the load-bearing part — without it the budget computes at
 * planShotComposition's 0x800 default and the run 5+ ceiling returns.
 */
function resolveLadder(config) {
    const ladder = planAimLadder({guardCount: config.LADDER_GUARD_COUNT,
        maxRunPages: config.LADDER_MAX_RUN_PAGES});
    const shots = [];
    const overBudget = [];

    for (const shot of ladder) {
        const composition = planShotComposition({guardCount: shot.guardCount, aim: shot.aim,
            slotSize: config.SLOT_SIZE});

        if (!composition) {
            overBudget.push(shot.runPages);
            continue;
        }

        shots.push({...shot, ...composition});
    }

    return {shots: shots, overBudget: overBudget};
}

const {shots, overBudget} = resolveLadder(baseConfig);

/*
 * The reach at the shipped 0x800 pieces: run 1 puts the buffer past the array at the
 * eight-chunk dose and is skipped, runs 2..4 fit the four path slots (run 4 lands exactly on
 * the five-piece window), and every rung from 5 up needs a sixth piece or more. These lists are
 * the pin — a slot-size or budget change that moves the reach has to say so here instead of
 * rediscovering it on the console. Run 5+ is the structural wall the kernel's 0x800 pointer-buffer
 * cap (P = 0x800, logs/20261213-211515-407Z.log) imposes, and the reason the lever-1 bench shapes
 * the run down into 2..4 instead of raising the piece size past what the kernel allows.
 */
assert.deepEqual(shots.map(shot => shot.runPages), [2, 3, 4],
                 "the ladder reaches run 4 at the shipped slot size");
assert.deepEqual(overBudget, [5, 6, 7, 8, 9, 10, 11, 12],
                 "run 5 is the first over-budget rung — the kernel-cap wall");

/*
 * Every rung fires the same fixed dose (LADDER_GUARD_COUNT guards, two chunks each) and the
 * aim is purely the run's distance under that dose: one page carved, three chunks into the
 * second, so aim(k) = (k-1) * 0x1000 - 3 * 0x330.
 */
for (const shot of shots) {
    assert.equal(shot.guardCount, baseConfig.LADDER_GUARD_COUNT);
    assert.equal(shot.guardChunks, shot.guardCount * 2);
    assert.equal(shot.aim, predictMarkerOffset({runPages: shot.runPages,
        guardChunks: shot.guardChunks}), "rung " + shot.runPages + " aims its own distance");
    assert.ok(shot.aim > 0);
}

/* Ascending aim is what makes each miss a proof instead of a bet. */
const aims = shots.map(shot => shot.aim);
assert.deepEqual(aims.slice().sort((left, right) => left - right), aims,
                 "the ladder fires ascending, so a short leaves one run above");

/*
 * The kernel-cap wall: at the shipped 0x800 pieces run 4 sits exactly on the four-fragment cap
 * and run 5 needs a sixth piece, so planShotComposition rejects it — the ceiling the MC log
 * showed ("no safe rung for run 5..12"). The 0x2000 raise that once lifted this was dead at the
 * transport layer (the kernel copies exactly P = 0x800 per descriptor), so the wall stands and
 * the run has to be shaped down into reach instead. This pair pins both sides of the wall.
 */
const shippedSlot = baseConfig.SLOT_SIZE;
const run4 = planAimLadder({guardCount: baseConfig.LADDER_GUARD_COUNT, maxRunPages: 4})
    .find(shot => shot.runPages === 4);
const run5 = planAimLadder({guardCount: baseConfig.LADDER_GUARD_COUNT, maxRunPages: 5})
    .find(shot => shot.runPages === 5);

assert.ok(planShotComposition({guardCount: run4.guardCount, aim: run4.aim, slotSize: shippedSlot}),
          "run 4 is the cap at the shipped slot size");
assert.equal(planShotComposition({guardCount: run5.guardCount, aim: run5.aim, slotSize: shippedSlot}),
             null, "run 5 is the ceiling at the shipped slot size — the kernel-cap wall");

/*
 * Per-rung composition: the pieces fit the transport, the roles stay disjoint, and the
 * payload never exceeds the five-piece window configurePayload enforces.
 */
for (const shot of shots) {
    const {pieces, fragmentRoles, spareRoles, guardRoles, payloadBytes} = shot;

    assert.ok(pieces >= 2, "the normalizer bug only fires on a multi-buffer path");
    assert.equal(pieces * baseConfig.SLOT_SIZE, payloadBytes,
                 "rung " + shot.runPages + " payload is piece-aligned");
    assert.ok(payloadBytes <= baseConfig.SLOT_SIZE * 5,
              "rung " + shot.runPages + " fits the transport window");
    assert.equal(fragmentRoles.length, pieces - 1);
    assert.ok(fragmentRoles.length <= 4, "four path slots exist");
    assert.deepEqual(guardRoles, [7, 8, 10, 11],
                     "every rung launches the rename slots the gates read");

    const roles = fragmentRoles.concat(spareRoles, guardRoles);
    assert.equal(new Set(roles).size, roles.length,
                 "rung " + shot.runPages + " role sets are disjoint");

    for (const role of roles) {
        assert.ok(Number.isInteger(role) && role >= 2 && role <= 11,
                  "role " + role + " is a wave slot");
    }
}

/*
 * End to end: the composed rung becomes the per-attempt config, and configurePayload must
 * accept it and write exactly the planned payload. Both spare arms are checked — dynamic is
 * the shipped arm (spare requests disappear), base is the reference (spares carry one filler
 * byte so the role count never changes shape).
 */
function readPayloadByte(captured, offset, config) {
    let address;

    if (offset < config.SLOT_SIZE) {
        address = triggerBuf + BigInt(offset);
    } else {
        const pieceIndex = Math.floor(offset / config.SLOT_SIZE);
        const pieceOffset = offset % config.SLOT_SIZE;

        address = fragmentBufs[pieceIndex - 1] + BigInt(pieceOffset);
    }

    assert.ok(captured.bytes.has(address), "missing payload byte at 0x" + offset.toString(16));

    return captured.bytes.get(address);
}

for (const shot of shots) {
    for (const phase of ["dynamic", "base"]) {
        const config = createFspIdentityConfig({shot: shot, attempt: 1, pathSparePhase: phase});

        assert.equal(config.MARKER_OFFSET, shot.aim, "the rung arms its own aim");
        assert.equal(config.PAYLOAD_BYTES, shot.payloadBytes);
        assert.deepEqual(config.FRAGMENT_ROLES, shot.fragmentRoles);
        assert.deepEqual(config.GUARD_ROLES, shot.guardRoles);

        if (phase === "dynamic") {
            assert.deepEqual(config.SPARE_PATH_ROLES, [], "dynamic drops the spare requests");
        } else {
            assert.deepEqual(config.SPARE_PATH_ROLES, shot.spareRoles);
        }

        activeCapture = {bytes: new Map(), descriptors: []};
        const result = configurePayload(tailBytes,
                                        {config, markerOffset: shot.aim, REQ, fragmentBufs,
                                            triggerBuf});

        assert.equal(result.configured, true,
                     "rung " + shot.runPages + " (" + phase + ") configures: " + result.error);

        /* The payload bytes: prefix, tail at the aim, terminator, inert filler behind it. */
        assert.deepEqual([0, 1, 2, 3].map(offset => readPayloadByte(activeCapture, offset, config)),
                         [0x2F, 0x2E, 0x2E, 0x5C], "the payload is a path");

        for (let index = 0; index < tailBytes.length; index++) {
            assert.equal(readPayloadByte(activeCapture, shot.aim + index, config), tailBytes[index],
                         "rung " + shot.runPages + " tail byte " + index);
        }

        assert.equal(readPayloadByte(activeCapture, shot.aim + tailBytes.length, config), 0,
                     "the copy stops at the NUL");
        assert.equal(readPayloadByte(activeCapture, shot.payloadBytes - 1, config), 0x42,
                     "the filler behind the terminator never reaches the heap");

        /* The descriptors: full-slot fragments in role order, then one-byte spares in base. */
        const expected = [];

        for (let piece = 1; piece <= shot.fragmentRoles.length; piece++) {
            expected.push({request: REQ[shot.fragmentRoles[piece - 1]], mode: 8,
                buffer: fragmentBufs[piece - 1], length: baseConfig.SLOT_SIZE});
        }

        if (phase === "base") {
            for (const role of shot.spareRoles) {
                expected.push({request: REQ[role], mode: 8, buffer: fragmentBufs[role - 2],
                    length: 1});
            }
        }

        assert.deepEqual(activeCapture.descriptors, expected,
                         "rung " + shot.runPages + " (" + phase + ") arms its roles");
    }
}

/*
 * The attempt budget must cover a full climb of the reachable ladder: worst case every rung
 * reads LADDER_CONFIRM_SHORTS confirmed shorts before the next one fires, and the run ends
 * only when the ladder is exhausted.
 */
assert.ok(shots.length * baseConfig.LADDER_CONFIRM_SHORTS <= baseConfig.BENCH_ATTEMPT_LIMIT,
          "the attempt budget exhausts the reachable ladder");

/*
 * The pass-through pin. resolveShotPlan lives in the payload bundle, not in a module the
 * tests import, so the scan is the only faithful check: the composition call must carry
 * slotSize from the configured value. The shipped size is 0x800 today — the same as
 * planShotComposition's default — so the pass-through is invisible now, but it is the safeguard
 * that keeps the budget honest if SLOT_SIZE ever moves again (a 0x2000-style raise would
 * otherwise silently compose at 0x800 and re-impose the run 5+ ceiling while these tests stay
 * green).
 */
const coreSource = fs.readFileSync(path.join(ROOT, "src", "core.js"), "utf8");
assert.match(coreSource, /planShotComposition\(\{[^}]*slotSize:\s*base\.SLOT_SIZE/,
             "resolveShotPlan composes at the configured SLOT_SIZE");

console.log("Runtime ladder path tests passed.");