import { BlobCodec } from '@endfield/noclip-format/blobs';
import { joinPlanes } from '@endfield/noclip-format/planes';

import { decompressZstd } from './zstd.ts';

/**
 * undoes a blob's codec, except `BlobCodec.Bc7`, whose decoder only the decode workers load
 *
 * @param stored the blob's stored bytes
 * @param codec how they're encoded
 * @param rawLength the blob's length without the codec
 * @returns the blob's bytes: `stored` itself when uncompressed, else a buffer of their own
 * @throws {Error} if a frame doesn't decode to `rawLength` bytes, or on another codec
 */
export const undoCodec = (
	stored: Uint8Array<ArrayBuffer>,
	codec: BlobCodec,
	rawLength: number,
): Uint8Array<ArrayBuffer> => {
	switch (codec) {
		case BlobCodec.None: {
			return stored;
		}
		case BlobCodec.Zstd: {
			return decompressZstd(stored, rawLength);
		}
		case BlobCodec.ZstdPlanes: {
			return joinPlanes(decompressZstd(stored, rawLength));
		}
		case BlobCodec.Bc7: {
			throw new Error('a recoded BC7 blob outside a decode worker');
		}
		default: {
			throw new Error(`unknown blob codec ${String(codec)}`);
		}
	}
};
