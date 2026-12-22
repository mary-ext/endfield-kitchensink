/**
 * writes a random sample of packed BC7 textures for `apps/noclip/bc7/native/train.cpp`:
 *
 *     node dump-bc7-samples.ts <out> <package dir>@<share of its textures>…
 *
 * a record is five `u32`s (width and height in texels, whether it's held out of training, byte length,
 * texture number), then one mip level's blocks
 */

/* oxlint-disable no-await-in-loop -- one texture in memory at a time, written in order */

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';

import { decodeTextureTable } from '@endfield/noclip-format/texture-table';
import { textureLevelLayout } from '@endfield/noclip-format/textures';

import { PackedPackage } from '../src/pipeline/read-package.ts';

/** out of 16, the textures kept out of training to measure on */
const HELD_OUT = 6;

const [out, ...sources] = process.argv.slice(2);
const file = createWriteStream(out);
const seen = new Set<string>();

const write = async (data: Uint8Array): Promise<void> => {
	if (!file.write(data)) {
		await new Promise((resolve) => file.once('drain', resolve));
	}
};

for (const source of sources) {
	const [dir, share] = source.split('@');
	await using pkg = await PackedPackage.open(dir);
	const textures = decodeTextureTable(await pkg.readCore('tables/textures.bin.zst'));
	for (let id = 0; id < textures.count; id++) {
		const entry = textures.entry(id);
		if (entry?.status !== 'ready' || !entry.format.startsWith('bc7-') || entry.kind !== '2d') {
			continue;
		}
		const draw = createHash('md5').update(`${dir}${id}`).digest().readUInt32LE() / 2 ** 32;
		if (draw >= Number(share)) {
			continue;
		}
		// packages share textures, which must not land on both sides of the split
		const tail = createHash('md5')
			.update(await pkg.readBlob(entry.pieces[0].blob))
			.digest('hex');
		if (seen.has(tail)) {
			continue;
		}
		seen.add(tail);
		const heldOut = Number.parseInt(tail[0], 16) < HELD_OUT ? 1 : 0;
		for (const { blob, firstLevel, levelCount } of entry.pieces) {
			const blocks = await pkg.readBlob(blob);
			let at = 0;
			for (let level = firstLevel; level < firstLevel + levelCount; level++) {
				const { width, height, byteLength } = textureLevelLayout(entry, level);
				await write(new Uint8Array(new Uint32Array([width, height, heldOut, byteLength, seen.size]).buffer));
				await write(blocks.slice(at, at + byteLength));
				at += byteLength;
			}
		}
	}
	console.log(`${dir}: ${seen.size} textures so far`);
}
file.end();
await finished(file);
