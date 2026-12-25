import type { VignetteSettings } from '@endfield/noclip-format/environment';
import type { PhotoFilter } from '@endfield/noclip-format/photo-filters';

import type { EnvironmentInput, PostInput } from './profile-input.ts';
/** default vignette values for fields omitted by an override */
export const VIGNETTE_DEFAULT: VignetteSettings = {
	mode: 0,
	color: [0, 0, 0, 1],
	center: [0.5, 0.5],
	intensity: 0,
	smoothness: 0.2,
	roundness: 1,
	rounded: false,
	blink: false,
	opacity: 1,
};

/** default bloom values for fields omitted by an override */
export const BLOOM_DEFAULT: NonNullable<PostInput['bloom']> = {
	resolutionHighQuality: 2,
	thresholdHighQuality: 1,
	intensityHighQuality: 0,
	scatterHighQuality: 0.5,
	tint: [1, 1, 1, 1],
	blendMode: 2,
};

/**
 * @param profile the scene environment after spatial blending
 * @param filter selected photo look, or null to restore the scene
 * @returns a copy with only the authored photo overrides, leaving spatial lighting alone
 */
export const photoProfile = (profile: EnvironmentInput, filter: PhotoFilter | null): EnvironmentInput => {
	if (filter === null) {
		return profile;
	}
	const post = profile.post ?? {
		bloom: null,
		ambientOcclusion: null,
		vignette: null,
		screenSpaceReflection: null,
	};
	return {
		...profile,
		colorGrading: filter.grading ?? profile.colorGrading,
		post:
			filter.vignette === null && filter.bloom == null
				? profile.post
				: {
						...post,
						vignette:
							filter.vignette === null
								? post.vignette
								: { ...VIGNETTE_DEFAULT, ...post.vignette, ...filter.vignette },
						bloom: filter.bloom == null ? post.bloom : { ...BLOOM_DEFAULT, ...post.bloom, ...filter.bloom },
					},
	};
};
