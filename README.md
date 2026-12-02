# coo

## Bootstrap

### Install pi

1. `pnpm add -g --ignore-scripts @earendil-works/pi-coding-agent`
1. `pi`
    1. `/login`
    1. `/model`
    1. `/thinking`

### Initialize this repository

1. `git init`
1. `touch .gitignore`

    ```txt
    # Custom
    node_modules/
    ```

1. `pnpm init`
    - With pnpm 12, pnpm init defaults to ESM ("type": "module")
1. `pnpm add -D --ignore-scripts @earendil-works/pi-coding-agent @earendil-works/pi-ai typebox typescript @types/node tsx vitest`
    - Because Pi injects its own @earendil-works/pi-coding-agent, @earendil-works/pi-ai, and typebox at runtime, install them as devDependencies for TypeScript types and Vitest.
1. Add peerDependencies with "*" ranges and basic scripts to coo/package.json:

    ```txt
    {
        ...
        "peerDependencies": {
            "@earendil-works/pi-coding-agent": "*",
            "@earendil-works/pi-ai": "*",
            "typebox": "*"
        }
    }
    ```

    - --save-peer writes a semver range like "^1.7.0" in peerDependencies, whereas Pi's extension loader explicitly recommends a "*" range for host-provided packages (@earendil-works/pi-coding-agent, @earendil-works/pi-ai, typebox)

1. Create coo/tsconfig.json:

    ```json
    {
        "compilerOptions": {
            "target": "ES2025",
            "module": "NodeNext",
            "moduleResolution": "NodeNext",
            "types": ["node"],
            "strict": true,
            "noUncheckedIndexedAccess": true,
            "noFallthroughCasesInSwitch": true,
            "noEmit": true,
            "skipLibCheck": true
        },
        "include": ["src"]
    }
    ```

1. `mkdir src`
1. `touch src/extension.ts`

    ```ts
    import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

    export default function (pi: ExtensionAPI) {
        pi.on("session_start", async (_event, ctx) => {
            ctx.ui.notify("coo extension loaded!", "info");
        });
    }
    ```
