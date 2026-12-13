# Everyplace

Manage skills from the [Everyplace](https://everyplace.dev) CLI. Requires Node.js 22.20 or later.

```sh
npm install everyplace
npx everyplace org --help
npx everyplace skills --help
```

Set `EVERYPLACE_WORKSPACE` to your workspace ID. Preview a directory of skill folders locally, then repeat with `--yes` and an organization management token in `EVERYPLACE_ORG_TOKEN` to publish.

```sh
npx everyplace skills import ./skills --org design
```

## Read a release on the server

Set `EVERYPLACE_SKILL_TOKEN` to a read-only agent token for the selected skills. Pin the exact version returned by the CLI.

```js
import { readSkill } from 'everyplace'

const { files } = await readSkill('design/review@2')
console.log(files['SKILL.md'])
```

The result includes the revision and every file in the release. You can pass `{ token, signal }` as a second argument.

## Use a release in ViteHub

Only the adapter needs ViteHub. Use a version that exports `skillSource` from `vite-hub/skills`.

```js
import { everyplace } from 'everyplace/vitehub'
import { skills } from 'vite-hub/agent/capabilities'

const capabilities = [skills({ source: everyplace('design/review@2') })]
```

The adapter reads the token when ViteHub loads the release. To use your server's secret store, pass a function that returns the token as the second argument to `everyplace`.
