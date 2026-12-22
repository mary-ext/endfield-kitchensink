import { object } from '@optique/core/constructs';
import { message } from '@optique/core/message';
import { multiple, optional } from '@optique/core/modifiers';
import type { InferValue } from '@optique/core/parser';
import { argument, constant, option } from '@optique/core/primitives';
import { string } from '@optique/core/valueparser';

/** parser for `endfield-noclip publish` */
export const publishParser = object({
	command: constant('publish'),
	target: argument(string({ metavar: 'TARGET' }), {
		description: message`directory to write, or to update after an earlier publish`,
	}),
	packages: multiple(
		argument(string({ metavar: 'PACKAGE' }), {
			description: message`packages to include, by directory name (default: every one)`,
		}),
	),
	dir: optional(
		option('--dir', string({ metavar: 'DIR' }), {
			description: message`directory holding the packages (default out/)`,
		}),
	),
	rebuild: option('--rebuild', {
		description: message`regroup everything instead of keeping archives already published`,
	}),
	json: option('--json', { description: message`emit JSON` }),
});

/** parsed arguments of `endfield-noclip publish` */
export type PublishArgs = InferValue<typeof publishParser>;
