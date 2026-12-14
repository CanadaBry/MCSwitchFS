/*
 * SDK offsets for the Minecraft (Bedrock) SDK module, firmware 23.0.1, in the
 * BedROP payload environment.
 *
 * tools/bundle.mjs injects them into the payload, so the exploit code never
 * spells an offset out by hand.
 *
 * Every value is sdk_base-relative and was derived INDEPENDENTLY for this port.
 * Single source of truth: bedrop-fs/offsets/mc-offsets.json, verified 34/34 by
 * bedrop-fs/tools/verify-mc-offsets.mjs against the full image-B dump
 * (bedrop-fs/logs/fulldump-2026-12-13-16-5.bin) and the SDK symbol table;
 * derivation record in bedrop-fs/logs/mc-offsets.md. The upstream Civ 7 values
 * differ by build — do not mix the two tables.
 */

// ----- TLS / IPC internals -----
const IPC_SEND_DISPATCHER = sdk_base + 0x157df0n; // nn::sf::hipc::SendSyncRequest(handle, buf, size): checks tpidrro_el0, calls svc. Live-verified by the foundation probe.

// ----- Mount table / FS internals -----
const F_FindMount = sdk_base + 0xae940n; // nn::fs::detail::Find(FileSystemAccessor**, const char*); arg-shuffle thunk

// ----- Service Manager (sm:) -----
const SM_Initialize = sdk_base + 0x158dc0n; // InitializeHipcServiceResolution
const SM_GetService = sdk_base + 0x158f40n; // ConnectToHipcService(out_handle, name)
const SM_Finalize = sdk_base + 0x158df0n; // FinalizeHipcServiceResolution

// ----- Handle management -----
const F_CloseHandle = sdk_base + 0x175644n; // svc #0x16 wrapper (svc; ret)

// ----- nn::socket (UDP log relay) -----
// PC-relative `b` thunks into GOT veneers (linker artifact: several thunks share
// an encoding); resolved by BedROP itself and re-confirmed against the symbol table.
const F_Socket     = sdk_base + 0x159980n; // nn::socket::Socket(int, int, int)
const F_Connect    = sdk_base + 0x159890n; // nn::socket::Connect(int, const sockaddr*, uint)
const F_Send       = sdk_base + 0x159810n; // nn::socket::Send(int, const void*, size_t, int)
const F_SockClose  = sdk_base + 0x1599d0n; // nn::socket::Close(int)

// ----- Threading (nn::os::*), confirmed against image B -----
const F_Sleep = sdk_base + 0x140c70n; // nn::os::SleepThread(nanoseconds)
const F_Tick = sdk_base + 0x140db0n; // nn::os::GetSystemTick -> returns u64 counter
/*
 * Native counter: 31.25 MHz here, same as Civ 7, while a legacy SDK reports 19.2 MHz.
 * Every microsecond figure the wave gates compare comes from this number, so
 * `calibrateSystemTickFrequency` (time.js) measures it against a known sleep at
 * startup and rewrites this binding. (A bedROPfs cross-reference measured ~31.69 MHz
 * on MC, within 5% of the default.)
 */
let SYSTEM_TICK_FREQUENCY_HZ = 31250000;

// ----- ROP frame gadgets (for worker thread execution chains) -----
// Derived by exact instruction-sequence matching over image B
// (bedrop-fs/tools/gadgets-seq-imageB.mjs): LOAD_TABLE/CALL4/LONGJMP are UNIQUE
// matches; SAVE_RESULT is the canonical first of 12 identical sequences.
const GADGET_LOAD_TABLE = sdk_base + 0x50074n; // ldr x8,[x21]; add x0,x8,w20; restore args from slot; ret
const GADGET_CALL4 = sdk_base + 0x3b2070n; // x0-x3 from x25/x21/x20/x19; blr [x8+0x70]
const GADGET_SAVE_RESULT = sdk_base + 0x1a8740n; // str x0,[x19]; restore; ret
const GADGET_LONGJMP = sdk_base + 0x5b2534n; // restore x19-x30 + sp from frame; br x30 (thread entry)
const GADGET_MEMSET = sdk_base + 0x583a40n; // memset(dst, val, len) - libc symbol
const GADGET_MEMCPY = sdk_base + 0x583770n; // memcpy(dst, src, len) - libc symbol; BedROP's sdk_base anchor

// ----- Synchronization (nn::os::*) -----
const F_WaitForAddress = sdk_base + 0x17588cn; // WaitForAddress(addr, type, value, timeout_ns); svc #0x34; ret passthrough
const F_SignalToAddress = sdk_base + 0x175774n; // SignalToAddress(addr, type, value, count); svc #0x35; ret passthrough

/*
 * Raw SVC wrappers: bare kernel calls with no nn::os bookkeeping around them.
 * The svc numbers are kernel ABI (stable across SDK builds); the wrapper offsets
 * are image-B-specific, from the svc scan (bedrop-fs/tools/svcscan-imageB.mjs).
 * Calling svcCreateThread directly is what avoids the nn::os::CreateThread hang.
 */
const SVC_CreateThread = sdk_base + 0x17558cn; // svc #0x08; x0=&out_handle, x1=entry, x2=arg, x3=stack_top, w4=prio, w5=core
const SVC_StartThread = sdk_base + 0x1755a4n; // svc #0x09; w0=handle
const SVC_ExitThread = sdk_base + 0x1755acn; // svc #0x0A; never returns. NOT svc #0x07 (ExitProcess!)
const SVC_WaitSync = sdk_base + 0x175654n; // svc #0x18; x0=&out_idx, x1=handles, w2=count, x3=timeout_ns

/*
 * The MC nn::os priority/core-mask readers (0x140c30 / 0x140d30) use a
 * struct-deref convention that does not match the raw out-param calling style
 * these thread helpers expect, and the fixed-priority worker scheduling
 * (threads.js) never queries live threads. Held at 0n so nothing can call them
 * by mistake; the derived values are recorded in mc-offsets.json.
 */
const SVC_GetThreadPriority = 0n; // unused: fixed-priority scheduling (threads.js)
const SVC_GetThreadCoreMask = 0n; // unused: fixed-priority scheduling (threads.js)

/*
 * svcSetThreadCoreMask (svc #0x0F) takes w0=handle, w1=ideal_core and
 * x2=affinity_mask. Derived directly (svc #0x0F; ret @ 0x1755fc); the runtime
 * scan in threads.js findSvcSetCoreMask stays as a fallback for a zero value.
 */
var SVC_SetThreadCoreMask = sdk_base + 0x1755fcn;

/*
 * nn::os thread-manager list: NOT derived for this build. It is a private-layout
 * data global (instance pointer) whose node offsets differ between SDK builds,
 * and this port uses fixed-priority worker scheduling instead (threads.js), so
 * the walk never reads it. Held at 0n as a declared binding.
 */
const THREAD_MANAGER_PTR = 0n;