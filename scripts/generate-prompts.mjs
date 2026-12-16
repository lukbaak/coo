#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const prompts = [
    ["LEAD_SYSTEM_SECTION", "lead.txt"],
    ["WORKER_SYSTEM_PROMPT", "worker.txt"],
    ["VERIFIER_SYSTEM_PROMPT", "verifier.txt"],
];
const outputPath = join(root, "src/prompts.generated.ts");
const generated = prompts
    .map(([name, file]) => {
        const text = readFileSync(join(root, "prompts", file), "utf8")
            .replace(/\r\n/g, "\n")
            .replace(/\r/g, "\n")
            .replace(/\n$/, "");
        return `export const ${name} = ${JSON.stringify(text)};\n`;
    })
    .join("\n");

if (process.argv.includes("--check")) {
    const current = readFileSync(outputPath, "utf8");
    if (current !== generated) {
        console.error("Generated prompts are out of date; run `pnpm prompts:generate`.");
        process.exit(1);
    }
} else {
    writeFileSync(outputPath, generated);
}
