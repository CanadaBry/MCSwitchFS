import {readEntryTypeChecked} from "../ipc/entry-type.mjs";
import coreRuntime from "../runtime.mjs";

const {
    hex32,
    ipcCommitChecked,
    ipcDeleteFileChecked,
    ipcReadFileChecked,
    ipcWriteFileChecked,
    log
} = coreRuntime;

/*
 * Phase 3 write proof for the bedrop-fs port. It runs inside the onElevated
 * hook while the promoted session is still open, and it proves FS WRITE by
 * round-tripping one small file entirely inside the payload's own /hole
 * scratch tree: create + write, commit, read back and compare, delete, commit,
 * verify the entry is gone. Nothing outside the scratch directory is touched,
 * no user data is involved, and the run cleanup would delete the tree anyway.
 *
 * The stage never throws and holds no handles of its own (the write helper
 * opens and closes its IFile internally), so it cannot leave the session in a
 * state that would block PID restoration. A stale proof file from an earlier
 * run is removed before the proof starts so the run is deterministic.
 */

// ----- Stage bounds (write proof only; the target path is fixed) -----

const FS_WRITE_PROOF_NAME = "fs_write_proof";
const FS_WRITE_PROOF_MAGIC = "CIVFS-BEDROP FS WRITE PROOF\n";
const FS_WRITE_PROOF_SIZE = 64;
const FS_WRITE_PROOF_FILL = 0xA5;
const FS_WRITE_PROOF_READ_BACK = 256;
const FS_WRITE_PROOF_HEAD_BYTES = 32;
const ENTRY_NOT_FOUND = 0x202;

/** Build the fixed proof payload: the magic string, then a fill pattern. */
function buildProofBytes() {
    const bytes = [];

    for (let i = 0; i < FS_WRITE_PROOF_SIZE; i++) {
        if (i < FS_WRITE_PROOF_MAGIC.length) {
            bytes.push(FS_WRITE_PROOF_MAGIC.charCodeAt(i));
        } else {
            bytes.push(FS_WRITE_PROOF_FILL);
        }
    }

    return bytes;
}

/** Render a Checked IPC reply compactly for log lines. */
function formatFsReply(reply) {
    const transport = reply.transport === null ? "null" : hex32(reply.transport);
    const result = reply.result === null ? "null" : hex32(reply.result);

    return "transport=" + transport + " result=" + result;
}

/** Render a readEntryTypeChecked reply compactly for log lines. */
function formatEntryReply(reply) {
    if (reply.transport !== 0) {
        return "transport=" + hex32(reply.transport);
    }

    if (reply.result !== 0) {
        return "result=" + hex32(reply.result);
    }

    return "type=" + reply.type;
}

/** Log the head of a byte buffer as hex and ascii, matching the read stage. */
async function logByteHead(label, bytes) {
    const head = bytes.slice(0, FS_WRITE_PROOF_HEAD_BYTES);
    const headHex = head.map(function(byte) {
        return byte.toString(16).padStart(2, "0");
    }).join(" ");
    const headAscii = head.map(function(byte) {
        return byte >= 0x20 && byte < 0x7F ? String.fromCharCode(byte) : ".";
    }).join("");

    await log("FS WRITE PROOF: " + label + " head hex: " + headHex);
    await log("FS WRITE PROOF: " + label + " head ascii: " + headAscii);
}

/** Remove the proof file if it may exist, so a failed proof leaves no residue. */
async function deleteProofFile(savedHandle, targetPath) {
    const deleteReply = ipcDeleteFileChecked(savedHandle, targetPath);

    if (deleteReply.transport !== 0 || deleteReply.result !== 0) {
        await log("FS WRITE PROOF: cleanup delete failed: " + formatFsReply(deleteReply));
        return false;
    }

    await log("FS WRITE PROOF: cleanup delete OK");
    return true;
}

/**
 * Run the FS write proof while the session is elevated. Returns the hook
 * contract {completed, safeToRestore} plus per-step detail for the outcome
 * record. completed is true only when every proof step succeeded; without a
 * savedHandle the stage skips cleanly instead of failing the handoff.
 */
