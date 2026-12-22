import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { textureLevelByteLength } from '@endfield/noclip-format/textures';

import { BC7_BUILD_ID } from './build-id.ts';
import type { Bc7Shape } from './codec.ts';
import { openBc7Codec } from './node.ts';

const byteLength = ({ width, height, layers, levels }: Bc7Shape): number => {
	const texture = {
		format: 'bc7-rgba-unorm',
		kind: '2d-array',
		width,
		height,
		depthOrArrayLayers: layers,
	} as const;
	let length = 0;
	for (let level = 0; level < levels; level++) {
		length += textureLevelByteLength(texture, level);
	}
	return length;
};

const noise = (length: number, seed: number): Uint8Array => {
	let state = seed;
	return Uint8Array.from({ length }, () => {
		state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
		return state >>> 24;
	});
};

/** random blocks of one mode each, which use every field a mode has; mode 8 is the reserved all-zero prefix */
const blocksOfModes = (shape: Bc7Shape, modes: readonly number[]): Uint8Array => {
	const blocks = noise(byteLength(shape), 7);
	for (let i = 0; i * 16 < blocks.length; i++) {
		const mode = modes[i % modes.length];
		blocks[i * 16] = mode === 8 ? 0 : ((blocks[i * 16] << (mode + 1)) | (1 << mode)) & 0xff;
	}
	return blocks;
};

const codec = await openBc7Codec();

describe('Bc7Codec', () => {
	it('restores every mode bit for bit, whatever the neighbours', () => {
		const shape = { width: 64, height: 48, layers: 1, levels: 1 };
		const sets = [[0], [1], [2], [3], [4], [5], [6], [7], [8], [0, 1, 2, 3, 4, 5, 6, 7, 8], [6, 6, 8, 4, 5]];
		for (const modes of sets) {
			const blocks = blocksOfModes(shape, modes);
			const encoded = codec.encode(blocks, shape);
			assert.ok(encoded !== null);
			assert.deepEqual(codec.decode(encoded, blocks.length), blocks, `modes ${modes.join()}`);
		}
	});

	it('takes mip chains, layers and sizes that aren’t whole blocks', () => {
		for (const shape of [
			{ width: 1, height: 1, layers: 1, levels: 1 },
			{ width: 37, height: 5, layers: 1, levels: 6 },
			{ width: 128, height: 32, layers: 6, levels: 8 },
		]) {
			const blocks = blocksOfModes(shape, [6, 5, 1]);
			const encoded = codec.encode(blocks, shape);
			assert.ok(encoded !== null);
			assert.deepEqual(codec.decode(encoded, blocks.length), blocks);
		}
	});

	it('shrinks blocks that repeat their neighbours to a fraction', () => {
		const shape = { width: 256, height: 256, layers: 1, levels: 1 };
		const block = blocksOfModes({ width: 4, height: 4, layers: 1, levels: 1 }, [6]);
		const blocks = Uint8Array.from({ length: byteLength(shape) }, (_, i) => block[i % 16]);
		assert.ok(codec.encode(blocks, shape)!.length < blocks.length / 2);
	});

	it('rejects truncated, damaged and mislabelled pieces', () => {
		const shape = { width: 64, height: 64, layers: 1, levels: 1 };
		const blocks = blocksOfModes(shape, [6]);
		const encoded = codec.encode(blocks, shape)!;
		assert.throws(
			() => codec.decode(encoded.subarray(0, encoded.length >> 1), blocks.length),
			/decoded to 0/,
		);
		assert.throws(() => codec.decode(encoded, blocks.length - 16), /decoded to 0/);
		assert.throws(() => codec.decode(new Uint8Array(4), 16), /decoded to 0/);
		// a level count past any real texture's, at the header's byte 6
		const deep = encoded.slice();
		deep[6] = 0xff;
		assert.throws(() => codec.decode(deep, blocks.length), /decoded to 0/);
		assert.equal(codec.encode(blocks, { ...shape, width: 128 }), null);
		const damaged = encoded.slice();
		damaged[encoded.length >> 1] ^= 0x10;
		assert.throws(() => codec.decode(damaged, blocks.length), /decoded to 0/);
	});
});

it('stamps the build it ships', async () => {
	const hash = createHash('sha256');
	for (const file of ['./codec.wasm', './profiles.bin.zst']) {
		// oxlint-disable-next-line no-await-in-loop -- the order is part of the hash
		hash.update(await readFile(new URL(file, import.meta.url)));
	}
	assert.equal(BC7_BUILD_ID, hash.digest('hex').slice(0, 16));
});
