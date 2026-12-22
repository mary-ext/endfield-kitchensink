import { Bc7Codec } from '@endfield/noclip-bc7/codec';
import wasmUrl from '@endfield/noclip-bc7/codec.wasm?url';
import profilesUrl from '@endfield/noclip-bc7/profiles.bin.zst?url';

import { decompressZstd, zstdReady } from './zstd.ts';

const fetchBytes = async (url: string): Promise<Uint8Array<ArrayBuffer>> => {
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`${url} answered ${response.status}`);
	}
	return new Uint8Array(await response.arrayBuffer());
};

/** @returns a BC7 codec for this realm; only packages packed with `--texture-codec bc7` need its download */
export const loadBc7Codec = async (): Promise<Bc7Codec> => {
	const [wasm, profiles] = await Promise.all([fetchBytes(wasmUrl), fetchBytes(profilesUrl), zstdReady]);
	return Bc7Codec.create(wasm, decompressZstd(profiles));
};
