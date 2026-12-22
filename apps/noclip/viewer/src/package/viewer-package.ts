import { type AssembliesTable, decodeAssembliesTable } from '@endfield/noclip-format/assemblies';
import { decodeBlobTable, type BlobRecord } from '@endfield/noclip-format/blob-table';
import {
	type ClothDataBlob,
	type ClothTable,
	decodeClothDataBlob,
	decodeClothTable,
} from '@endfield/noclip-format/cloth';
import {
	type ResolvedEnvironmentTable,
	type EnvironmentTable,
	resolveEnvironment,
} from '@endfield/noclip-format/environment';
import { decodeGeometryTable, type GeometryTable } from '@endfield/noclip-format/geometry-table';
import { decodeChains, type Chain } from '@endfield/noclip-format/instances';
import { decodeIrradianceTable, type IrradianceTable } from '@endfield/noclip-format/irradiance';
import { decodeLightsTable, type LightsTable } from '@endfield/noclip-format/lights';
import { decodeLutsTable, type LutsTable } from '@endfield/noclip-format/luts';
import {
	BC7_FEATURE,
	CORE_ARCHIVE,
	CORE_ARCHIVE_INDEX,
	CORE_PATHS,
	type PackageManifest,
	validateManifest,
} from '@endfield/noclip-format/manifest';
import type { MaterialTable } from '@endfield/noclip-format/materials';
import { resolveParticleLuts, type ParticlesTable } from '@endfield/noclip-format/particles';
import {
	decodeReflectionProbesTable,
	type ReflectionProbesTable,
} from '@endfield/noclip-format/reflection-probes';
import { decodeTextureTable, type TextureTable } from '@endfield/noclip-format/texture-table';
import { decodeTree, type Tree } from '@endfield/noclip-format/tree';
import type { WaterTable } from '@endfield/noclip-format/water';

import { fromUint8Array, openArchive } from '@mary-ext/czar';

import { undoCodec } from './blob-codec.ts';
import type { PackageSource } from './package-source.ts';
import { decompressZstd, zstdReady } from './zstd.ts';

/** a blob's absolute byte range in its shard archive */
export interface BlobRange {
	archive: number;
	path: string;
	start: number;
	length: number;
	/** the archive's size, which a read checks to notice a re-packed package */
	archiveSize: number;
}

/** everything the viewer reads from the core archive up front */
export interface ViewerPackage {
	source: PackageSource;
	manifest: PackageManifest;
	tree: Tree;
	blobs: BlobRecord[];
	chains: Chain[];
	geometries: GeometryTable;
	materials: MaterialTable;
	textures: TextureTable;
	/** the scene's water */
	water: WaterTable;
	/** the scene's local lights */
	lights: LightsTable;
	/** the scene's local reflection probes */
	reflectionProbes: ReflectionProbesTable;
	/** the particle systems chain draws emit */
	particles: ParticlesTable;
	/** the environment volumes and their phases, the phases' sections looked up */
	environment: ResolvedEnvironmentTable;
	/** the baked irradiance volume's cells (empty without one) */
	irradiance: IrradianceTable;
	/** GPU cloth simulation table, or `null` when the package has no simulated cloth */
	cloth: ClothTable | null;
	/** moving/stateful prefab assemblies table, or `null` when absent */
	assemblies: AssembliesTable | null;
	/** reads and decodes the scene's `.clth` simulation blob, or `null` when absent */
	readClothData(): Promise<ClothDataBlob | null>;
	/**
	 * @param index index of a blob in the core archive
	 * @returns the blob's stored bytes (codec not undone), in a buffer of their own
	 */
	readCoreBlob(index: number): Promise<ArrayBuffer>;
	/**
	 * @param index index of a blob outside the core archive
	 * @returns the archive path and absolute byte range of the blob, for request coalescing
	 * @throws {PackageError} for a core blob
	 */
	blobRange(index: number): BlobRange;
}

/** thrown for a package this viewer can't read */
export class PackageError extends Error {
	override name = 'PackageError';
}

/**
 * reads and validates the core archive and decodes its tables.
 *
 * @param source where the package lives
 * @param onProgress reports phases for the UI
 * @returns the opened package
 * @throws {PackageError} on a wrong format or version
 */
