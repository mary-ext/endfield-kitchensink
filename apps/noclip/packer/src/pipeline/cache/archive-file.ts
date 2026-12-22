import { hash as cryptoHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, open } from 'node:fs/promises';
import { crc32 } from 'node:zlib';

import { ARCHIVE_ID_LENGTH, archiveName } from '@endfield/noclip-format/manifest';

import { type ArchivePlan, planArchive } from '@mary-ext/czar';

/**
 * puts an archive another package already has into a new one. archives are never written after they're made,
 * so a hard link shares the bytes without copying them on any file system; where linking fails (another
 * device), a copy-on-write clone where the file system has them, else a plain copy
 *
 * @param source the existing archive
 * @param target where the new package's goes
 */
export const reuseFile = async (source: string, target: string): Promise<void> => {
	try {
		await link(source, target);
	} catch {
		await copyFile(source, target, constants.COPYFILE_FICLONE);
	}
};

/** staging buffer size for writing planned archives */
const ARCHIVE_WRITE_BUFFER = 4 * 1024 * 1024;

/**
 * writes a planned archive with buffered writes, avoiding per-member stream overhead
 *
 * @param target the archive's path; its directory must exist
 * @param plan the archive's layout
 * @param read reads a member's bytes
 * @throws {Error} if a member isn't as long as planned
 */
export const writePlannedArchive = async <T extends { path: string; size: number }>(
	target: string,
	plan: ArchivePlan<T>,
	read: (source: T) => Promise<Uint8Array>,
): Promise<void> => {
	await using handle = await open(target, 'w');
	const buffer = new Uint8Array(Math.min(ARCHIVE_WRITE_BUFFER, Math.max(4096, plan.size)));
	let used = 0;

	const writeAll = async (data: Uint8Array): Promise<void> => {
		let offset = 0;
		while (offset < data.length) {
			// oxlint-disable-next-line no-await-in-loop -- finish short writes
			const { bytesWritten } = await handle.write(data, offset, data.length - offset);
			offset += bytesWritten;
		}
	};

	const flush = async (): Promise<void> => {
		if (used > 0) {
			await writeAll(buffer.subarray(0, used));
			used = 0;
		}
	};

	const append = async (data: Uint8Array): Promise<void> => {
		if (data.length >= buffer.length) {
			await flush();
			await writeAll(data);
			return;
		}
		if (used + data.length > buffer.length) {
			await flush();
		}
		buffer.set(data, used);
		used += data.length;
	};

	const padZeros = async (count: number): Promise<void> => {
		let remaining = count;
		while (remaining > 0) {
			if (used === buffer.length) {
				// oxlint-disable-next-line no-await-in-loop -- flush full buffer before zeroing more
				await flush();
			}
			const chunk = Math.min(remaining, buffer.length - used);
			buffer.fill(0, used, used + chunk);
			used += chunk;
			remaining -= chunk;
		}
	};

	await append(plan.head);
	let position = plan.head.length;
	for (const segment of plan.segments) {
		if (segment.position > position) {
			// oxlint-disable-next-line no-await-in-loop -- segments are written in order
			await padZeros(segment.position - position);
			position = segment.position;
		}
		// oxlint-disable-next-line no-await-in-loop -- sequential archive write
		const bytes = await read(segment.source);
		if (bytes.length !== segment.source.size) {
			throw new Error(
				`blob ${segment.source.path} is ${bytes.length} bytes on disk, planned ${segment.source.size}`,
			);
		}
		// oxlint-disable-next-line no-await-in-loop -- sequential archive write
		await append(bytes);
		position += bytes.length;
	}
	if (plan.size > position) {
		await padZeros(plan.size - position);
	}
	await flush();
};

/**
 * @param stem the group the archive belongs to
 * @param part its part of the group, or `null` when it's the only one
 * @param plan its layout
 * @returns its content-derived name (see `archiveName`)
 */
export const plannedName = (
	stem: string,
	part: number | null,
	plan: Pick<ArchivePlan<unknown>, 'head'>,
): string => archiveName(stem, part, cryptoHash('sha256', plan.head, 'hex').slice(0, ARCHIVE_ID_LENGTH));

/** an archive member held in memory */
export interface ArchiveMember {
	/** its path in the archive */
	path: string;
	/** its contents */
	data: Uint8Array;
}

/**
 * encodes an archive small enough to hold in memory
 *
 * @param members the archive's members
 * @returns the whole archive in memory, and its layout
 */
export const encodeMembers = (
	members: readonly ArchiveMember[],
): { archive: Uint8Array; plan: ArchivePlan<ArchiveMember & { size: number; crc32: number }> } => {
	const plan = planArchive(
		members.map(({ path, data }) => ({ path, size: data.length, crc32: crc32(data), data })),
	);
	const archive = new Uint8Array(plan.size);
	archive.set(plan.head, 0);
	for (const segment of plan.segments) {
		archive.set(segment.source.data, segment.position);
	}
	return { archive, plan };
};
