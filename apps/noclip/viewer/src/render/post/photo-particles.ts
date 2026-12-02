import type { PhotoEffect, PhotoFilter } from '@endfield/noclip-format/photo-filters';
import { TEXTURE_FORMATS, textureLevelLayout } from '@endfield/noclip-format/textures';
import type { Vec3 } from '@endfield/noclip-format/values';

import type { TgpuBindGroup, TgpuRoot, TgpuRenderPipeline } from 'typegpu';

import type { AsyncPipeline, PipelineCache } from '../../gfx/pipeline-cache.ts';
import { times3Columns } from '../../math/mat3.ts';
import { dot } from '../../math/vec3.ts';
import { NoiseField } from '../../particles/noise.ts';
import { hashText } from '../../particles/random.ts';
import { screenRatio, type ParticleView } from '../../particles/row-geometry.ts';
import {
	MAX_PARTICLES,
	ParticleFloat,
	PARTICLE_FLOATS,
	ParticleSimulation,
} from '../../particles/simulation.ts';
import type { Camera } from '../../scene/camera.ts';
import { HDR_FORMAT } from '../core/render-targets.ts';

import { particleLayout, vsPhotoParticle, fsPhotoParticle } from './photo-particle-shader.ts';
const ROW_FLOATS = 16;

interface Anchor {
	position: Vec3;
	right: Vec3;
	up: Vec3;
	forward: Vec3;
	start: number;
}

interface Emitter {
	effect: PhotoEffect;
	simulation: ParticleSimulation;
	texture: GPUTexture;
	buffer: GPUBuffer;
	sampler: GPUSampler;
	group: TgpuBindGroup | null;
	depth: GPUTextureView | null;
}

/** additive photo emitters anchored at the camera's pose on their first selection */
export class PhotoParticles {
	#device: GPUDevice;
	#pipeline: AsyncPipeline<TgpuRenderPipeline>;
	#root: TgpuRoot;
	#emitters: Emitter[] = [];
	#anchors = new WeakMap<PhotoFilter, Anchor>();
	#anchor: Anchor | null = null;
	#scratch = new Float32Array(MAX_PARTICLES * PARTICLE_FLOATS);
	#rows = new Float32Array(MAX_PARTICLES * ROW_FLOATS);

