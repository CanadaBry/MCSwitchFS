/*
 * Host-side test for the reservation-group wrapper. The counters and the group only exist on
 * the console, so this drives the helper over a fake runtime API and checks the two properties
 * production depends on: the wrapper opens a group with the requested count and never reads
 * allocation counters.
 */

import assert from "node:assert/strict";

const calls = {counters: 0, groups: 0};
const lines = [];

globalThis.log = async message => {
    lines.push(message);
};

globalThis.__CIVSWITCH_CORE_API__ = {
    waitMs: () => Promise.resolve(),
    openReservationGroup: (rootSession, pktBuf, count) => {
        calls.groups++;
        return {ok: true, count, rootSession};
    },
    readAllocationCounters: () => {
        calls.counters++;
        return null;
    }
};

const {openReservationGroupCycle} = await import("../src/core/helpers/group-trace.mjs");

const group = openReservationGroupCycle({
    label: "pin-group-cycle", pktBuf: null, rootSession: 7
});

assert.equal(group.ok, true);
assert.equal(group.count, 59);
assert.equal(group.rootSession, 7);
assert.equal(calls.groups, 1);
assert.equal(calls.counters, 0);
assert.equal(lines.length, 0);

// the count stays a parameter, so the helper does not hard-code 59 twice

const smallGroup = openReservationGroupCycle({
    label: "pin-group-cycle", pktBuf: null, rootSession: 7, count: 4
});

assert.equal(smallGroup.count, 4);
assert.equal(calls.groups, 2);
assert.equal(calls.counters, 0);

console.log("Group cycle wrapper tests passed.");
