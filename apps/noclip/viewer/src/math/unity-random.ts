/** Unity's `Random`: xorshift128, seeded as `Random.InitState` seeds it */
export class UnityRandom {
	#x: number;
	#y: number;
	#z: number;
	#w: number;

	/** @param seed the seed */
	constructor(seed: number) {
		this.#x = seed >>> 0;
		this.#y = (Math.imul(this.#x, 1812433253) + 1) >>> 0;
		this.#z = (Math.imul(this.#y, 1812433253) + 1) >>> 0;
		this.#w = (Math.imul(this.#z, 1812433253) + 1) >>> 0;
	}

	/** @returns the next 32-bit value */
	next(): number {
		const t = (this.#x ^ (this.#x << 11)) >>> 0;
		this.#x = this.#y;
		this.#y = this.#z;
		this.#z = this.#w;
		this.#w = (this.#w ^ (this.#w >>> 19) ^ t ^ (t >>> 8)) >>> 0;
		return this.#w;
	}

	/**
	 * `Random.Range` for floats; how Unity maps the 23 random bits onto the range is assumed
	 *
	 * @param min one end
	 * @param max the other
	 * @returns a value between them
	 */
	range(min: number, max: number): number {
		const t = (this.next() & 0x7fffff) / 8388607;
		return min * t + (1 - t) * max;
	}
}
