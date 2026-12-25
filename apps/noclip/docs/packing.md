# packing

`apps/noclip/packer` (`pnpm noclip`) reads a local Endfield install via `@endfield/install` and
writes packages in the [package format](package-format.md). for key setup, container layers, asset
resolution, and general datamining (`pnpm ef`), see
[docs/datamining.md](../../../docs/datamining.md). per-topic pack stages have dedicated pages:

| page                                                            | covers                                                                |
| --------------------------------------------------------------- | --------------------------------------------------------------------- |
| [prefabs and interactives](packing/prefabs-and-interactives.md) | prefab hierarchies, dynamic structures, interactives and poses, clips |
| [environments](packing/environments.md)                         | phase sections, blend schema, volumes, per-level base environment     |
| [scene controls](packing/scene-controls.md)                     | turning conditional content into controls and choosing defaults       |

## running it

```sh
pnpm ef init --game <install root or Endfield_Data> [--keys-from <dir>...]
pnpm noclip pack map02 [--level map02_lv001]
pnpm noclip:dev    # viewer lists packages under apps/noclip/viewer/out/
pnpm noclip --help
```

| command   | purpose                                                                                    |
| --------- | ------------------------------------------------------------------------------------------ |
| `pack`    | writes a viewer package for one streaming scene (or repacks existing packages)             |
| `publish` | combines packages into one directory for hosting, storing what they share once             |
| `audit`   | queries packed packages under `apps/noclip/viewer/out/` without opening the install        |
| `scene`   | browses scenes/dungeons, levels, spatial placements, chunks, placed prefabs, env, controls |
| `inspect` | decodes and summarizes a prefab, compiled material, or water config                        |
| `data`    | inspects level scripts and interactive view-state pose configs                             |

### finding assets and scenery

```sh
pnpm noclip data paths 'water.*material' --limit 50 --json
pnpm noclip scene find map02 --near -476.6,181.8,734.3 --radius 20 --max-size 50 --no-hlod
pnpm noclip scene env map02 --at -1072.4,197.0,-1410.9
pnpm noclip inspect prefab main/dcd0a8888ee70d437e1d553e.ab
pnpm noclip audit materials map02 --unsupported --group
pnpm noclip bundle find --class Shader --group initial --limit 20
```

