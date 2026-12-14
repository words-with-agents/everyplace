# Everyplace

Manage skills from the [Everyplace](https://everyplace.dev) CLI. Requires Node.js 22.20 or later.

```sh
npm install everyplace@^0.1.1
npx everyplace org --help
npx everyplace skills --help
```

Use 0.1.1 or later for organization imports. Before the npm release, install the archive produced by `pnpm cli:pack` instead: `npm install /path/to/everyplace/.data/everyplace-0.1.1.tgz`.

In the organization, choose **CLI** to create a token. Preview a directory of skill folders locally, then repeat with `--yes` and an organization management token in `EVERYPLACE_ORG_TOKEN` to publish.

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

## ViteHub adapter status

The `everyplace/vitehub` export is pending a compatible ViteHub release with [`skillSource` support](https://github.com/vite-hub/vitehub/pull/6991). The CLI and `readSkill` do not require ViteHub.
