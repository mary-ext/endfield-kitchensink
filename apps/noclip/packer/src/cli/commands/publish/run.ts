import { join, resolve } from 'node:path';

import { listPackages, outRootOf } from '../../../pipeline/output-dir.ts';
import { publishPackages, type PublishReport } from '../../../pipeline/publish.ts';

import type { PublishArgs } from './parser.ts';

/**
 * runs `endfield-noclip publish`
 *
 * @param args parsed CLI arguments
 */
export const runPublish = async (args: PublishArgs): Promise<void> => {
	const root = outRootOf(args.dir);
	const known = await listPackages(root);
	if (known.length === 0) {
		throw new Error(`no packed packages found in ${root}`);
	}
	// shells complete a directory's name with a slash
	const asked = args.packages.map((name) => name.replace(/[/\\]+$/, ''));
	const unknown = asked.filter((name) => !known.includes(name));
	if (unknown.length > 0) {
		throw new Error(`no package named ${unknown.join(', ')} in ${root}; it has ${known.join(', ')}`);
	}
	const names = asked.length > 0 ? [...new Set(asked)] : known;
	const report = await publishPackages(
		resolve(args.target),
		names.map((name) => ({ name, dir: join(root, name) })),
		{ rebuild: args.rebuild },
	);
	console.log(args.json ? JSON.stringify(report, null, '\t') : formatReport(report));
};

const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(2)} GB`;

const formatReport = ({
	outDir,
	packages,
	sourceBytes,
	totalBytes,
	added,
	removedFiles,
}: PublishReport): string =>
	[
		`published ${packages.length} packages to ${outDir}: ${gb(totalBytes)}, ${gb(sourceBytes)} as separate packages`,
		`${added.files} files (${gb(added.bytes)}) added, ${removedFiles} removed since the last publish`,
	].join('\n');
