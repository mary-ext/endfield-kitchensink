import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { type BlobRecord, encodeBlobTable } from '@endfield/noclip-format/blob-table';
import { BlobCodec, BlobKind, blobPath } from '@endfield/noclip-format/blobs';
import {
	ARCHIVE_ID_LENGTH,
	type ArchiveInfo,
	archiveName,
	CORE_ARCHIVE,
	CORE_PATHS,
} from '@endfield/noclip-format/manifest';

import { encodeMembers } from './cache/archive-file.ts';
import { shortHash } from './cache/blob-file.ts';
import { publishPackages } from './publish.ts';
import { PackedPackage } from './read-package.ts';
import { jsonTable } from './write.ts';

/** bytes told apart by their text, long enough that archive headers don't dominate */
const blob = (text: string): Uint8Array => new TextEncoder().encode(text.repeat(400));

let root: string;
let tree: string;

/** writes a package of asset blobs, a shard blob and a core blob */
const pack = async (name: string, assets: readonly string[]): Promise<void> => {
	const dir = join(root, name);
	const records: BlobRecord[] = [];
	const add = (archive: number, kind: BlobKind, contents: readonly string[]) => {
		const members = contents.map((text) => {
			const data = blob(text);
			return { path: blobPath(shortHash(data), kind, null), data };
		});
		const { archive: bytes, plan } = encodeMembers(members);
		for (const { path, data } of members) {
			const at = plan.segments.find(({ source }) => source.path === path)!.position - plan.head.length;
			const { length } = data;
			records.push({ kind, codec: BlobCodec.None, archive, offset: at, length, rawLength: length });
		}
		return { members, bytes, dataOffset: plan.head.length };
	};
	const core = add(0, BlobKind.TerrainHeights, [`core of ${name}`]);
	const texture = add(1, BlobKind.Texture, assets);
	const shard = add(2, BlobKind.Instances, [`shard of ${name}`]);
	const archives: ArchiveInfo[] = [{ role: 'core', name: CORE_ARCHIVE }];
	const streamed = [
		{
			role: 'assets',
			name: archiveName('assets/common', null, shortHash(texture.bytes).slice(0, ARCHIVE_ID_LENGTH)),
			...texture,
		},
		{
			role: 'shards',
			name: archiveName('shards/0_0_0', null, shortHash(shard.bytes).slice(0, ARCHIVE_ID_LENGTH)),
			...shard,
		},
	] as const;
	for (const { role, name: path, bytes, dataOffset } of streamed) {
		archives.push({ role, name: path, size: bytes.length, dataOffset, tile: { level: 0, x: 0, z: 0 } });
		// oxlint-disable-next-line no-await-in-loop -- two files
		await mkdir(dirname(join(dir, path)), { recursive: true });
		// oxlint-disable-next-line no-await-in-loop -- two files
		await writeFile(join(dir, path), bytes);
	}
	const { archive } = encodeMembers([
		...core.members,
		{ path: CORE_PATHS.manifest, data: await jsonTable({ scene: { id: name }, generation: '', archives }) },
		{ path: CORE_PATHS.blobs, data: encodeBlobTable(records) },
	]);
	await writeFile(join(dir, CORE_ARCHIVE), archive);
};

const publish = (names: readonly string[], rebuild = false) =>
	publishPackages(
		tree,
		names.map((name) => ({ name, dir: join(root, name) })),
		{ rebuild },
	);

/** the published package's blobs, in table order, each read through its manifest */
const contents = async (name: string): Promise<string[]> => {
	await using pkg = await PackedPackage.open(join(tree, name));
	const blobs = await pkg.blobs();
	const texts = await Promise.all(blobs.map((_, i) => pkg.readBlob(i)));
	return texts.map((data) => new TextDecoder().decode(data.subarray(0, data.length / 400)));
};

const pool = async (): Promise<string[]> => (await readdir(join(tree, 'assets'))).toSorted();

