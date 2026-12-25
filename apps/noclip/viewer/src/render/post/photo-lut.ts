import type { PhotoFilter } from '@endfield/noclip-format/photo-filters';
import { textureLevelLayout } from '@endfield/noclip-format/textures';

import { d, type TgpuBindGroup, type TgpuRoot } from 'typegpu';

import { photoLutLayout } from './tonemap-shader.ts';

type Strip = NonNullable<PhotoFilter['lut']>;

/** GPU resources for one selected display-space colour strip */
export class PhotoLut {
	/** bindings for the specialised tonemap pass */
	readonly group: TgpuBindGroup;
	/** the uploaded strip, reused when only the contribution changes */
	readonly source: Strip;
	#texture: GPUTexture;
	#weight;

	/**
	 * @param root the renderer's device
	 * @param source authored BC7 strip from the validated library
	 */
	constructor(root: TgpuRoot, source: Strip) {
		this.source = source;
		const width = source.size ** 2;
		this.#texture = root.device.createTexture({
			label: 'photography LUT',
			size: [width, source.size],
			format: source.format,
			usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
		});
		const layout = textureLevelLayout(
			{ kind: '2d', format: source.format, width, height: source.size, depthOrArrayLayers: 1 },
			0,
		);
		root.device.queue.writeTexture({ texture: this.#texture }, Uint8Array.fromBase64(source.data), layout, [
			width,
			source.size,
		]);
		this.#weight = root.createUniform(d.f32);
		this.group = root.createBindGroup(photoLutLayout, {
			strip: this.#texture.createView(),
			weight: this.#weight,
		});
	}

	/** @param strength user-selected fraction of the authored contribution */
	setStrength(strength: number): void {
		this.#weight.write(this.source.contribution * strength);
	}

	/** releases the selected strip and its uniform */
	destroy(): void {
		this.#weight.buffer.destroy();
		this.#texture.destroy();
	}
}
