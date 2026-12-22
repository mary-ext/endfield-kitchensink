/**
 * the byte-plane filter of `BlobCodec.ZstdPlanes`: 16-byte records regrouped by byte position and
 * delta-coded, so zstd sees each field's slowly changing bytes as runs. made for irradiance probes, whose
 * packed floats and direction bytes vary smoothly from probe to probe but never repeat whole
 *
 * @module
 */

/** bytes per record */
const STRIDE = 16;

/**
 * applies the filter
 *
 * @param raw the bytes; a tail shorter than a record is kept as it is
 * @returns the filtered bytes, as long as `raw`
 */
export const splitPlanes = (raw: Uint8Array): Uint8Array => {
	const count = Math.floor(raw.length / STRIDE);
	const out = new Uint8Array(raw.length);
	for (let plane = 0; plane < STRIDE; plane++) {
		const start = plane * count;
		let previous = 0;
		for (let i = 0; i < count; i++) {
			const value = raw[i * STRIDE + plane];
			out[start + i] = value - previous;
			previous = value;
		}
	}
	out.set(raw.subarray(count * STRIDE), count * STRIDE);
	return out;
};

/**
 * undoes {@link splitPlanes}
 *
 * @param filtered the filtered bytes
 * @returns the original bytes
 */
export const joinPlanes = (filtered: Uint8Array): Uint8Array<ArrayBuffer> => {
	const count = Math.floor(filtered.length / STRIDE);
	const out = new Uint8Array(filtered.length);
	for (let plane = 0; plane < STRIDE; plane++) {
		const start = plane * count;
		let value = 0;
		for (let i = 0; i < count; i++) {
			value = (value + filtered[start + i]) & 0xff;
			out[i * STRIDE + plane] = value;
		}
	}
	out.set(filtered.subarray(count * STRIDE), count * STRIDE);
	return out;
};
