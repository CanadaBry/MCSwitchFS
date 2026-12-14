import coreRuntime from "../runtime.mjs";

const {
    allocPage,
    cloneObject,
    closeHandle,
    hex32,
    ipcListDirectory,
    ipcReadFileChecked,
    log,
    prepPacket,
    readDomainObjects,
    sendDomainCmd,
    sendIPC,
    write32,
    write8
} = coreRuntime;

/*
 * Phase 3 read-only FS proof for the bedrop-fs port. It runs inside the
 * onElevated hook while the promoted session is still open. Primary target:
 * the savedHandle the run already holds (the user0 mount FS the race created
 * its scratch tree on), so the proof reads the payload's own 1-byte canary
 * file at the bottom of the /hole/canary chain - guaranteed to exist, zero
 * user-data risk. Fallback: open the cmd 110 User content filesystem and walk
 * a bounded slice of it. Nothing is ever written, and handles the stage
 * opened itself are closed before returning. The borrowed savedHandle is
 * never closed: the run cleanup owns it.
 */

// ----- Stage bounds (read-only proof only; writes are out of scope) -----

const FS_PROOF_MAX_DEPTH = 3;
const FS_PROOF_MAX_DIRS = 20;
const FS_PROOF_MAX_QUEUE = 48;
const FS_PROOF_MAX_READ_BYTES = 0x1000;
const FS_PROOF_HEAD_BYTES = 32;
const FS_PROOF_ENTRIES_PER_LINE = 10;
const FS_PROOF_CANARY_MAX_HOPS = 64;
const FS_PROOF_PATH_LOG_LIMIT = 44;

/** Close a domain object through the session, mirroring the promotion cleanup path. */
function closeFsDomainObject(sessionHandle, objectId) {
    if (!sessionHandle || !objectId) {
        return 0xFFFFFFFF;
    }

    const packet = allocPage(0x2000);
    prepPacket(packet, 4, 8, []);
    write8(packet + 0x10n, 2n);
    write32(packet + 0x14n, BigInt(objectId));
    write32(packet + 0x1Cn, 0n);
    return Number(sendIPC(sessionHandle, packet)) >>> 0;
}

/** Shorten a long path for logging, keeping the tail (the canary names live there). */
function shortPath(path) {
    if (path.length <= FS_PROOF_PATH_LOG_LIMIT) {
        return path;
    }

    return "..." + path.slice(path.length - 40);
}

/** Render one directory entry as name=D, name=F(bytes), or name=t<type>. */
function renderEntry(entry) {
    if (entry.type === 0) {
        return entry.name + "=D";
    }

    if (entry.type === 1) {
        return entry.name + "=F(" + entry.size + ")";
    }

    return entry.name + "=t" + entry.type;
}

/** Join a parent directory path and an entry name without doubling slashes. */
function joinFsPath(parent, name) {
    if (parent === "/") {
        return "/" + name;
    }

    return parent + "/" + name;
}

/** One compact line for a directory listing, capped so huge dirs stay readable. */
function formatDirLine(path, listing) {
    const shown = Math.min(listing.entries.length, FS_PROOF_ENTRIES_PER_LINE);
    const parts = [];

    for (let i = 0; i < shown; i++) {
        parts.push(renderEntry(listing.entries[i]));
    }

    let line = "FS PROOF: " + shortPath(path) + " (" + listing.entries.length + " entries): " +
        parts.join(" ");

    if (listing.entries.length > shown) {
        line += " +" + (listing.entries.length - shown) + " more";
    }

    return line;
}

/** Read one candidate file through the handle and log the evidence. */
async function readProofFile(handle, candidate, result) {
    const note = candidate.note ? " " + candidate.note : "";
    await log("FS PROOF: reading " + shortPath(candidate.path) + " (" + candidate.size +
        " bytes)" + note);

    const read = ipcReadFileChecked(handle, candidate.path, FS_PROOF_MAX_READ_BYTES);

    if (read.ok) {
        result.readProof = true;
        result.readPath = candidate.path;

        const head = read.bytes.slice(0, FS_PROOF_HEAD_BYTES);
        const headHex = head.map(function(byte) {
            return byte.toString(16).padStart(2, "0");
        }).join(" ");
        const headAscii = head.map(function(byte) {
            return byte >= 0x20 && byte < 0x7F ? String.fromCharCode(byte) : ".";
        }).join("");

        await log("FS PROOF: READ OK " + shortPath(candidate.path) + ": " +
            read.bytes.length + " bytes");
        await log("FS PROOF: head hex: " + headHex);
        await log("FS PROOF: head ascii: " + headAscii);
        return true;
    }

    await log("FS PROOF: READ FAILED " + shortPath(candidate.path) + " stage=" +
        String(read.stage) + " transport=" + String(read.transport) +
        " result=" + String(read.result));
    return false;
}

