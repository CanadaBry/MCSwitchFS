# MCSwitchFS

Filesystem privilege escalation for the Nintendo Switch 2, through the bedROP exploit.

MCSwitchFS is a fork of [CivSwitchFS](https://github.com/ItsNerisma/CivSwitchFS), ported from Civilization VII to Minecraft.

MCSwitchFS races `fsp-srv` heap allocations to rewrite a content-storage cache entry, then walks the resulting memory window to find the root filesystem object and its backends. All three stored PIDs are promoted to `1`, and the elevated session is exposed as `globalThis.fspSrv` for follow-up payloads.

Semi-untethered: install the persistent payload once over the network, then every launch runs from the game save with no computer needed.

> [!WARNING]
> A failed wave can write its path bytes at an unknown heap address. Abort guards, heap counters and post-wave checks reduce the risk, but it is not zero. Read [BRICK_RISKS.md](BRICK_RISKS.md) for the failure states and when to hard reboot.

---

### Tested configuration

- Nintendo Switch 2, firmware **23.0.1**
- **Minecraft 1.26.62**
- bedROP Remote JS Loader already running

---

### Requirements

- Node.js **20 or later** and npm
- A Switch 2 with the bedROP Remote JS Loader running and reachable on the local network during the install

---

### Usage

Install dependencies once from this repository:

```bash
npm install
```

#### Install the persistent payload

With the bedROP Remote JS Loader running, install the persistent image:

```bash
npm run persist -- <console-ip>
```

Wait for `Installed. Restart the game, then Load a game.` before continuing. The installer does not back up the old save.

#### Stream the log to your PC (optional)

You can persist version of the save including an UDP logs streamer

```bash
npm run persist -- <console-ip> --relay <pc-ip>
```

Open a second terminal on the PC, in this repository, and start the receiver:

```bash
npm run relay
```

Leave it running before the game loads the save: a receiver started later only sees the rest of the run. It prints the address it listens on, the file it writes under `logs/`, and this machine's addresses. It will listen as long as it is open, no need to relaunch it between runs.

#### Launch from the save

Restart Minecraft, then load the save prepared for MCSwitchFS. The persistent image starts the exploit and payload from that save. No computer or network connection is needed for later launches.

#### Send a single run from the PC

The network send talks to the same loader the save starts. That loader must be waiting at its `Awaiting payload at <ip>:<port>` line before a send can connect. After loading the save, press **B**: the payload finishes the current wave, cleans up and stops, and the loader goes back to waiting.

With the loader waiting, send one run and keep its full log on the PC:

```bash
npm run send -- --save-logs <console-ip>
```

Every log line lands in a timestamped file under `logs/`, and the command prints the file path before the run starts. Verbose summaries turn on automatically. Without `--save-logs`, the same send scrolls the log in the terminal.

#### Controls

- **B** or **Cancel**: finish the current wave, clean up, then stop without starting more waves or attempts
- **Y**: toggle between normal and verbose summaries

These controls work while the exploit is running.

---

### How it works

Read [HOW_IT_WORKS.md](HOW_IT_WORKS.md) for the exploit walkthrough, from the heap gate to cache-entry rewrite and PID promotion. The wave timing and all tunable constants are in [src/core/config.mjs](src/core/config.mjs).

---

### Follow-up payloads

After the exploit reports success, send follow-up payloads that use `globalThis.fspSrv` for filesystem operations. See [examples/user-storage.mjs](examples/user-storage.mjs):

```bash
npm run example:user-storage -- <console-ip>
```

---

### Troubleshooting

- **Sometimes you can just be unlucky**: typically maybe you won't alias, a reboot can help in that case
- **Hang on verifying the adress**: that can happen, just hard reboot
- **Multiple fail attempts after restart**: that can happen too, just play with the heap: air plane mode on and off while in game, waiting a bit in the menu, stuff like that can help
- **`You just Civ Sevened your machine in 7.0 s (1 burst), congrats!`**: the exploit succeeded and the elevated session is available as `globalThis.fspSrv` for follow-up payloads. The burst count says how many pages the sweep had to hold.
- **`The heap window sits N pages above the shot band`**: the gate is draining the level before the attempts, read-fill first, then committed write cycles. A cap that never comes down to the band still lets the attempts run, with the verdict on the log. If they all miss, relaunch the game: its next fresh boot starts in the band.
- **`Cache alias readback=original · miss=total`** (a short): the write stopped below the array, which proves the run is bigger than the entry assumed. The next attempt holds one more page. Six full shorts mean the run is past the attempt budget: relaunch the game for a fresh boot.
- **`replay=1/2` in the `ATTEMPT STATE` line**: the shot aliased but the address stage found no plan, so the same configuration is rebuilt instead of moving to the next schedule entry.
- You can use a persisted save with relay also to gather logs
- **`STATE IS SAFE TO RESTART`**: cleanup verified that workers stopped, the candidate cache is safe or retired, `/hole` is gone, tracked allocations were released, all PID writes were restored, and no retained endpoint is active. No known hazard forces a hard reboot before shutting down, but the hard reboot stays the lowest-risk exit, and the next run needs it anyway for a fresh heap.
- **`STATE IS UNSAFE`**: do not close the game or reboot normally. Hard reboot by holding the power button for 15 seconds. See [the hard reboot explanation](BRICK_RISKS.md#why-a-hard-reboot-is-the-safe-option-here).
- **`STATE IS UNKNOWN`**: cleanup could not be verified. Treat it as unsafe and hard reboot as described above.

---

### Credits

- **[falsidge/bedROP](https://github.com/falsidge/bedROP)**: the bedROP exploit — Minecraft Bedrock entrypoint and Remote JS Loader the payload runs inside
- **[ItsNerisma/CivSwitchFS](https://github.com/ItsNerisma/CivSwitchFS)**: the upstream this fork is based on; race stack, heap layout, and promotion logic by Nerisma
- **[Gezine/CivSwitch](https://github.com/Gezine/CivSwitch)**: userland exploit and persistent installer
- **[pepsipu/ns2jb](https://gitlab.com/pepsipu/ns2jb)**: original FS exploit
- **Slapah/CivSwitch**: first working ns2jb port for Civ VII. After his code was stolen, he chose to remove it.
- **[Kurumuz/ns2jb](https://gitlab.com/kurumuz/ns2jb)**: improved version of ns2jb
- **Alula**: improved FS acquisition advice
- **[so1anum/ns2jb](https://gitlab.com/so1anum/ns2jb)**: new heap grooming techniques
- **Ave**: listened to all of my shit for days

---

### License

The original code in this repository is distributed under the MIT license. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for detailed notices and credits.
