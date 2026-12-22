Endfield datamining toolkit and applications: shared format decoders, local install access, a
general-purpose datamining CLI, and vertical apps (currently the WebGPU noclip viewer).

Last verified: 2026-12-01

## layout

- `packages/formats` (`@endfield/formats`): environment-agnostic decoders for the game's containers
  and Unity/Endfield formats
- `packages/install` (`@endfield/install`): local install access — config/keys, VFS, bundles,
  cross-bundle asset resolution, and world indexing
- `packages/cli` (`@endfield/cli`): the `pnpm ef` datamining CLI (`init`, `vfs`, `bundle`, `data`,
  `inspect`)
- `apps/noclip/`: the WebGPU noclip viewer app
  - `apps/noclip/bc7` (`@endfield/noclip-bc7`): lossless BC7 texture recoder (C++ built to wasm)
  - `apps/noclip/format` (`@endfield/noclip-format`): package contract shared by the packer and
    viewer
  - `apps/noclip/packer` (`@endfield/noclip-packer`): the `pnpm noclip` CLI; reads the install and
    writes packages to `apps/noclip/viewer/out/<map>/`
  - `apps/noclip/viewer` (`@endfield/noclip-viewer`): the WebGPU viewer (React, Vite)
  - `apps/noclip/docs/`: noclip packer, package format, and viewer docs
- `docs/`: repo-wide architecture, datamining guide, and `docs/game-data/` findings

## docs

read the tooling guides first when working with game data or the noclip viewer:

- [docs/datamining.md](docs/datamining.md): running `pnpm ef` to derive keys and query game data
- [apps/noclip/docs/packing.md](apps/noclip/docs/packing.md): running `pnpm noclip` to pack scenes,
  inspect scenery, and audit packages
- [apps/noclip/docs/driving-the-viewer.md](apps/noclip/docs/driving-the-viewer.md): opening, posing,
  inspecting, and profiling the viewer in a browser

read the reference docs as needed for the area you're touching, and update them in the same commit
when behavior or findings change (they are the only durable record):

- [docs/architecture.md](docs/architecture.md): package map, data flow, and full doc index
- `docs/game-data/`: only what we know about the game itself
- `apps/noclip/docs/`: how noclip implements it (`packing/`, `package-format.md`, `viewer/`,
  `status.md`)

## development notes

### project management

- manage tools like Node.js, Bun, and pnpm with mise
- run the datamining CLI with `pnpm ef <command>` (no arguments lists commands)
- run the noclip packer/auditor CLI with `pnpm noclip <command>`
- run the noclip viewer dev server with `pnpm noclip:dev`, build with `pnpm noclip:build` (Vite)
- run tests with `pnpm test` (`node --test`)
- format with `pnpm run fmt` (oxfmt)
- lint and typecheck with `pnpm run lint` (oxlint)
- check `pnpm view <package>` before adding a new dependency

### code writing

#### formatting

- name new files in kebab-case
- indent with tabs (spaces allowed for diagrams in comments)
- use single quotes for strings; reserve template literals for localization (user-facing strings,
  error messages)
- add trailing commas
- order type/object fields in the way you'd introduce a thing to someone, typically this would be:
  discriminant → identifiers → names → description → classification/status → data/values →
  metadata/references → methods

#### control flow and structure

- use braces for control statements, even single-line bodies
- group related code and limit variable scope with bare blocks `{ }`
- use `switch` over `if`/`else if` chains when branching on a single discriminant value
- use `if` over ternaries for complex statements
- delimit sections of larger files with `// #region <name>` and `// #endregion`
- prefer direct imports over barrel modules unless their tree-shaking behavior is understood and
  their impact on bundle size is negligible or absent

#### functions and methods

- prefer arrow functions; use method shorthand for object/class methods
- make parameters optional only when callers both pass and omit them. remove unused defaults;
  require always-passed parameters. use separate functions when presence/absence selects distinct
  behavior
- prefer an options object for boolean flags, confusable same-typed parameters, or 2+
  optional/defaulted parameters. split boolean-selected behaviors into separate functions.
  otherwise, positional parameters are fine when their types and order are clear

#### types

- use `as Type` or `as const` only to resolve TypeScript errors when no cleaner solution exists

#### mutation

- do not mutate arguments or values reachable through them; copy first. mutation is fine for owned
  values (locals, clones, new objects), or when the function's name and JSDoc explicitly promise it

### commit workflow

- one logical change per commit; choose the type for the whole change, not each file category
- accepted types:
  - `feat`: additions to the public API
  - `fix`: bug fixes
  - `refactor`: restructuring without behavior changes
  - `docs`: Markdown documentation
  - `chore`: build, tooling, dependencies, mass-autofixes, or standalone tests/comments/JSDoc
- ship related tests and comments with their feature or fix
- no scopes: `feat: ...`
- mark breaking changes with `!`: `feat!: ...`
- add a body only to carry _why_ that isn't evident from the diff; keep it succinct

### documentation

- use lowercase in READMEs, comments, JSDoc, and commit messages, except for proper nouns, acronyms,
  and 'I'. public-facing interfaces (web UI) are exempt
- omit boilerplate and obvious restatements in documentation and user-facing messages, with required
  JSDoc being an exception. keep shared explanations in one place
- comment only non-trivial code; explain why
  - leave CSS uncommented: how something looks is understood by seeing it rendered, not by reading a
    description. comment only substantial workarounds (browser bugs, non-obvious hacks), stating
    what they work around
- add JSDoc to new publicly exported functions, methods, classes, fields, and enums. give each a
  description and `@param` for every parameter, even when they restate the name or signature;
  complete JSDoc keeps editor hovers and generated docs uniform
  - write `@param` without dashes after param names
  - add `@returns` when it returns a value, and `@throws` when it throws
  - describe the caller-facing contract, including preconditions. put implementation details and
    rationale in regular comments unless they constrain callers
  - keep restating descriptions to one line and spend detail on what the signature doesn't convey.
    describe what a React component is for, not what it renders or how it looks
  - tags may be omitted where the signature is conventional, like React components: document their
    props on the props type's fields instead

### agentic coding

- use root `.research/` for experiments, analysis, plans, and reference materials like cloned Git
  repositories; create it if absent. it is local and disposable: committed code, documentation, and
  commit messages must not reference paths inside it or depend on its contents
