/* oxlint-disable no-await-in-loop -- bounded prefab traversal and conversion */
import { UnityClass } from '@endfield/formats/unity/serialized-file';
import type { TypeTreeObject } from '@endfield/formats/unity/type-tree';
import { booleanField, numberField, objectField } from '@endfield/formats/unity/values';
import { loadTexture } from '@endfield/install/assets/asset-decode';
import { RENDER_PIPELINE_QUAD_PATH } from '@endfield/install/assets/builtin-resources';
import type { Context } from '@endfield/install/context';
import { CurveMode, ParticleAlignment, ParticleRenderMode } from '@endfield/noclip-format/particles';
import type { PhotoEffect, PhotoNoise } from '@endfield/noclip-format/photo-filters';

import { isConstantCurve, readMinMaxCurve, SimulationSpace } from '../../../game/effects/particle-system.ts';
import { loadMaterial } from '../../../game/materials/material-load.ts';
import { readPrefabRenderers } from '../../../game/prefabs/prefab.ts';
import { convertTexture } from '../../../pipeline/compile/textures.ts';

/**
 * @param system source system with an enabled NoiseModule
 * @returns the position noise parameters, or null for unsupported authoring
 */
export const readPhotoNoise = (system: TypeTreeObject): PhotoNoise | null => {
	const module = objectField(system, 'NoiseModule');
	const curve = (name: string) => readMinMaxCurve(objectField(module, name));
	const constant = (name: string, value: number) => {
		const setting = curve(name);
		return setting.mode === CurveMode.Constant && setting.scalar === value;
	};
	if (
		numberField(system, 'moveWithTransform') !== SimulationSpace.World ||
		!booleanField(system, 'autoRandomSeed') ||
		numberField(module, 'octaves') !== 1 ||
		numberField(module, 'quality') !== 2 ||
		booleanField(module, 'separateAxes') ||
		booleanField(module, 'remapEnabled') ||
		!constant('positionAmount', 1) ||
		!constant('rotationAmount', 0) ||
		!constant('sizeAmount', 0)
	) {
		return null;
	}
	const strength = curve('strength');
	const scroll = curve('scrollSpeed');
	const frequency = numberField(module, 'frequency');
	if (!isConstantCurve(strength) || scroll.mode !== CurveMode.Constant || frequency < 0) {
		return null;
	}
	return {
		frequency,
		damping: booleanField(module, 'damping'),
		scrollSpeed: scroll.scalar,
		strength: [strength.mode === CurveMode.Constant ? strength.scalar : strength.min, strength.scalar],
	};
};

/**
 * @param context the source install
 * @param id effect prefab id from the snapshot table
 * @returns supported additive billboard emitters and explicit unsupported parts
 * @throws {Error} for missing assets or malformed prefab data
 */
