#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const promptSources = [
    ["LEAD_SYSTEM_SECTION", "lead.txt"],
    ["WORKER_SYSTEM_PROMPT", "worker.txt"],
    ["REVIEWER_SYSTEM_PROMPT", "reviewer.txt"],
    ["RESPONSE_REVIEWER_SYSTEM_PROMPT", "response_reviewer.txt"],
];
const generatedPromptsPath = join(projectRoot, "src/prompts.generated.ts");
const generatedPromptsSource = promptSources
    .map(([exportName, promptFile]) => {
        const promptText = readFileSync(join(projectRoot, "prompts", promptFile), "utf8")
            .replace(/\r\n/g, "\n")
            .replace(/\r/g, "\n")
            .replace(/\n$/, "");
        return `export const ${exportName} = ${JSON.stringify(promptText)};\n`;
    })
    .join("\n");

if (process.argv.includes("--check")) {
    const currentGeneratedPrompts = readFileSync(generatedPromptsPath, "utf8");
    if (currentGeneratedPrompts !== generatedPromptsSource) {
        console.error("Generated prompts are out of date; run `pnpm prompts:generate`.");
        process.exit(1);
    }
} else {
    writeFileSync(generatedPromptsPath, generatedPromptsSource);
}
