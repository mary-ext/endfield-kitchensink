import {
	type FileHandle,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	rmdir,
	stat,
	writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { compareStrings } from '@endfield/install/util/compare';
import { errorCode, ignoreMissing } from '@endfield/install/util/errors';
import { mapPool } from '@endfield/install/util/pool';
import { type BlobRecord, encodeBlobTable } from '@endfield/noclip-format/blob-table';
import {
	type ArchiveInfo,
	CORE_ARCHIVE,
	CORE_ARCHIVE_INDEX,
	CORE_PATHS,
	type PackageManifest,
} from '@endfield/noclip-format/manifest';

import { groupByDefined, mapDefined } from '@mary-ext/array-fns';
import { ArchiveError, type ArchiveFile, openArchive, planArchive } from '@mary-ext/czar';
import { fromFileHandle } from '@mary-ext/czar/node';

import { ARCHIVE_CAP } from './archives.ts';
import { encodeMembers, plannedName, reuseFile, writePlannedArchive } from './cache/archive-file.ts';
import { blobHashOf, PackedPackage } from './read-package.ts';
import { generationOf, jsonTable } from './write.ts';

// a published tree holds several packages for a static host, storing each asset blob once:
//
//   publish.json             marks the directory as ours to change
//   assets/<group>-<id>.czar asset blobs: `shared` holds what several packages use, else a package's name
//   <package>/               its core, naming the archives above as `../assets/…`, and its other archives
//
// sharing works because a package finds its blobs only through its blob table, whatever archive they're in. the
// blobs of several packages get archives of their own, rather than staying in the first package's, because a
// reader bundles ranges into one request only within an archive.
//
// archives already in the tree stay as they are and new blobs go to new ones, so an update uploads what's new.
// regrouping every blob on each change would rewrite nearly all of it.

/** marks a published tree */
const TREE_MARKER = 'publish.json';
const TREE_FORMAT = 'endfield-noclip-tree';

/** the pool's directory, which no package can be named */
const ASSETS_DIR = 'assets';

/** the group of blobs several packages use */
const SHARED_GROUP = 'shared';

/** an archive with a smaller share of blobs still in use is dropped, and those blobs are written anew */
const LEAST_LIVE_SHARE = 0.5;

/** archives read or written at once */
const ARCHIVE_CONCURRENCY = 4;

/** the archives a run writes, and ones an interrupted run left unfinished */
const TREE_ARCHIVE =
	/^(?:[^/]+\/core|(?:assets|[^/]+\/(?:shards|irradiance))\/[^/]+-[0-9a-f]{16})\.czar(?:\.tmp)?$/;

/** a package's directory in the tree: one path segment, and not a hidden one */
const PACKAGE_NAME = /^[\w-][\w.-]*$/;

/** what {@link publishPackages} did */
export interface PublishReport {
	/** the tree's directory */
	outDir: string;
	/** the tree's packages, with the bytes of the assets each uses, shared or not */
	packages: { name: string; assetBytes: number }[];
	/** bytes the packages take on their own, without debug output */
	sourceBytes: number;
	/** bytes the tree takes */
	totalBytes: number;
	/** what the run added, and so what syncing the tree to a host uploads */
	added: { files: number; bytes: number };
	/** archives and cores of earlier runs that were removed */
	removedFiles: number;
}

/** where a blob is in the tree */
interface Home {
	info: Extract<ArchiveInfo, { role: 'assets' }>;
	/** relative to the archive's data section */
	offset: number;
}

/** a blob some package uses */
interface Asset {
	file: ArchiveFile;
	users: Set<string>;
}

/** a package being published */
interface Source {
	name: string;
	dir: string;
	pkg: PackedPackage;
	blobs: BlobRecord[];
	/** by blob index: the hash of an asset blob */
	hashes: (string | undefined)[];
}

/**
 * writes packages into a tree for hosting, storing blobs they have in common once. an earlier tree in
 * `outDir` is updated: its archives are kept where they're still of use, and packages not listed are removed.
 * archives are written before the cores that name them and removed after, so a tree being served stays
 * readable
 *
 * @param outDir the tree's directory
 * @param sources the packages' names in the tree and their directories
 * @param options `rebuild` regroups every blob instead of keeping the earlier tree's archives
 * @returns what changed
 * @throws {Error} if `outDir` holds something else, a name can't be used, or a package is damaged
 */
export const publishPackages = async (
	outDir: string,
	sources: readonly { name: string; dir: string }[],
	options: { rebuild: boolean },
): Promise<PublishReport> => {
	if (sources.length === 0) {
		throw new Error('no packages to publish');
	}
	checkNames(sources.map(({ name }) => name));
	const isTree = await checkTree(outDir);

	await using handles = new AsyncDisposableStack();
	const assets = new Map<string, Asset>();
	const opened: Source[] = [];
	for (const { name, dir } of sources) {
		// oxlint-disable-next-line no-await-in-loop -- in order, so a blob's first user is always the same
		opened.push(await openSource(name, dir, assets, handles));
	}

	if (!isTree) {
		await mkdir(outDir, { recursive: true });
		await writeFile(join(outDir, TREE_MARKER), `${JSON.stringify({ format: TREE_FORMAT })}\n`);
	}
	const tree = new TreeWriter(outDir);
	const homes = options.rebuild ? new Map<string, Home>() : await keepArchives(tree, assets);
	await writeAssets(tree, assets, homes);
	for (const source of opened) {
		// oxlint-disable-next-line no-await-in-loop -- cores hold tens of MB each
		await writePackage(tree, source, homes);
	}
	const removedFiles = await tree.sweep();

	const assetBytes = (source: Source): number =>
		source.hashes.reduce((bytes, hash, i) => bytes + (hash === undefined ? 0 : source.blobs[i].length), 0);
	return {
		outDir,
		packages: opened.map((source) => ({ name: source.name, assetBytes: assetBytes(source) })),
		sourceBytes: await sum(opened, packageBytes),
		totalBytes: tree.totalBytes,
		added: tree.added,
		removedFiles,
	};
};

const sum = async <T>(items: readonly T[], of: (item: T) => Promise<number>): Promise<number> =>
	(await Promise.all(items.map(of))).reduce((total, value) => total + value, 0);

const packageBytes = async ({ dir, pkg }: Source): Promise<number> => {
	const { size } = await stat(join(dir, CORE_ARCHIVE));
	return pkg.manifest.archives.reduce((total, info) => total + (info.role === 'core' ? 0 : info.size), size);
};

/**
 * rejects names that would write outside the tree or that a directory can't tell apart, whether or not its
 * file system does: cleaning up goes by exact paths, so it would remove what such a name just wrote
 */
const checkNames = (names: readonly string[]): void => {
	const taken = new Set([ASSETS_DIR, SHARED_GROUP]);
	for (const name of names) {
		if (!PACKAGE_NAME.test(name)) {
			throw new Error(`a published package can't be named ${name}`);
		}
		const folded = name.toLowerCase();
		if (taken.has(folded)) {
			throw new Error(`the name ${name} is taken in a published tree`);
		}
		taken.add(folded);
	}
};

/** @returns whether a directory is a tree already; it throws unless it's one, empty or absent */
const checkTree = async (outDir: string): Promise<boolean> => {
	const entries: string[] = await ignoreMissing(readdir(outDir), []);
	if (entries.length === 0) {
		return false;
	}
	const marker = await ignoreMissing(readFile(join(outDir, TREE_MARKER), 'utf8'), '');
	if (!marker.includes(`"${TREE_FORMAT}"`)) {
		throw new Error(`${outDir} isn't empty and wasn't written by publish; refusing to change it`);
	}
	return true;
};

/** an archive's members by their offset in its data section, which starts at `dataOffset` */
interface Members {
	files: Map<number, ArchiveFile>;
	dataOffset: number;
}

const readMembers = async (handle: FileHandle): Promise<Members> => {
	const { files } = await openArchive(await fromFileHandle(handle));
	const dataOffset = files[0]?.position ?? 0;
	return { files: new Map(files.map((file) => [file.position - dataOffset, file])), dataOffset };
};

const hashOf = (file: ArchiveFile): string => {
	const hash = blobHashOf(file.path);
	if (hash === null) {
		throw new Error(`archive member ${file.path} isn't a blob`);
	}
	return hash;
};

const poolArchive = (path: string, size: number, dataOffset: number): Home['info'] => ({
	role: 'assets',
	tile: null,
	name: `../${path}`,
	size,
	dataOffset,
});

/** opens a package and adds its asset blobs to `assets` */
const openSource = async (
	name: string,
	dir: string,
	assets: Map<string, Asset>,
	handles: AsyncDisposableStack,
): Promise<Source> => {
	const pkg = handles.use(await PackedPackage.open(dir));
	const blobs = await pkg.blobs();
	const archives = await mapPool(pkg.manifest.archives, ARCHIVE_CONCURRENCY, async (info) =>
		info.role === 'assets' ? readMembers(handles.use(await open(join(dir, info.name)))) : null,
	);
	const hashes = blobs.map((blob, index) => {
		const archive = archives[blob.archive];
		if (archive === null) {
			return undefined;
		}
		const file = archive.files.get(blob.offset);
		if (file?.size !== blob.length) {
			throw new Error(`${dir}: blob ${index} isn't where the blob table says`);
		}
		const hash = hashOf(file);
		assets.getOrInsertComputed(hash, () => ({ file, users: new Set() })).users.add(name);
		return hash;
	});
	return { name, dir, pkg, blobs, hashes };
};

/** finds the blobs earlier runs left in the tree, passing over archives that are mostly unused */
const keepArchives = async (
	tree: TreeWriter,
	assets: ReadonlyMap<string, Asset>,
): Promise<Map<string, Home>> => {
	const homes = new Map<string, Home>();
	const names = await ignoreMissing(readdir(join(tree.outDir, ASSETS_DIR)), []);
	for (const name of names.filter((entry) => entry.endsWith('.czar')).toSorted(compareStrings)) {
		const path = `${ASSETS_DIR}/${name}`;
		// oxlint-disable-next-line no-await-in-loop -- in order, so runs agree on which copy of a blob to use
		await using handle = await open(join(tree.outDir, path));
		// oxlint-disable-next-line no-await-in-loop -- as above
		const { size } = await handle.stat();
		let members: Members;
		try {
			// oxlint-disable-next-line no-await-in-loop -- as above
			members = await readMembers(handle);
		} catch (error) {
			if (error instanceof ArchiveError) {
				// damaged: its blobs are written anew, and the sweep removes it
				continue;
			}
			throw error;
		}
		const live = [...members.files]
			.map(([offset, file]) => ({ offset, file, hash: hashOf(file) }))
			.filter(({ hash }) => assets.has(hash) && !homes.has(hash));
		if (live.reduce((total, { file }) => total + file.size, 0) < size * LEAST_LIVE_SHARE) {
			continue;
		}
		tree.keep(path, size);
		const info = poolArchive(path, size, members.dataOffset);
		for (const { offset, hash } of live) {
			homes.set(hash, { info, offset });
		}
	}
	return homes;
};

/** writes the blobs without a home into new archives, by group, and gives them homes */
const writeAssets = async (
	tree: TreeWriter,
	assets: ReadonlyMap<string, Asset>,
	homes: Map<string, Home>,
): Promise<void> => {
	const homeless = [...assets].filter(([hash]) => !homes.has(hash));
	const groups = groupByDefined(homeless, ([, { users }]) => (users.size > 1 ? SHARED_GROUP : [...users][0]));
	const parts = [...groups].flatMap(([group, members]) =>
		// in path order, which keeps a texture's levels together
		splitBySize(members.toSorted((a, b) => compareStrings(a[1].file.path, b[1].file.path))).map((part) => ({
			group,
			part,
		})),
	);
	await mapPool(parts, ARCHIVE_CONCURRENCY, async ({ group, part }) => {
		const plan = planArchive(
			part.map(([hash, { file }]) => ({ path: file.path, size: file.size, crc32: file.crc32, hash, file })),
		);
		const path = plannedName(`${ASSETS_DIR}/${group}`, null, plan);
		await tree.write(path, plan.size, (target) =>
			writePlannedArchive(target, plan, ({ file }) => file.bytes()),
		);
		const dataOffset = plan.head.length;
		const info = poolArchive(path, plan.size, dataOffset);
		for (const { position, source } of plan.segments) {
			homes.set(source.hash, { info, offset: position - dataOffset });
		}
	});
};

/** @returns the members in runs of at most {@link ARCHIVE_CAP} bytes */
const splitBySize = (members: readonly [string, Asset][]): [string, Asset][][] => {
	const parts: [string, Asset][][] = [];
	let left = 0;
	for (const member of members) {
		const { size } = member[1].file;
		if (size > left) {
			parts.push([]);
			left = ARCHIVE_CAP;
		}
		parts.at(-1)!.push(member);
		left -= size;
	}
	return parts;
};

/** links a package's other archives into the tree and writes its core over the blobs' new homes */
const writePackage = async (
	tree: TreeWriter,
	{ name, dir, pkg, blobs, hashes }: Source,
	homes: ReadonlyMap<string, Home>,
): Promise<void> => {
	const own = pkg.manifest.archives.filter((info) => info.role !== 'core' && info.role !== 'assets');
	await mapPool(own, ARCHIVE_CONCURRENCY, (info) =>
		tree.write(`${name}/${info.name}`, info.size, (target) => reuseFile(join(dir, info.name), target)),
	);

	const used = hashes.flatMap((hash) => (hash === undefined ? [] : [homes.get(hash)!.info]));
	const archives: ArchiveInfo[] = [
		{ role: 'core', name: CORE_ARCHIVE },
		...[...new Set([...own, ...used])].toSorted((a, b) => compareStrings(a.name, b.name)),
	];
	const indexOf = new Map(archives.map((info, index) => [info.name, index]));
	const records = blobs.map((blob, index): BlobRecord => {
		if (blob.archive === CORE_ARCHIVE_INDEX) {
			return blob;
		}
		const hash = hashes[index];
		if (hash === undefined) {
			return { ...blob, archive: indexOf.get(pkg.manifest.archives[blob.archive].name)! };
		}
		const { info, offset } = homes.get(hash)!;
		return { ...blob, archive: indexOf.get(info.name)!, offset };
	});

	const blobTable = encodeBlobTable(records);
	const members = (await pkg.coreMembers())
		.filter(({ path }) => path !== CORE_PATHS.manifest)
		.map(({ path, data }) => ({ path, data: path === CORE_PATHS.blobs ? blobTable : data }));
	const manifest: PackageManifest = {
		...pkg.manifest,
		generation: generationOf(members.filter(({ path }) => !path.startsWith('blobs/'))),
		archives,
	};
	const { archive } = encodeMembers([
		...members,
		{ path: CORE_PATHS.manifest, data: await jsonTable(manifest) },
	]);
	await tree.writeCore(`${name}/${CORE_ARCHIVE}`, archive);
};

/** a tree's files: what the run keeps and adds, and so what's left to remove */
class TreeWriter {
	readonly outDir: string;
	readonly added = { files: 0, bytes: 0 };
	totalBytes = 0;
	readonly #kept = new Set<string>();

	/** @param outDir the tree's directory */
	constructor(outDir: string) {
		this.outDir = outDir;
	}

	/** counts a file that's already in the tree */
	keep(path: string, size: number): void {
		this.#kept.add(path);
		this.totalBytes += size;
	}

	/** adds a content-named file unless the tree has it; it appears complete or not at all */
	async write(path: string, size: number, make: (target: string) => Promise<void>): Promise<void> {
		const target = join(this.outDir, path);
		const existing = await ignoreMissing(stat(target), undefined);
		this.keep(path, size);
		if (existing?.size !== size) {
			await this.#replace(target, size, make);
			this.#count(size);
		}
	}

	/** writes a core, whose name is fixed, unless the tree has the same one */
	async writeCore(path: string, data: Uint8Array): Promise<void> {
		const target = join(this.outDir, path);
		const existing = await ignoreMissing(readFile(target), undefined);
		this.keep(path, data.length);
		if (existing === undefined || !existing.equals(data)) {
			await this.#replace(target, data.length, (temp) => writeFile(temp, data));
			this.#count(data.length);
		}
	}

	/**
	 * removes archives of earlier runs that this one didn't keep, and directories that leaves empty. anything
	 * else in the tree, such as a host's configuration, stays
	 *
	 * @returns how many files were removed
	 */
	async sweep(): Promise<number> {
		const entries = await readdir(this.outDir, { recursive: true, withFileTypes: true });
		const stale = mapDefined(entries, (entry) => {
			const path = relative(this.outDir, join(entry.parentPath, entry.name)).replaceAll(sep, '/');
			return entry.isFile() && TREE_ARCHIVE.test(path) && !this.#kept.has(path) ? path : undefined;
		});
		// cores first, so none is ever left without its archives
		for (const group of [stale.filter(isCore), stale.filter((path) => !isCore(path))]) {
			// oxlint-disable-next-line no-await-in-loop -- as ordered
			await mapPool(group, ARCHIVE_CONCURRENCY, (path) => rm(join(this.outDir, path)));
		}
		// children before their parents
		const emptied = [...new Set(stale.flatMap(ancestors))].toSorted((a, b) => b.length - a.length);
		for (const path of emptied) {
			// oxlint-disable-next-line no-await-in-loop -- as ordered
			await rmdir(join(this.outDir, path)).catch((error: unknown) => {
				if (errorCode(error) !== 'ENOTEMPTY') {
					throw error;
				}
			});
		}
		return stale.length;
	}

	async #replace(target: string, size: number, make: (temp: string) => Promise<void>): Promise<void> {
		await mkdir(dirname(target), { recursive: true });
		const temp = `${target}.tmp`;
		// a link needs its target absent
		await rm(temp, { force: true });
		await make(temp);
		const made = await stat(temp);
		if (made.size !== size) {
			throw new Error(`${target} came to ${made.size} bytes instead of ${size}; its package is damaged`);
		}
		await rename(temp, target);
	}

	#count(bytes: number): void {
		this.added.files++;
		this.added.bytes += bytes;
	}
}

const isCore = (path: string): boolean => path.endsWith(`/${CORE_ARCHIVE}`);

/** @returns the directories a relative path is in */
const ancestors = (path: string): string[] => {
	const parent = dirname(path);
	return parent === '.' ? [] : [parent, ...ancestors(parent)];
};
