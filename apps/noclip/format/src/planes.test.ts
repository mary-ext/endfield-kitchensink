import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { joinPlanes, splitPlanes } from './planes.ts';

describe('splitPlanes', () => {
	it('groups records by byte position, delta-coded', () => {
		const raw = new Uint8Array(48);
		for (let i = 0; i < 3; i++) {
			raw[i * 16] = 250 + i * 4;
			raw[i * 16 + 15] = 7;
		}
		const filtered = splitPlanes(raw);
		// 250, 254, 258 mod 256: deltas wrap
		assert.deepEqual([...filtered.subarray(0, 3)], [250, 4, 4]);
		assert.deepEqual([...filtered.subarray(45)], [7, 0, 0]);
	});

	it('round-trips any length, keeping a partial record as it is', () => {
		for (const length of [0, 1, 15, 16, 17, 160, 1003]) {
			const raw = Uint8Array.from({ length }, (_, i) => (i * 167 + (i >> 3) * 31) & 0xff);
			const filtered = splitPlanes(raw);
			assert.deepEqual(joinPlanes(filtered), raw);
			assert.deepEqual(filtered.subarray(length - (length % 16)), raw.subarray(length - (length % 16)));
		}
	});
});
