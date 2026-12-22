import { loadTexture } from '@endfield/install/assets/asset-decode';
import type { AssetResolver } from '@endfield/install/assets/assets';
import { zstdSync } from '@endfield/install/util/zstd';
import { BC7_BUILD_ID } from '@endfield/noclip-bc7/build-id';
import type { Bc7Codec } from '@endfield/noclip-bc7/codec';
import { openBc7Codec } from '@endfield/noclip-bc7/node';
import { BlobCodec } from '@endfield/noclip-format/blobs';
import { textureLevelLayout } from '@endfield/noclip-format/textures';

import {
	type BlobDir,
	type BlobMeta,
	shortHash,
	storeCompressed,
	storedBlob,
	storedBlobKey,
	type StoredBlobLookup,
	storeMemoized,
} from '../cache/blob-file.ts';

import type { ConvertJob, ConvertOutput } from './convert-pool.ts';
import { convertTexture, type ConvertedTexture, type TexturePieceData } from './textures.ts';

type TextureJob = Extract<ConvertJob, { kind: 'texture' }>;
type TextureOutput = Extract<ConvertOutput, { kind: 'texture' }>;

/**
 * converts one texture job and writes its mip piece blobs to `blobs`. lives in its own module so the pack
 * cache fingerprints texture conversion independently of geometry conversion
 *
 * @param resolver asset resolver
 * @param blobs blob directory to write stored piece blobs into
 * @param memos optional memo directory for raw-byte compression deduplication
 * @param job texture conversion job
 * @returns converted texture output
 */
export const convertTextureJob = async (
	resolver: AssetResolver,
	blobs: BlobDir,
	memos: StoredBlobLookup | null,
	job: TextureJob,
): Promise<TextureOutput> => {
	const { bundleIndex, file, pathId } = job.locator;
	const texture = await loadTexture(resolver, await resolver.objectIn(bundleIndex, file, pathId));
	const converted = convertTexture(texture);
	const metas = await Promise.all(
		converted.pieces.map((piece) =>
			job.recodeBc7 && recodable(converted.entry)
				? storeRecoded(blobs, memos, converted.entry, piece, job.zstdLevel)
				: storeCompressed(blobs, memos, piece.data, job.zstdLevel, zstdSync),
		),
	);
	return {
		kind: 'texture',
		name: texture.name,
		entry: converted.entry,
		contentKey: converted.contentKey,
		approximations: converted.approximations,
		pieces: converted.pieces.map(({ firstLevel, levelCount }, i) => ({
			firstLevel,
			levelCount,
			blob: metas[i],
		})),
	};
};

/**
 * whether a texture can be recoded: BC7, but not `3d`, whose depth halves per level where `Bc7Shape`'s layers
 * don't
 */
const recodable = ({ format, kind }: ConvertedTexture['entry']): boolean =>
	format.startsWith('bc7-') && kind !== '3d';

/** zstd is kept while it's within this share of the recoded size, since it decodes several times as fast */
const RECODE_GAIN = 0.97;

let codec: Promise<Bc7Codec> | undefined;

/** stores a BC7 piece recoded, or as a zstd frame where recoding gains little (flat masks, mostly) */
const storeRecoded = (
	blobs: BlobDir,
	memos: StoredBlobLookup | null,
	entry: ConvertedTexture['entry'],
	piece: TexturePieceData,
	zstdLevel: number,
): Promise<BlobMeta> => {
	const { width, height } = textureLevelLayout(entry, piece.firstLevel);
	const shape = { width, height, layers: entry.depthOrArrayLayers, levels: piece.levelCount };
	return storeMemoized(
		blobs,
		memos,
		() =>
			shortHash(
				`bc7 ${BC7_BUILD_ID} ${RECODE_GAIN} ${JSON.stringify(shape)} ${storedBlobKey(piece.data, zstdLevel)}`,
			),
		async () => {
			const recoded = (await (codec ??= openBc7Codec())).encode(piece.data, shape);
			const packed = zstdSync(piece.data, zstdLevel);
			return recoded !== null && recoded.length < packed.length * RECODE_GAIN
				? storedBlob(piece.data, recoded, BlobCodec.Bc7)
				: storedBlob(piece.data, packed);
		},
	);
};