	/**
	 * @param root the renderer's device
	 * @param pipelines compiles the billboard pass on first selection
	 */
	constructor(root: TgpuRoot, pipelines: PipelineCache) {
		this.#device = root.device;
		this.#root = root;
		const add: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'add' };
		this.#pipeline = pipelines.prepareTgpuRender('photo particles', () =>
			root.createRenderPipeline({
				vertex: vsPhotoParticle,
				fragment: fsPhotoParticle,
				targets: {
					format: HDR_FORMAT,
					blend: { color: add, alpha: add },
					writeMask: GPUColorWrite.RED | GPUColorWrite.GREEN | GPUColorWrite.BLUE,
				},
				primitive: { topology: 'triangle-strip' },
			}),
		);
	}

	/** @returns whether the selected photo look needs animation frames */
	get active(): boolean {
		return this.#emitters.length > 0;
	}

	/**
	 * @param filter selected look, or null to release its GPU resources
	 * @param camera the spawn pose; selecting an existing look resumes its original anchor and clock
	 * @param time the viewer's rendered-frame animation clock, in seconds
	 */
	set(filter: PhotoFilter | null, camera: Camera, time: number): void {
		const effects = filter?.effects ?? [];
		this.#release();
		if (filter === null || effects.length === 0) {
			this.#anchor = null;
			return;
		}
		let anchor = this.#anchors.get(filter);
		if (!anchor) {
			anchor = {
				position: [...camera.position],
				right: camera.right(),
				up: camera.up(),
				forward: camera.forward(),
				start: time,
			};
			this.#anchors.set(filter, anchor);
		}
		this.#anchor = anchor;
		for (const effect of effects) {
			const source = effect.texture;
			const block = TEXTURE_FORMATS[source.format];
			const texture = this.#device.createTexture({
				size: [source.width, source.height],
				format: source.format,
				mipLevelCount: source.levels.length,
				usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
			});
			for (const [level, data] of source.levels.entries()) {
				const layout = textureLevelLayout({ ...source, kind: '2d', depthOrArrayLayers: 1 }, level);
				// BC tail mips copy a full block even when their logical size is one or two texels.
				this.#device.queue.writeTexture({ texture, mipLevel: level }, Uint8Array.fromBase64(data), layout, [
					(layout.bytesPerRow / block.blockBytes) * block.blockWidth,
					layout.rowsPerImage * block.blockHeight,
				]);
			}
			const seed = hashText(`${filter.id}/${effect.name}`);
			let noise: NoiseField | null = null;
			if (effect.noise) {
				// The game samples the field in world space even though the shared simulation emits local rows.
				const cameraAxes = [anchor.right, anchor.up, anchor.forward];
				const m = effect.matrix;
				const x = times3Columns(cameraAxes, m.slice(0, 3));
				const y = times3Columns(cameraAxes, m.slice(4, 7));
				const z = times3Columns(cameraAxes, m.slice(8, 11));
				const offset = times3Columns(cameraAxes, m.slice(12, 15));
				noise = new NoiseField(
					effect.noise,
					seed,
					[x[0], y[0], z[0], x[1], y[1], z[1], x[2], y[2], z[2]],
					[anchor.position[0] + offset[0], anchor.position[1] + offset[1], anchor.position[2] + offset[2]],
				);
			}
			this.#emitters.push({
				effect,
				simulation: new ParticleSimulation(effect.particles, seed, noise),
				texture,
				buffer: this.#device.createBuffer({
					size: this.#rows.byteLength,
					usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
				}),
				sampler: this.#device.createSampler(source.sampler),
				group: null,
				depth: null,
			});
		}
	}

	/**
	 * @param encoder current frame encoder
	 * @param input HDR target, opaque depth and current camera/exposure
	 */
	encode(
		encoder: GPUCommandEncoder,
		input: {
			target: GPUTextureView;
			depth: GPUTextureView;
			camera: Camera;
			time: number;
			aspect: number;
			exposure: number;
		},
	): void {
		const anchor = this.#anchor;
		const pipeline = this.#pipeline.get();
		if (!pipeline || !anchor || !this.active) {
			return;
		}
		const { camera } = input;
		const right = camera.right(),
			up = camera.up(),
			forward = camera.forward();
		const f = 1 / Math.tan(camera.fovY / 2);
		// positions below are camera-relative, so the screen-size helper uses a matching origin.
		const view: ParticleView = {
			time: input.time,
			eye: [0, 0, 0],
			right,
			up,
			forward,
			widthPerDepth: (2 * input.aspect) / f,
		};
		const sizes: Vec3 = [0, 0, 0];
		const elapsed = input.time - anchor.start;
		for (const emitter of this.#emitters) {
			const { effect, simulation } = emitter;
			const m = effect.matrix;
			const local: Vec3 = [0, 0, 0];
			const relative: Vec3 = [0, 0, 0];
			const scale = effect.particles.sizedByScale ? Math.hypot(m[0], m[1], m[2]) : 1;
			const exposure = effect.ignorePostExposure ? 1 / Math.max(input.exposure, 1e-6) : 1;
			const tiles = effect.particles.textureSheet?.tiles ?? [1, 1];
			const count = simulation.evaluate(
				elapsed * effect.particles.simulationSpeed,
				[0, -1, 0],
				(v) => v,
				this.#scratch,
			);
			let visible = 0;
			for (let i = 0; i < count; i++) {
				const at = i * PARTICLE_FLOATS;
				const p = this.#scratch;
				for (let axis = 0; axis < 3; axis++) {
					local[axis] = m[12 + axis] + m[axis] * p[at] + m[4 + axis] * p[at + 1] + m[8 + axis] * p[at + 2];
				}
				for (let axis = 0; axis < 3; axis++) {
					relative[axis] =
						anchor.position[axis] -
						camera.position[axis] +
						anchor.right[axis] * local[0] +
						anchor.up[axis] * local[1] +
						anchor.forward[axis] * local[2];
				}
				const depth = dot(relative, forward);
				if (depth < camera.near) {
					continue;
				}
				const row = visible++ * ROW_FLOATS;
				this.#rows.set(
					[(f / input.aspect) * dot(relative, right), f * dot(relative, up), camera.near, depth],
					row,
				);
				const qx = p[at + ParticleFloat.rotation],
					qy = p[at + ParticleFloat.rotation + 1],
					qz = p[at + ParticleFloat.rotation + 2],
					qw = p[at + ParticleFloat.rotation + 3];
				const roll = Math.atan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz));
				sizes[0] = p[at + ParticleFloat.size] * scale;
				sizes[1] = p[at + ParticleFloat.size + 1] * scale;
				const limits = effect.particles.screenSize;
				const ratio = limits === null ? 1 : screenRatio(sizes, limits, view, relative);
				const x = (sizes[0] * ratio) / 2;
				const y = (sizes[1] * ratio) / 2;
				const c = Math.cos(roll),
					s = Math.sin(roll);
				this.#rows.set(
					[(f / input.aspect) * x * c, f * x * s, -(f / input.aspect) * y * s, f * y * c],
					row + 4,
				);
				this.#rows.set(
					[
						p[at + ParticleFloat.color] * effect.tint[0] * exposure,
						p[at + ParticleFloat.color + 1] * effect.tint[1] * exposure,
						p[at + ParticleFloat.color + 2] * effect.tint[2] * exposure,
						p[at + ParticleFloat.color + 3] * effect.tint[3],
					],
					row + 8,
				);
				const tile = p[at + ParticleFloat.tile];
				this.#rows.set(
					[
						(tile % tiles[0]) / tiles[0],
						1 - (Math.floor(tile / tiles[0]) + 1) / tiles[1],
						1 / tiles[0],
						1 / tiles[1],
					],
					row + 12,
				);
			}
			if (visible === 0) {
				continue;
			}
			this.#device.queue.writeBuffer(emitter.buffer, 0, this.#rows, 0, visible * ROW_FLOATS);
			if (emitter.depth !== input.depth || emitter.group === null) {
				emitter.group = this.#root.createBindGroup(particleLayout, {
					particles: emitter.buffer,
					image: emitter.texture.createView(),
					bilinear: emitter.sampler,
					depth: input.depth,
				});
				emitter.depth = input.depth;
			}
			const pass = encoder.beginRenderPass({
				label: 'photo particles',
				colorAttachments: [{ view: input.target, loadOp: 'load', storeOp: 'store' }],
			});
			pipeline.with(emitter.group).with(pass).draw(4, visible);
			pass.end();
		}
	}

	#release(): void {
		for (const emitter of this.#emitters) {
			emitter.texture.destroy();
			emitter.buffer.destroy();
		}
		this.#emitters = [];
	}

	/** frees selected emitter resources */
	destroy(): void {
		this.#release();
	}
}
