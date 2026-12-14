import coreRuntime from "../runtime.mjs";

const {openReservationGroup} = coreRuntime;

/** Open a reservation group; kept as the shared wrapper around the core binding. */
export function openReservationGroupCycle({pktBuf, rootSession, count = 59}) {
    return openReservationGroup(rootSession, pktBuf, count);
}
