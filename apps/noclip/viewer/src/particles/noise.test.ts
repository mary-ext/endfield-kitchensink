import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PhotoNoise } from '@endfield/noclip-format/photo-filters';
import type { Vec3 } from '@endfield/noclip-format/values';

import { NoiseField } from './noise.ts';
import { PARTICLE_FLOATS, ParticleSimulation } from './simulation.ts';
import { constant, DOWN, same, system } from './test-systems.ts';

const settings: PhotoNoise = { frequency: 0.5, damping: false, scrollSpeed: 0.77, strength: [1, 1] };
const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const close = (actual: ArrayLike<number>, expected: readonly number[]) => {
	for (const [axis, value] of expected.entries()) {
		assert.ok(Math.abs(actual[axis] - value) < 1e-6, `${axis}: ${actual[axis]} vs ${value}`);
	}
};

test('samples the world-space curl, returns local velocity and cancels the derivative frequency when damped', () => {
	// Independent central differences of the scalar Perlin interpolant at this seeded world position.
	const field = new NoiseField(settings, 42, identity, [0, 0, 0]);
	const expected: Vec3 = [0.035466239, -0.665705059, 0.519898118];
	close(field.velocity([0, 0, 0], 0.25, 0.5, -0.75, 1.25, field.strength(17)), expected);
	// Same world position after scaling, rotating and translating the emitter.
	const scaled = new NoiseField(
		{ ...settings, damping: true },
		42,
		[0, -2, 0, 2, 0, 0, 0, 0, 2],
		[1.25, 1.5, 0.25],
	);
	close(scaled.velocity([0, 0, 0], -0.5, 0.5, -0.5, 1.25, scaled.strength(17)), [
		expected[1],
		-expected[0],
		expected[2],
	]);
});

test('advects successive births using the system clock and a stable strength per particle', () => {
	const info = system({
		shape: null,
		rate: constant(1),
		startSpeed: constant(0),
		gravityModifier: constant(0),
		startLifetime: constant(0.5),
	});
	const field = new NoiseField(settings, 42, identity, [0, 0, 0]);
	const sim = new ParticleSimulation(info, 42, field);
	const out = new Float32Array(PARTICLE_FLOATS);
	// At age 0.02 the solver has taken one step, sampling at each birth's world position and system time.
	assert.equal(sim.evaluate(1.02, DOWN, same, out), 1);
	close(out, [-0.0155672624, -0.0041909795, 0.0078791786]);
	assert.equal(sim.evaluate(2.02, DOWN, same, out), 1);
	close(out, [-0.0053509545, -0.0041251793, 0.0105095741]);
	const random = new NoiseField(
		{ ...settings, damping: true, strength: [0.01, 0.1] },
		42,
		identity,
		[0, 0, 0],
	);
	close([random.strength(33), random.strength(34)], [0.0110537971, 0.0735717086]);
});