export const openViewerPackage = async (
	source: PackageSource,
	onProgress: (phase: string) => void,
): Promise<ViewerPackage> => {
	onProgress(`reading ${CORE_ARCHIVE}`);
	const core = await source.readFile(CORE_ARCHIVE);
	const archive = await openArchive(fromUint8Array(core));
	// the first member sits at the start of the data section, which core blob offsets are relative to
	const coreData = archive.files[0]?.position ?? 0;

	onProgress('decoding tables');
	await zstdReady;
	const member = async (path: string): Promise<Uint8Array> => {
		const file = archive.get(path);
		if (file === undefined) {
			throw new PackageError(`${CORE_ARCHIVE} has no ${path}`);
		}
		const bytes = await file.bytes();
		// `.zst` members are a single zstd frame
		return path.endsWith('.zst') ? decompressZstd(bytes) : bytes;
	};
	const optionalMember = async (path: string): Promise<Uint8Array | null> => {
		const file = archive.get(path);
		if (file === undefined) {
			return null;
		}
		const bytes = await file.bytes();
		return path.endsWith('.zst') ? decompressZstd(bytes) : bytes;
	};
	const json = async (path: string): Promise<unknown> =>
		JSON.parse(new TextDecoder().decode(await member(path)));

	let manifest: PackageManifest;
	try {
		manifest = validateManifest(await json(CORE_PATHS.manifest), new Set([BC7_FEATURE]));
	} catch (error) {
		throw new PackageError(error instanceof Error ? error.message : String(error));
	}
	const [
		tree,
		blobs,
		chains,
		geometries,
		materials,
		textures,
		water,
		lights,
		reflectionProbes,
		luts,
		rawParticles,
		environment,
		irradiance,
		cloth,
		assemblies,
	] = await Promise.all([
		member(CORE_PATHS.tree).then(decodeTree),
		member(CORE_PATHS.blobs).then(decodeBlobTable),
		member(CORE_PATHS.chains).then(decodeChains),
		member(CORE_PATHS.geometries).then(decodeGeometryTable),
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same package version as the manifest
		json(CORE_PATHS.materials) as Promise<MaterialTable>,
		member(CORE_PATHS.textures).then(decodeTextureTable),
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same package version as the manifest
		json(CORE_PATHS.water) as Promise<WaterTable>,
		member(CORE_PATHS.lights).then(decodeLightsTable),
		optionalMember(CORE_PATHS.reflectionProbes).then((bytes): ReflectionProbesTable =>
			bytes === null ? { probes: [] } : decodeReflectionProbesTable(bytes),
		),
		optionalMember(CORE_PATHS.luts).then((bytes): LutsTable | null =>
			bytes === null ? null : decodeLutsTable(bytes),
		),
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same package version as the manifest
		json(CORE_PATHS.particles) as Promise<ParticlesTable>,
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same package version as the manifest
		(json(CORE_PATHS.environment) as Promise<EnvironmentTable>).then(resolveEnvironment),
		member(CORE_PATHS.irradiance).then(decodeIrradianceTable),
		optionalMember(CORE_PATHS.cloth).then((bytes): ClothTable | null =>
			bytes === null ? null : decodeClothTable(bytes),
		),
		optionalMember(CORE_PATHS.assemblies).then((bytes): AssembliesTable | null =>
			bytes === null ? null : decodeAssembliesTable(bytes),
		),
	]);
	const particles = luts === null ? rawParticles : resolveParticleLuts(rawParticles, luts);

	const readCoreBlob = (index: number): Promise<ArrayBuffer> => {
		const blob = blobs[index];
		const start = coreData + blob.offset;
		if (blob.archive !== CORE_ARCHIVE_INDEX || start + blob.length > core.length) {
			return Promise.reject(new PackageError(`blob ${index} isn't in ${CORE_ARCHIVE}`));
		}
		// copied out of the archive buffer, so it can be transferred to a worker
		return Promise.resolve(core.slice(start, start + blob.length).buffer);
	};

	const blobRange = (index: number): BlobRange => {
		const blob = blobs[index];
		const info = manifest.archives[blob.archive];
		if (info.role === 'core') {
			throw new PackageError(`blob ${index} is in ${CORE_ARCHIVE}, which is read whole`);
		}
		return {
			archive: blob.archive,
			path: info.name,
			start: info.dataOffset + blob.offset,
			length: blob.length,
			archiveSize: info.size,
		};
	};

	return {
		source,
		manifest,
		tree,
		blobs,
		chains,
		geometries,
		materials,
		textures,
		water,
		lights,
		reflectionProbes,
		particles,
		environment,
		irradiance,
		cloth,
		assemblies,
		async readClothData() {
			if (cloth === null || cloth.blob === null) {
				return null;
			}
			const record = blobs[cloth.blob];
			let stored: Uint8Array<ArrayBuffer>;
			if (record.archive === CORE_ARCHIVE_INDEX) {
				stored = new Uint8Array(await readCoreBlob(cloth.blob));
			} else {
				const range = blobRange(cloth.blob);
				stored = await source.readRange(range.path, {
					offset: range.start,
					length: range.length,
					fileSize: range.archiveSize,
				});
			}
			return decodeClothDataBlob(undoCodec(stored, record.codec, record.rawLength));
		},
		readCoreBlob,
		blobRange,
	};
};