describe('publishPackages', () => {
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'publish-test-'));
		tree = join(root, 'tree');
	});
	afterEach(() => rm(root, { recursive: true, force: true }));

	it('stores shared blobs once and leaves every package readable', async () => {
		await pack('one', ['a', 'b', 'c']);
		await pack('two', ['b', 'c', 'd']);
		const report = await publish(['one', 'two']);
		assert.deepEqual(await contents('one'), ['core of one', 'a', 'b', 'c', 'shard of one']);
		assert.deepEqual(await contents('two'), ['core of two', 'b', 'c', 'd', 'shard of two']);
		assert.deepEqual(
			(await pool()).map((name) => name.replace(/-.*/, '')),
			['one', 'shared', 'two'],
		);
		assert.ok(report.totalBytes < report.sourceBytes);
	});

	it('adds only what’s new, and nothing when nothing changed', async () => {
		await pack('one', ['a', 'b']);
		await pack('two', ['b', 'c']);
		await publish(['one', 'two']);
		const before = await pool();
		assert.deepEqual((await publish(['one', 'two'])).added, { files: 0, bytes: 0 });

		// `a` is now shared, but stays where it is
		await pack('three', ['a', 'd']);
		const { added, removedFiles } = await publish(['one', 'two', 'three']);
		assert.deepEqual(await contents('three'), ['core of three', 'a', 'd', 'shard of three']);
		assert.deepEqual(
			(await pool()).filter((name) => !before.includes(name)).map((name) => name.replace(/-.*/, '')),
			['three'],
		);
		// its archive of `d`, its shard and its core
		assert.equal(added.files, 3);
		assert.equal(removedFiles, 0);
	});

	it('removes packages and archives no longer used, keeping blobs others still use', async () => {
		await pack('one', ['a', 'b', 'c', 'd']);
		await publish(['one']);
		await pack('two', ['a']);
		await publish(['one', 'two']);
		// `two` reads `a` from the archive `one` brought, now three quarters dead
		await publish(['two']);
		assert.deepEqual(await contents('two'), ['core of two', 'a', 'shard of two']);
		assert.equal((await pool()).length, 1);
		await assert.rejects(stat(join(tree, 'one')));
	});

	it('regroups everything on rebuild', async () => {
		await pack('one', ['a', 'b']);
		await publish(['one']);
		await pack('two', ['a']);
		await publish(['one', 'two']);
		await publish(['one', 'two'], true);
		assert.deepEqual(
			(await pool()).map((name) => name.replace(/-.*/, '')),
			['one', 'shared'],
		);
		assert.deepEqual(await contents('one'), ['core of one', 'a', 'b', 'shard of one']);
	});

	it('refuses a directory it didn’t write, and leaves other files in one it did', async () => {
		await pack('one', ['a']);
		await assert.rejects(
			publishPackages(join(root, 'one'), [{ name: 'one', dir: join(root, 'one') }], { rebuild: false }),
			/wasn't written by publish/,
		);
		await publish(['one']);
		await writeFile(join(tree, '_headers'), 'x');
		await writeFile(join(tree, 'assets', 'notes.txt'), 'x');
		await writeFile(join(tree, 'assets', 'mine.czar'), 'x');
		await writeFile(join(tree, 'assets', 'one-0123456789abcdef.czar.tmp'), 'interrupted');
		await publish(['one']);
		await stat(join(tree, '_headers'));
		assert.deepEqual(
			(await pool()).map((name) => name.replace(/-.*\.czar$/, '')),
			['mine.czar', 'notes.txt', 'one'],
		);
	});

	it('takes only a marker of its own', async () => {
		await pack('one', ['a']);
		await mkdir(join(tree, 'x'), { recursive: true });
		await writeFile(join(tree, 'publish.json'), '{"site":"mine"}');
		await assert.rejects(publish(['one']), /wasn't written by publish/);
	});

	it('refuses names that reach outside the tree or collide in it', async () => {
		await pack('one', ['a']);
		const dir = join(root, 'one');
		for (const names of [['../one'], ['one/'], ['./one'], ['.one'], ['Assets'], ['shared'], ['one', 'ONE']]) {
			// oxlint-disable-next-line no-await-in-loop -- a few cases
			await assert.rejects(
				publishPackages(
					tree,
					names.map((name) => ({ name, dir })),
					{ rebuild: false },
				),
				/can't be named|is taken/,
				names.join(),
			);
		}
		await assert.rejects(stat(tree));
	});

	it('leaves nothing behind when a package is missing', async () => {
		await assert.rejects(publish(['absent']));
		await assert.rejects(stat(tree));
	});

	it('writes the blobs of a damaged archive anew', async () => {
		await pack('one', ['a', 'b']);
		await publish(['one']);
		const [name] = await pool();
		await truncate(join(tree, 'assets', name), 200);
		await publish(['one']);
		assert.deepEqual(await contents('one'), ['core of one', 'a', 'b', 'shard of one']);
	});

	it('refuses a package with a truncated archive', async () => {
		await pack('one', ['a']);
		const [shard] = await readdir(join(root, 'one', 'shards'));
		await truncate(join(root, 'one', 'shards', shard), 100);
		await assert.rejects(publish(['one']), /its package is damaged/);
	});
});
