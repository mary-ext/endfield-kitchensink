import tgpu, { d, std } from 'typegpu';

const Particle = d.struct({ clip: d.vec4f, axes: d.vec4f, color: d.vec4f, uv: d.vec4f });

/** projected billboards, their atlas and the scene's reversed-Z depth */
export const particleLayout = tgpu.bindGroupLayout({
	particles: { storage: d.arrayOf(Particle), access: 'readonly', visibility: ['vertex'] },
	image: { texture: d.texture2d(d.f32) },
	bilinear: { sampler: 'filtering' },
	depth: { texture: d.textureDepth2d() },
});

const varyings = { position: d.builtin.position, uv: d.vec2f, color: d.vec4f };

/** expand a projected billboard using its rotated half-axes */
export const vsPhotoParticle = tgpu.vertexFn({
	in: { vertex: d.builtin.vertexIndex, instance: d.builtin.instanceIndex },
	out: varyings,
})(({ vertex, instance }) => {
	'use gpu';
	const p = particleLayout.$.particles[instance];
	const corner = d.vec2f(d.f32(vertex & 1), d.f32(vertex >>> 1));
	const local = std.sub(std.mul(corner, 2), d.vec2f(1));
	const rotated = std.add(std.mul(local.x, p.axes.xy), std.mul(local.y, p.axes.zw));
	return {
		position: std.add(p.clip, d.vec4f(rotated, 0, 0)),
		uv: std.add(p.uv.xy, std.mul(corner, p.uv.zw)),
		color: p.color,
	};
});

/** depth-test and add the textured particle into the HDR scene */
export const fsPhotoParticle = tgpu.fragmentFn({ in: varyings, out: d.vec4f })((input) => {
	'use gpu';
	const sample = std.textureSample(particleLayout.$.image, particleLayout.$.bilinear, input.uv);
	if (input.position.z < std.textureLoad(particleLayout.$.depth, d.vec2i(input.position.xy), 0)) {
		std.discard();
	}
	return d.vec4f(std.mul(std.mul(sample.rgb, input.color.rgb), sample.a * input.color.a), 0);
});
