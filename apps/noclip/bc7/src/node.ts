import { readFile } from 'node:fs/promises';
import { zstdDecompressSync } from 'node:zlib';

import { Bc7Codec } from './codec.ts';

/** @returns a codec for this thread, from the package's own files */
export const openBc7Codec = async (): Promise<Bc7Codec> => {
	const [wasm, profiles] = await Promise.all([
		readFile(new URL('./codec.wasm', import.meta.url)),
		readFile(new URL('./profiles.bin.zst', import.meta.url)),
	]);
	return Bc7Codec.create(wasm, zstdDecompressSync(profiles));
};
