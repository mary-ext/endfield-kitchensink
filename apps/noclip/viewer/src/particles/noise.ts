import type { PhotoNoise } from '@endfield/noclip-format/photo-filters';
import type { Vec2, Vec3 } from '@endfield/noclip-format/values';

import { inverse3, times3Into } from '../math/mat3.ts';
import { UnityRandom } from '../math/unity-random.ts';

// Ken Perlin's improved noise permutation, repeated at the edge of the 256-cell lattice.
const permutation = [
	151, 160, 137, 91, 90, 15, 131, 13, 201, 95, 96, 53, 194, 233, 7, 225, 140, 36, 103, 30, 69, 142, 8, 99, 37,
	240, 21, 10, 23, 190, 6, 148, 247, 120, 234, 75, 0, 26, 197, 62, 94, 252, 219, 203, 117, 35, 11, 32, 57,
	177, 33, 88, 237, 149, 56, 87, 174, 20, 125, 136, 171, 168, 68, 175, 74, 165, 71, 134, 139, 48, 27, 166, 77,
	146, 158, 231, 83, 111, 229, 122, 60, 211, 133, 230, 220, 105, 92, 41, 55, 46, 245, 40, 244, 102, 143, 54,
	65, 25, 63, 161, 1, 216, 80, 73, 209, 76, 132, 187, 208, 89, 18, 169, 200, 196, 135, 130, 116, 188, 159, 86,
	164, 100, 109, 198, 173, 186, 3, 64, 52, 217, 226, 250, 124, 123, 5, 202, 38, 147, 118, 126, 255, 82, 85,
	212, 207, 206, 59, 227, 47, 16, 58, 17, 182, 189, 28, 42, 223, 183, 170, 213, 119, 248, 152, 2, 44, 154,
	163, 70, 221, 153, 101, 155, 167, 43, 172, 9, 129, 22, 39, 253, 19, 98, 108, 110, 79, 113, 224, 232, 178,
	185, 112, 104, 218, 246, 97, 228, 251, 34, 242, 193, 238, 210, 144, 12, 191, 179, 162, 241, 81, 51, 145,
	235, 249, 14, 239, 107, 49, 192, 214, 31, 181, 199, 106, 157, 184, 84, 204, 176, 115, 121, 50, 45, 127, 4,
	150, 254, 138, 236, 205, 93, 222, 114, 67, 29, 24, 72, 243, 141, 128, 195, 78, 66, 215, 61, 156, 180,
];
const perm = Uint8Array.from([...permutation, ...permutation]);
// Unity's 16 gradient directions include four repeated edges.
const gradients: readonly Vec3[] = [
	[1, 1, 0],
	[-1, 1, 0],
	[1, -1, 0],
	[-1, -1, 0],
	[1, 0, 1],
	[-1, 0, 1],
	[1, 0, -1],
	[-1, 0, -1],
	[0, 1, 1],
	[0, -1, 1],
	[0, 1, -1],
	[0, -1, -1],
	[1, 1, 0],
	[-1, 1, 0],
	[0, -1, 1],
	[0, -1, -1],
];
const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
const slope = (t: number) => 30 * t * t * (t - 1) * (t - 1);

// Differentiate the eight weighted corner dot products. Both the interpolation weights and
// the dot products vary with position; only the first two partial derivatives enter the curl.
const gradient = (out: Vec2, x: number, y: number, z: number): void => {
	const ix = Math.floor(x),
		iy = Math.floor(y),
		iz = Math.floor(z);
	const fx = x - ix,
		fy = y - iy,
		fz = z - iz;
	const u = fade(fx),
		v = fade(fy),
		w = fade(fz);
	const du = slope(fx),
		dv = slope(fy);
	let dx = 0,
		dy = 0;
	for (let i = 0; i < 2; i++) {
		const hx = perm[(ix & 255) + i] + (iy & 255);
		const wx = i === 0 ? 1 - u : u;
		const dwx = i === 0 ? -du : du;
		for (let j = 0; j < 2; j++) {
			const hxy = perm[hx + j] + (iz & 255);
			const wy = j === 0 ? 1 - v : v;
			const dwy = j === 0 ? -dv : dv;
			for (let k = 0; k < 2; k++) {
				const g = gradients[perm[hxy + k] & 15];
				const dot = g[0] * (fx - i) + g[1] * (fy - j) + g[2] * (fz - k);
				const wz = k === 0 ? 1 - w : w;
				dx += (g[0] * wx + dot * dwx) * wy * wz;
				dy += (g[1] * wy + dot * dwy) * wx * wz;
			}
		}
	}
	out[0] = dx;
	out[1] = dy;
};

/** The High-quality, single-octave position noise of a world-space emitter. */
export class NoiseField {
	readonly #info: PhotoNoise;
	readonly #toWorld: readonly number[];
	readonly #toLocal: number[];
	readonly #origin: Vec3;
	readonly #a: Vec2 = [0, 0];
	readonly #b: Vec2 = [0, 0];
	readonly #c: Vec2 = [0, 0];

	/**
	 * @param info authored settings
	 * @param seed auto-seeded system's stable viewer seed
	 * @param toWorld row-major linear part of the emitter-to-world transform
	 * @param origin emitter origin in world space
	 */
	constructor(info: PhotoNoise, seed: number, toWorld: readonly number[], origin: Vec3) {
		this.#info = info;
		this.#toWorld = toWorld;
		this.#toLocal = inverse3(toWorld);
		const r = new UnityRandom(seed);
		this.#origin = [origin[0] + r.range(100, 0), origin[1] + r.range(100, 0), origin[2] + r.range(100, 0)];
	}

	/** @returns the particle's fixed strength, including the derivative's chain-rule frequency factor */
	strength(particleSeed: number): number {
		const {
			strength: [min, max],
			damping,
			frequency,
		} = this.#info;
		const value = new UnityRandom(particleSeed + 0x3edc_ba94).range(max, min);
		return value * (damping ? 1 : Math.max(frequency, 1e-6));
	}

	/** Samples the scrolling world-space curl and writes its velocity in the emitter's frame. */
	velocity(out: Vec3, x: number, y: number, z: number, time: number, strength: number): Vec3 {
		times3Into(out, this.#toWorld, x, y, z);
		const px = out[0] + this.#origin[0],
			py = out[1] + this.#origin[1],
			pz = out[2] + this.#origin[2];
		const scroll = time * this.#info.scrollSpeed;
		const f = Math.max(this.#info.frequency, 1e-6);
		const a = this.#a,
			b = this.#b,
			c = this.#c;
		gradient(a, pz * f, py * f, (px + scroll) * f);
		gradient(b, (px + 100) * f, pz * f, (py + scroll) * f);
		gradient(c, py * f, (px + 100) * f, (pz + scroll) * f);
		return times3Into(
			out,
			this.#toLocal,
			(c[0] - b[1]) * strength,
			(a[0] - c[1]) * strength,
			(b[0] - a[1]) * strength,
		);
	}
}
