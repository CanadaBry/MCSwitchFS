#!/usr/bin/env node
/*
 * Build the kaiHEN part-2 payload into .build/kaihen-payload.js.
 *
 * Part 2 is the kaiHEN chain entry (src/kaihen.js, ported from the
 * CivSwitchFS-kaiHEN fork) bundled against our core. It is NOT sent: the
 * bridge (src/kaihen-bridge.mjs) reads it from the SD card through the
 * promoted session and evals it in the same payload run. Stage the output
 * manually at /kaihen/payload.js, next to the /kaihen/bin release set
 * (kaiHEN 20261201: bootstrap.bin, ro/main, hen/main, game/main,
 * attach/subsdk + the support descriptor).
 *
 * The bridge reads at most 512 KB (PART2_MAX); the bundle tool enforces the
 * stricter 500 KB loader cap at build time.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {buildPayload, ROOT} from "./bundle.mjs";

const outDir = path.join(ROOT, ".build");
const outFile = path.join(outDir, "kaihen-payload.js");

fs.mkdirSync(outDir, {recursive: true});

const result = await buildPayload({entry: path.join(ROOT, "src/kaihen.js")});
fs.writeFileSync(outFile, result.payload);

const digest = crypto.createHash("sha256")
    .update(result.payload, "utf8")
    .digest("hex");

console.log(`built ${path.relative(ROOT, outFile)} (${result.bytes} bytes)`);
console.log(`sha256 ${digest}`);
console.log("stage at /kaihen/payload.js on the SD card (bridge cap: 512 KB)");

if (result.minified) {
    console.log("note: ESM syntax minified further to fit the 500 KB loader limit");
}