/**
 * Descend the single-entry canary chain (nested 32-char "A" directories down
 * to the 1-byte file) and read the file at its end. Returns true when a file
 * was read.
 */
async function descendCanaryChain(handle, canaryDir, result) {
    let dir = canaryDir;
    let hops = 0;

    while (hops <= FS_PROOF_CANARY_MAX_HOPS) {
        let listing = null;

        try {
            listing = ipcListDirectory(handle, dir, 3);
        } catch (listError) {
            await log("FS PROOF: canary listing threw at " + shortPath(dir) + ": " +
                String(listError?.message || listError));
            return false;
        }

        if (listing.error !== 0) {
            await log("FS PROOF: no canary chain at " + shortPath(dir) + " (error=" +
                hex32(listing.error) + ")");
            return false;
        }

        if (listing.entries.length !== 1) {
            await log("FS PROOF: canary chain broken at " + shortPath(dir) + " (" +
                listing.entries.length + " entries)");
            return false;
        }

        const entry = listing.entries[0];

        if (entry.type === 1 && entry.size >= 1 && entry.size <= FS_PROOF_MAX_READ_BYTES) {
            result.canaryHops = hops;
            return await readProofFile(handle, {
                path: joinFsPath(dir, entry.name),
                size: entry.size,
                note: "[canary]"
            }, result);
        }

        if (entry.type !== 0) {
            await log("FS PROOF: canary chain hit entry type " + entry.type + " at " +
                shortPath(dir));
            return false;
        }

        dir = joinFsPath(dir, entry.name);
        hops += 1;
    }

    await log("FS PROOF: canary descent exceeded " + FS_PROOF_CANARY_MAX_HOPS + " hops");
    return false;
}

/** Bounded BFS from "/": returns the smallest small-file candidate, or null. */
async function walkForSmallFile(handle, result) {
    const queue = [{path: "/", depth: 0}];
    const candidates = [];

    while (queue.length > 0 && result.dirsVisited < FS_PROOF_MAX_DIRS) {
        const node = queue.shift();
        let listing = null;

        try {
            listing = ipcListDirectory(handle, node.path, 3);
        } catch (listError) {
            await log("FS PROOF: listing " + shortPath(node.path) + " threw: " +
                String(listError?.message || listError));
        }

        if (!listing) {
            continue;
        }

        if (listing.error !== 0) {
            await log("FS PROOF: listing " + shortPath(node.path) + " failed: error=" +
                hex32(listing.error));
            continue;
        }

        result.dirsVisited += 1;
        result.listingOk = true;

        if (listing.truncated) {
            await log("FS PROOF: " + shortPath(node.path) + " listing truncated at 64 entries");
        }

        await log(formatDirLine(node.path, listing));

        for (const entry of listing.entries) {
            const childPath = joinFsPath(node.path, entry.name);

            if (entry.type === 0) {
                if (node.depth < FS_PROOF_MAX_DEPTH) {
                    if (queue.length < FS_PROOF_MAX_QUEUE) {
                        queue.push({path: childPath, depth: node.depth + 1});
                    } else {
                        result.queueTruncated = true;
                    }
                }
            } else if (entry.type === 1 && entry.size >= 1 &&
                entry.size <= FS_PROOF_MAX_READ_BYTES) {
                candidates.push({path: childPath, size: entry.size, note: ""});
            }
        }
    }

    result.candidateCount = candidates.length;

    let best = null;

    for (const candidate of candidates) {
        if (!best || candidate.size < best.size) {
            best = candidate;
        }
    }

    return best;
}

/**
 * Run the read-only FS proof while the session is elevated. Returns the hook
 * contract {completed, safeToRestore} plus proof details for the outcome record.
 */