`scene find` searches all placements across every scene state and stream area, reusing the packer's
placement sources for non-static kinds and annotating [stand-ins](package-format.md#stand-ins) when
`apps/noclip/viewer/out/<scene>/debug/stand-ins.json` exists:

| kind       | source                                                                                       | visibility from                     |
| ---------- | -------------------------------------------------------------------------------------------- | ----------------------------------- |
| `static`   | chunk entities ([world](../../../docs/game-data/world.md))                                   | chunk file's scene state and area   |
| `dynamic`  | ECS entities of [dynamic structures](packing/prefabs-and-interactives.md#dynamic-structures) | owner's gates, states, and areas    |
| `model`    | DynamicStreaming prefab rows                                                                 | same as `dynamic`                   |
| `effect`   | DynamicStreaming effect prefab rows                                                          | same as `dynamic`                   |
| `facility` | [interactives](packing/prefabs-and-interactives.md#interactives), incl. unfound models       | facility, door, and bridge controls |
| `cabin`    | built [Dijiang cabins](packing/scene-controls.md#dijiang-cabins-and-region-walls)            | slot's cabin control                |
| `light`    | chunk local lights ([local lights](../../../docs/game-data/lighting.md#local-lights))        | chunk file's scene state and area   |
| `water`    | placed water surfaces and gameplay water volumes ([water](../../../docs/game-data/water.md)) | always                              |
| `env`      | chunk environment volumes ([environment](../../../docs/game-data/environment.md))            | chunk file's scene states           |

visibility prints as package scene controls under default game state: alternatives joined by `|`,
requirements by `&`, each `control=values` (or `always` when ungated). `static` rows also show their
[streaming layer](../../../docs/game-data/world.md#streaming-layers), and rect/water decals show
their material. summaries and limit notices go to stderr so `--json` emits one JSON array.

## photography filters

`pnpm noclip filters` exports the install's snapshot looks to
`apps/noclip/viewer/public/photo-filters.local.json`. pass `--config` to select an install or
`--output` to choose another destination. the library includes authored grading, LUTs, bloom and
vignette overrides, supported billboard emitters, and notes about unsupported effects. it can be
reused across scene packages.

## pack

one package holds one streaming scene
([scenes, maps and levels](../../../docs/game-data/world.md#scenes-maps-and-levels)). `scene list`
lists all scenes. `scene list --dungeons` lists DungeonTable entries with their level, streamed
scene (`=` if own), operator, and referencing missions (unlisted entries come from menus, NPCs, or
are unused). `--level` accepts only levels of the scene's own map, so cross-map levels like
`dung02_rdg012` on `dung02_rdg008` cannot be selected
([status](status.md#scene-states-and-controls)).

`pack <scene>` writes to `apps/noclip/viewer/out/<scene>` or
`apps/noclip/viewer/out/<scene>-<level>` (override with `-o <dir>`). the target directory must be
absent, empty, or contain a previous package (plus at most `.DS_Store`), or `pack` aborts. output is
staged in a hidden sibling and atomically renamed on success ([layout](package-format.md#layout)).

- `--level <id>`: keeps content owned by that level plus terrain under its cells (recorded in
  manifest).
- `--bounds`: keeps content whose centre lies inside an x/z world rectangle (recorded in manifest).
- `--no-assets`: skips mesh, material, and texture conversion (leaves table entries pending) for
  fast iteration.
- `--existing`: repacks every package already under `apps/noclip/viewer/out/` (or `-o <outDir>`),
  preserving each package's `scene`, `--level`, and `--bounds` from its manifest in one install
  session.

### phases

phases run in order and are timed individually in the report:

| phase                  | work                                                                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| setup                  | validate/stage output dir, open cache, index scene (level partition, terrain, tile grid, subset, scene states, chunk files)                                |
| entities               | read chunk files (with read-ahead), dynamic structures + level scripts, interactive facilities, cabins, and prefabs; intern draw chains and file instances |
| terrain                | encode/store terrain height, surface, splat pages, and layer textures (or recall from cache)                                                               |
| environments and water | plan per-level environment profiles, volumes, and water surfaces/sectors concurrently                                                                      |
| irradiance             | assign visibility groups and controls to volumes/water/lights; store base and scene-state irradiance cells (cached) and Dijiang room bakes (uncached)      |
| instances              | encode/store instance blocks and attach detail/HLOD blocks to the tile tree                                                                                |
| materials              | decode materials and build shader/material tables (replaced with one `assets` phase listing pending entries under `--no-assets`)                           |
| geometry               | convert meshes                                                                                                                                             |
| textures               | convert textures                                                                                                                                           |
| states                 | build manifest levels and scene controls                                                                                                                   |
| write                  | build tile tree and tables; write archives, hard-linking unchanged archives from the previous package ([reuse](package-format.md#layout))                  |
| debug                  | write `debug/`; rename staged package into place                                                                                                           |
| cache sweep            | record package root and delete unreferenced cache entries                                                                                                  |

### determinism and stable chain ids

- **determinism**: content sources run in a fixed order because geometry/material ids follow first
  reference, synthetic entity ids follow call order, and chunk entities win over dynamic duplicates
  by running first. parallel steps commit results in id order so cold, warm, and uncached packs
  produce byte-identical archives.
- **stable chain ids**: repacking into an existing directory preserves chain ids using content-key
  hashes recorded in `debug/chains.json` (keyed by asset identities, not shifting table ids).
  surviving keys keep their ids; new keys fill freed slots then append, both in key order; unused
  slots hold empty chains. unchanged shard archives therefore keep identical hashes and are reused.
  fresh directories start in key order.

### how the packer files instances

chunk files are read in fixed order: always-loaded before scene-state files, default area before
stream areas, then by name. an entity first seen in an always-loaded default-area file stays
unconditional; otherwise it loads whenever any file holding it has both its scene state and stream
area active. DynamicStreaming entities' area lists
([stream areas](../../../docs/game-data/world.md#stream-areas)) gate them the same way. entities
without a renderer, matrix, or bounds are tallied in `debug/skipped-entities.json` (lights and water
surfaces are packed separately); rect decals draw the shared decal cube
([rect decals](package-format.md#materials)).

every row belongs to one visibility group (level tag + loading condition;
[visibility groups](package-format.md#visibility-groups)):

| destination | contents                                                                                                                                                 | storage                             |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| HLOD        | scene-state-0 HLOD clusters (named as cluster, with linked children), gated by stream areas; attached to their named cell's tile at `hlodLevels[t]`      | one block per group, in `core.czar` |
| global      | other `Global` chunk entities (including childless clusters), with their files' condition                                                                | one block per group, in `core.czar` |
| detail      | other scene-state-0 entities, gated by stream areas, filed under the 64 m leaf containing their bounds centre; same-area HLOD clusters stand in for them | one block per `(leaf, group)`       |
| conditional | scene-state cell entities, dynamic structures, and facilities with a visibility expression; dynamic rows keep their loading `fb_main` grid               | one block per `(leaf, group, grid)` |

- **load grids**: dynamic model/effect rows keep their own grid; ECS entities take the coarsest grid
  among resource groups naming their component group
  ([dynamic load grids](../../../docs/game-data/world.md#dynamic-load-grids)). facilities and
  Dijiang cabins have no grid.
- **LOD and HLOD** ([LOD and HLOD](../../../docs/game-data/world.md#lod-and-hlod)):
  - per-entity LOD chains and thresholds are preserved whole (foliage cards are ordinary chain
    draws).
  - HLOD clusters require both a cluster name and linked children; childless clusters pack as global
    scenery (e.g. `indie_dg005` city backdrop). HLOD links aren't packed—the viewer swaps clusters
    and detail by tile ([instance selection](viewer/streaming.md#instance-selection)). HLOD clusters
    are excluded from a level's instance count.
  - setup fits the scene's HLOD grid to Global chunk cluster names (reported with match counts).
    ambiguous cluster names (clamped coords or straddling cells) assign to the tile containing the
    most of their detail instances ([tile tree](package-format.md#tile-tree)).
- **[foliage grids](../../../docs/game-data/world.md#foliage-grids)**: each grass/tree instance is
  an ordinary row carrying its cluster's bounds so the cluster culls and LODs as a unit.

for prefabs, dynamic structures, and interactives, see
[prefabs and interactives](packing/prefabs-and-interactives.md).

### asset conversion and workers

materials convert first on the main thread (bounded concurrency) because materials determine
required mesh tangents and used textures. a bound texture is converted only if describing its
material reads the slot (`sampledSlots`), so a surface that starts sampling a new slot gets its
texture on the next pack. meshes and textures then convert on worker threads:

- each worker opens the install itself, writes blobs directly to the blob store, and returns small
  metadata. the bundle manifest is decompressed once into shared memory for all workers.
- workers spawn lazily (a fully cached pack starts none) and hold at most two jobs in flight to
  bound decoded texture memory.
- texture objects with identical content merge into one table entry after conversion (counted in the
  report).
- an asset reached both by path hash (static entities) and by object (prefabs) is interned under
  both keys and converts twice.

**flags and tuning**:

- `--jobs`: defaults to `cores - 1`, capped at 8. each worker holds ~150–200 MB of catalogs and
  block caches before in-flight assets; a cold `map02` pack peaks at several GB RSS.
- `--zstd-level` (default 19): geometry, instance blocks, terrain height/splat pages.
- `--texture-zstd-level` (default 9): textures, terrain surface pages, layer textures (main lever on
  cold pack time with minimal size/decode impact).
- `--texture-codec` (default `zstd`): `bc7` [recodes BC7 textures](package-format.md#recoded-bc7),
  about a fifth smaller but slower to decode; meant for packages served over a network. a cold map02
  pack takes ~6 min instead of ~3.5.
- irradiance cells always use level 15 and core JSON tables level 9. blobs omit zstd framing when
  compression doesn't pay ([codec](package-format.md#containers-and-blobs)).

### pack cache

enabled by default at `apps/noclip/viewer/out/.cache` (`--cache <dir>` to relocate, `--no-cache` to
disable):

- `blobs/`: shared blob store streamed into archives (without cache, lives in staging `.spool` and
  is deleted after pack).
- `cache.sqlite`: SQLite database (WAL mode) holding cached intermediate results for mesh/texture
  conversions, material loads, prefabs, dynamic structures/scripts/interactives/water volumes,
  static chunks/HLOD/environments, terrain/irradiance steps, and zstd-compressed blocks, plus the
  `roots` table listing each package dir's referenced blobs and memos. entries are fingerprinted by
  their code import graph, options, and touched bundle/catalog MD5s (geometry and texture converters
  are fingerprinted separately, and material description stays outside the conversion worker's
  import graph so material edits don't invalidate cached geometry/textures). failed asset
  conversions/loads are cached too. turning loaded materials into table entries and script driver
  linking are not cached. after packing, roots missing `core.czar` are dropped and unreferenced
  memos and blobs are swept. deleting a package dir frees its cache on next pack; deleting the whole
  cache is always safe.
- `lock`: holds packer PID to serialize cache access (stale locks from dead processes are taken
  over).

### report and debug outputs

`pack` prints a summary (sizes, phase timings, entity/instance counts, asset readiness, conversion
failures by reason, per-level environments, water, cache hits, peak RSS); `--json` emits the full
report. each package also writes a `debug/` directory ignored by the viewer:

| file                            | contents                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assets.json`                   | per geometry/material id: path hash, path, locator, failure reason; per material: shader, unsupported/invisible reason, undrawn keywords, broken texture slots ([unsupported materials](viewer/materials.md#unsupported-materials)); per texture: table id, name, failure reason, unsupported sampler settings (mirror-once drawn as mirror-repeat) |
| `instances.jsonl`               | one line per instance block: blob hash and per-row entity id, name, and chunk-file index (−1 for dynamic structures and prefab renderers, which use synthetic ids)                                                                                                                                                                                  |
| `chains.json`                   | chain key per chain id (empty for free slots), preserved across repacks ([determinism and stable chain ids](#determinism-and-stable-chain-ids))                                                                                                                                                                                                     |
| `chunk-files.json`              | chunk files read, indexed by `instances.jsonl`                                                                                                                                                                                                                                                                                                      |
| `environments.json`             | `levels` (base environment and per-section sources) and `problems` (dropped/phaseless volumes, unresolved phase refs, missing resources)                                                                                                                                                                                                            |
| `water.json`                    | packed vs present surfaces and sectors, sectors naming no tile, failed asset loads                                                                                                                                                                                                                                                                  |
| `terrain.json`                  | tiles missing surface pages, leaves missing splat pages, channel pages without height pages, failed layer textures (omitted without terrain)                                                                                                                                                                                                        |
| `unsupported-interactives.json` | skipped LevelData files and unresolved templates/models                                                                                                                                                                                                                                                                                             |
| `unsupported-prefabs.json`      | prefabs that failed instantiation, with reasons                                                                                                                                                                                                                                                                                                     |
| `stand-ins.json`                | [stand-ins](package-format.md#stand-ins): owner, name, reason, and centre position for placed cubes (prefab renderers listed once per prefab)                                                                                                                                                                                                       |
| `gaps.json`                     | grouped behavioral and partial-feature gaps (dropped enabled particle modules, untested interactive view-state blackboard keys) with counts and sample names                                                                                                                                                                                        |
| `skipped-entities.json`         | chunk and DynamicStreaming entities producing no instance row, grouped by reason and [component set](../../../docs/game-data/world.md#initchunkdata-layout) with count and sample names                                                                                                                                                             |

when something is missing in the viewer, trace it with `instances.jsonl` (block → entity/chunk) and
`assets.json` (why an asset didn't convert). extractor gaps are listed in
[status.md](status.md#packaging).

## publish

```sh
pnpm noclip publish <target>                # every package under apps/noclip/viewer/out/
pnpm noclip publish <target> map01 map02
```

combines packages into a [published tree](package-format.md#published-trees) for a static host.
dungeons are mostly built from the maps' assets, so all 18 packages packed on 2026-12-22 take 16.0
GB instead of 34.1 GB; map01, map02 and Dijiang alone take 14.0 GB instead of 16.8 GB. it reads only
packages, not the install, and takes seconds. pack with `--texture-codec bc7` first: publishing
doesn't recompress.

- **updating**: publishing to the same target keeps its archives and adds only new blobs, so syncing
  it to a host uploads little (adding a 1.2 GB dungeon added 0.31 GB; regrouping from scratch would
  have changed 11.9 GB). archives less than half in use are dropped and their live blobs rewritten.
  `--rebuild` regroups everything.
- **contents**: the target ends up with exactly the packages of the last run. a host's own files,
  like `_headers`, are left alone, and a directory publish didn't create is refused.
- **syncing**: upload new archives before cores, and delete old archives last, so visitors never
  read a core whose archives are missing.