export async function runElevatedFsWriteStage(input) {
    const result = {
        completed: false,
        safeToRestore: true,
        writeOk: false,
        commitOk: false,
        verifyOk: false,
        deleteOk: false,
        absentOk: false,
        skipped: false
    };
    const savedHandle = input.savedHandle || 0;
    const scratchDir = input.scratchDir || "/hole";
    const targetPath = scratchDir + "/" + FS_WRITE_PROOF_NAME;
    const proofBytes = buildProofBytes();
    let fileMayExist = false;

    await log("FS WRITE PROOF: starting (target=" + targetPath + ", size=" +
        FS_WRITE_PROOF_SIZE + ")");

    if (!savedHandle) {
        result.skipped = true;
        result.completed = true;
        result.safeToRestore = true;
        await log("FS WRITE PROOF: no savedHandle in the hook input; skipping the write proof");
        await log("FS WRITE PROOF VERDICT: skipped (no savedHandle)");
        return result;
    }

    try {
        // ----- Pre-check: the proof path must be absent (or stale-self-healed) -----

        const preCheck = readEntryTypeChecked(savedHandle, targetPath);

        if (preCheck.transport !== 0) {
            await log("FS WRITE PROOF: pre-check transport failure: " +
                formatEntryReply(preCheck));
            return result;
        }

        if (preCheck.result === 0 && preCheck.type === 1) {
            await log("FS WRITE PROOF: stale proof file found (" +
                formatEntryReply(preCheck) + "); deleting it before the proof");
            const staleDeleted = await deleteProofFile(savedHandle, targetPath);

            if (!staleDeleted) {
                return result;
            }
        } else if (preCheck.result === 0) {
            await log("FS WRITE PROOF: proof path exists as entry type " + preCheck.type +
                " (" + formatEntryReply(preCheck) + "); refusing to touch it");
            return result;
        } else if (preCheck.result !== ENTRY_NOT_FOUND) {
            await log("FS WRITE PROOF: pre-check failed: " + formatEntryReply(preCheck));
            return result;
        }

        // ----- Write: create + open + write-with-flush in one checked helper -----

        const write = ipcWriteFileChecked(savedHandle, targetPath, proofBytes);
        fileMayExist = true;

        if (!write.ok) {
            await log("FS WRITE PROOF: write failed at stage=" + String(write.stage) + ": " +
                formatFsReply(write));
            return result;
        }

        result.writeOk = true;
        await log("FS WRITE PROOF: write OK (" + proofBytes.length + " bytes)");

        // ----- Commit: flush the write to storage, like setup commits its scratch -----

        const commit = ipcCommitChecked(savedHandle);

        if (commit.transport !== 0 || commit.result !== 0) {
            await log("FS WRITE PROOF: commit failed: " + formatFsReply(commit));
            return result;
        }

        result.commitOk = true;
        await log("FS WRITE PROOF: commit OK");

        // ----- Verify: read the file back and compare it byte for byte -----

        const readBack = ipcReadFileChecked(savedHandle, targetPath, FS_WRITE_PROOF_READ_BACK);

        if (!readBack.ok) {
            await log("FS WRITE PROOF: read-back failed at stage=" + String(readBack.stage) +
                ": " + formatFsReply(readBack));
            return result;
        }

        await logByteHead("read-back", readBack.bytes);

        const sameLength = readBack.bytes.length === proofBytes.length;
        let sameBytes = sameLength;

        for (let i = 0; sameBytes && i < proofBytes.length; i++) {
            if (readBack.bytes[i] !== proofBytes[i]) {
                sameBytes = false;
            }
        }

        if (!sameBytes) {
            await log("FS WRITE PROOF: read-back MISMATCH (length=" + readBack.bytes.length +
                " expected=" + proofBytes.length + ")");
            return result;
        }

        result.verifyOk = true;
        await log("FS WRITE PROOF: verify OK (" + readBack.bytes.length +
            " bytes match)");

        // ----- Delete: remove the proof file, commit, and prove it is gone -----

        const deleteReply = ipcDeleteFileChecked(savedHandle, targetPath);

        if (deleteReply.transport !== 0 || deleteReply.result !== 0) {
            await log("FS WRITE PROOF: delete failed: " + formatFsReply(deleteReply));
            return result;
        }

        fileMayExist = false;
        result.deleteOk = true;
        await log("FS WRITE PROOF: delete OK");

        const deleteCommit = ipcCommitChecked(savedHandle);

        if (deleteCommit.transport !== 0 || deleteCommit.result !== 0) {
            await log("FS WRITE PROOF: post-delete commit failed: " +
                formatFsReply(deleteCommit));
            return result;
        }

        await log("FS WRITE PROOF: post-delete commit OK");

        const absence = readEntryTypeChecked(savedHandle, targetPath);

        if (absence.transport !== 0 || absence.result !== ENTRY_NOT_FOUND) {
            await log("FS WRITE PROOF: absence check failed: " + formatEntryReply(absence));
            return result;
        }

        result.absentOk = true;
        result.completed = result.writeOk && result.commitOk && result.verifyOk &&
            result.deleteOk && result.absentOk;
        await log("FS WRITE PROOF: absence confirmed (ENTRY_NOT_FOUND)");
    } catch (stageError) {
        await log("FS WRITE PROOF: unexpected error: " + String(stageError?.message || stageError));
    } finally {
        if (fileMayExist) {
            await log("FS WRITE PROOF: cleaning up the proof file after a failed proof");
            await deleteProofFile(savedHandle, targetPath);
        }

        const verdict = result.skipped ? "skipped (no savedHandle)" :
            ("write=" + (result.writeOk ? "OK" : "FAIL") +
                " commit=" + (result.commitOk ? "OK" : "FAIL") +
                " verify=" + (result.verifyOk ? "OK" : "FAIL") +
                " delete=" + (result.deleteOk ? "OK" : "FAIL") +
                " absent=" + (result.absentOk ? "OK" : "FAIL") +
                " handles=clean");

        await log("FS WRITE PROOF VERDICT: " + verdict);
    }

    return result;
}