export async function runElevatedFsStage(input) {
    const result = {
        completed: false,
        safeToRestore: false,
        listingOk: false,
        readProof: false,
        readPath: "",
        dirsVisited: 0,
        candidateCount: 0,
        canaryHops: -1,
        queueTruncated: false,
        fsUsed: "none"
    };
    const domainSession = input.domainSession;
    const savedHandle = input.savedHandle || 0;
    const scratchDir = input.scratchDir || "/hole";
    const maxReadHex = "0x" + FS_PROOF_MAX_READ_BYTES.toString(16);

    await log("FS PROOF: starting (fs=" + (savedHandle ? "savedHandle(user0)" : "cmd110") +
        ", maxRead=" + maxReadHex + ")");

    let fsHandle = 0;
    let fsDomainObject = 0;
    let handlesClean = true;
    let reachedEnd = false;

    try {
        if (savedHandle) {
            result.fsUsed = "savedHandle";
            let rootListing = null;

            try {
                rootListing = ipcListDirectory(savedHandle, "/", 3);
            } catch (rootError) {
                await log("FS PROOF: savedHandle root listing threw: " +
                    String(rootError?.message || rootError));
            }

            if (rootListing && rootListing.error === 0) {
                result.listingOk = true;
                result.dirsVisited += 1;
                await log(formatDirLine("/", rootListing));
            } else {
                await log("FS PROOF: savedHandle root listing failed" +
                    (rootListing ? " error=" + hex32(rootListing.error) : " (threw)"));
            }

            let holeListing = null;

            try {
                holeListing = ipcListDirectory(savedHandle, scratchDir, 3);
            } catch (holeError) {
                await log("FS PROOF: " + shortPath(scratchDir) + " listing threw: " +
                    String(holeError?.message || holeError));
            }

            if (holeListing && holeListing.error === 0) {
                result.dirsVisited += 1;
                await log(formatDirLine(scratchDir, holeListing));
            } else {
                await log("FS PROOF: " + shortPath(scratchDir) + " listing failed" +
                    (holeListing ? " error=" + hex32(holeListing.error) : " (threw)"));
            }

            const canaryRead = await descendCanaryChain(savedHandle, scratchDir + "/canary", result);

            if (!canaryRead) {
                const best = await walkForSmallFile(savedHandle, result);

                if (best) {
                    await readProofFile(savedHandle, best, result);
                } else {
                    await log("FS PROOF: no file of 1.." + FS_PROOF_MAX_READ_BYTES +
                        " bytes found in the bounded tree");
                }
            }

            reachedEnd = true;
        } else {
            result.fsUsed = "cmd110";

            const openPacket = allocPage(0x2000);
            const openReply = sendDomainCmd(domainSession.handle, domainSession.rootObj, 110,
                                            openPacket, function() {
                                                write32(openPacket + 0x30n, 1n);
                                            }, 4);

            if (!openReply.ok || openReply.transport !== 0 || openReply.result !== 0 ||
                openReply.objCount !== 1) {
                await log("FS PROOF: User content filesystem open failed: ok=" + openReply.ok +
                    " transport=" + openReply.transport + " result=" + openReply.result +
                    " objCount=" + openReply.objCount);
                return result;
            }

            const fsObjects = readDomainObjects(openPacket, openReply.objCount, 0);

            if (!fsObjects.length || !fsObjects[0]) {
                await log("FS PROOF: open returned no IFileSystem object");
                return result;
            }

            fsDomainObject = fsObjects[0];
            fsHandle = cloneObject(domainSession.handle, fsDomainObject);

            if (!fsHandle) {
                await log("FS PROOF: could not clone the User content filesystem handle");
                return result;
            }

            await log("FS PROOF: User content filesystem opened (fsHandle=" + hex32(fsHandle) +
                ")");

            const best = await walkForSmallFile(fsHandle, result);

            if (best) {
                await readProofFile(fsHandle, best, result);
            } else {
                await log("FS PROOF: no file of 1.." + FS_PROOF_MAX_READ_BYTES +
                    " bytes found in the bounded tree");
            }

            reachedEnd = true;
        }
    } catch (stageError) {
        await log("FS PROOF: unexpected error: " + String(stageError?.message || stageError));
    } finally {
        if (fsHandle) {
            try {
                const closeResult = Number(closeHandle(fsHandle)) >>> 0;
                handlesClean = handlesClean && closeResult === 0;
            } catch (closeError) {
                handlesClean = false;
                await log("FS PROOF: fs handle close threw: " +
                    String(closeError?.message || closeError));
            }

            fsHandle = 0;
        }

        if (fsDomainObject) {
            try {
                const objectClose = closeFsDomainObject(domainSession.handle, fsDomainObject);
                handlesClean = handlesClean && objectClose === 0;
            } catch (objectCloseError) {
                handlesClean = false;
                await log("FS PROOF: domain object close threw: " +
                    String(objectCloseError?.message || objectCloseError));
            }

            fsDomainObject = 0;
        }

        result.safeToRestore = handlesClean;
        result.completed = reachedEnd && handlesClean;

        const readVerdict = !reachedEnd ? "SKIPPED" :
            (result.readProof ? "OK" :
                (result.canaryHops >= 0 || result.candidateCount > 0 ? "FAIL" : "NONE"));
        const readLabel = result.readProof ?
            "(" + shortPath(result.readPath) + ")" : "";

        await log("FS PROOF VERDICT: fs=" + result.fsUsed +
            " listing=" + (result.listingOk ? "OK" : "FAIL") +
            " read=" + readVerdict + readLabel +
            " handles=" + (handlesClean ? "clean" : "DIRTY"));

        if (result.queueTruncated) {
            await log("FS PROOF: note: walk queue truncated at " + FS_PROOF_MAX_QUEUE + " paths");
        }
    }

    return result;
}