export const loadPhotoEffects = async (
	context: Context,
	id: string,
): Promise<{ effects: PhotoEffect[]; unsupported: string[] }> => {
	const resolver = await context.resolver();
	const path = `Assets/Beyond/DynamicAssets/Gameplay/Effects/Prefabs/${id}.prefab`;
	const hashes = await context.world.hashesOf(path);
	if (hashes.length !== 1) {
		throw new Error(`${id}: expected one effect prefab hash`);
	}
	const root = await resolver.findUnique({ hash: hashes[0], path }, UnityClass.GameObject);
	const [quadHash] = await context.world.hashesOf(RENDER_PIPELINE_QUAD_PATH);
	if (quadHash === undefined) {
		throw new Error(`${id}: missing particle quad`);
	}
	const quad = await resolver.findUnique(
		{ hash: quadHash, path: RENDER_PIPELINE_QUAD_PATH },
		UnityClass.Mesh,
	);
	const effects: PhotoEffect[] = [];
	const unsupported: string[] = [];
	for (const draw of await readPrefabRenderers(resolver, root, {
		viewPose: null,
		particleQuad: quad,
		decalCube: null,
		locked: false,
		effectLod: 'camera',
		includeParticleSource: true,
	})) {
		const particles = draw.particles;
		if (
			particles === null ||
			particles.renderMode !== ParticleRenderMode.Billboard ||
			particles.alignment !== ParticleAlignment.View ||
			particles.motion.kind !== 'free' ||
			particles.motion.gravityModifier.mode !== CurveMode.Constant ||
			particles.motion.gravityModifier.scalar !== 0 ||
			particles.motion.velocity !== null ||
			particles.motion.clamp !== null ||
			particles.motion.forces !== null ||
			particles.customData !== null ||
			particles.ringBuffer !== null ||
			particles.trail !== null ||
			particles.emitterMotion !== null ||
			particles.subEmitter != null ||
			particles.flip?.some((chance) => chance !== 0) ||
			particles.bursts.length !== 0 ||
			particles.pivot.some((v) => v !== 0) ||
			particles.startRotation.slice(0, 2).some((v) => v.mode !== CurveMode.Constant || v.scalar !== 0) ||
			(particles.rotationOverLifetime !== null &&
				particles.rotationOverLifetime
					.slice(0, 2)
					.some((v) => v.mode !== CurveMode.Constant || v.scalar !== 0)) ||
			draw.materials.length !== 1 ||
			draw.materials[0] === null
		) {
			unsupported.push(`${draw.name}: unsupported camera emitter`);
			continue;
		}
		const material = await loadMaterial(resolver, draw.materials[0]);
		const { record, shader, textures } = material;
		const main = textures['_MainTex']?.ref;
		if (
			shader.name !== 'HGRP/Effect/VFXBaseV2' ||
			record.keywords.length !== 0 ||
			!main ||
			record.floats['_BlendMode'] !== 1 ||
			record.floats['_UseMainTexAsAlpha'] !== 0 ||
			record.floats['_UseFresnel'] !== 0 ||
			record.floats['_ExpIntensity'] !== 0 ||
			Object.entries(textures).some(([key, slot]) => key !== '_MainTex' && slot.ref !== null)
		) {
			unsupported.push(`${draw.name}: unsupported camera material`);
			continue;
		}
		const slot = record.textures['_MainTex'];
		if (slot.scale.some((v) => v !== 1) || slot.offset.some((v) => v !== 0)) {
			unsupported.push(`${draw.name}: particle texture transform`);
			continue;
		}
		const texture = await loadTexture(resolver, main);
		const converted = convertTexture(texture).entry;
		if (
			texture.kind !== '2d' ||
			(converted.format !== 'bc7-rgba-unorm' && converted.format !== 'bc7-rgba-unorm-srgb')
		) {
			unsupported.push(`${draw.name}: unsupported particle texture`);
			continue;
		}
		if (converted.sampler.mipBias !== 0) {
			unsupported.push(`${draw.name}: particle mip bias`);
			continue;
		}
		const tint = record.colors['_TintColor'] ?? [1, 1, 1, 1];
		const intensity = record.floats['_TintColorIntensity'] ?? 1;
		let noise: PhotoNoise | null = null;
		for (const module of draw.droppedModules ?? []) {
			if (module === 'NoiseModule' && draw.particleSource) {
				noise = readPhotoNoise(await resolver.read(draw.particleSource));
				if (noise) {
					continue;
				}
			}
			unsupported.push(`${draw.name}: unsupported ${module}`);
		}
		effects.push({
			name: draw.name,
			matrix: Array.from(draw.matrix),
			particles,
			...(noise && { noise }),
			tint: [
				tint[0] * intensity,
				tint[1] * intensity,
				tint[2] * intensity,
				tint[3] * (record.floats['_TintColorAlpha'] ?? 1),
			],
			ignorePostExposure: record.floats['_IgnorePostExposure'] !== 0,
			texture: {
				width: texture.width,
				height: texture.height,
				format: converted.format,
				sampler: converted.sampler,
				levels: texture.levels.map((level) => Buffer.from(level).toString('base64')),
			},
		});
	}
	return { effects, unsupported };
};
