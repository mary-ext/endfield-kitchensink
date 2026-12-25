import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readPhotoNoise } from './effects.ts';

test('extracts Black and Gold position noise and reports unsupported authoring', () => {
	const constant = (scalar: number) => ({ minMaxState: 0, scalar });
	const module = {
		quality: 2,
		octaves: 1,
		frequency: 0.5,
		damping: true,
		scrollSpeed: constant(0.77),
		strength: { minMaxState: 3, minScalar: 0.01, scalar: 0.1 },
		separateAxes: false,
		remapEnabled: false,
		positionAmount: constant(1),
		rotationAmount: constant(0),
		sizeAmount: constant(0),
	};
	const system = { autoRandomSeed: true, moveWithTransform: 1, NoiseModule: module };
	assert.deepEqual(readPhotoNoise(system), {
		frequency: 0.5,
		damping: true,
		scrollSpeed: 0.77,
		strength: [0.01, 0.1],
	});
	for (const unsupported of [
		{ quality: 1 },
		{ octaves: 2 },
		{ separateAxes: true },
		{ remapEnabled: true },
		{ sizeAmount: constant(1) },
		{ rotationAmount: constant(45) },
		{ scrollSpeed: { minMaxState: 3, minScalar: 0, scalar: 1 } },
	]) {
		assert.equal(readPhotoNoise({ ...system, NoiseModule: { ...module, ...unsupported } }), null);
	}
	assert.equal(readPhotoNoise({ ...system, moveWithTransform: 0 }), null);
	assert.equal(readPhotoNoise({ ...system, autoRandomSeed: false }), null);
});
