/**
 * the wasm BC7 recoder (`BlobCodec.Bc7`): it re-encodes a texture piece's blocks with distributions predicted
 * from their neighbours, and restores them bit for bit. no Node or DOM API; callers supply the bytes of
 * `codec.wasm` and of the decompressed `profiles.bin.zst`
 *
 * @module
 */

/** a piece's images, in `writeTexture` order: levels largest first, each level's layers in turn */
export interface Bc7Shape {
	/** texels of the first level; later ones halve, down to 1 */
	width: number;
	height: number;
	/** array layers × cube faces */
	layers: number;
	levels: number;
}

interface CodecExports {
	memory: WebAssembly.Memory;
	/** takes memory that lasts until `reset`; 0 when it can't grow */
	alloc(bytes: number): number;
	/** adopts allocated bytes as the trained tables, and keeps everything allocated so far across resets */
	profiles(pointer: number, bytes: number): void;
	reset(): void;
	/** @returns the encoded length, or 0 when memory runs out or the shape doesn't take `length` bytes */
	encode(
		source: number,
		length: number,
		width: number,
		height: number,
		layers: number,
		levels: number,
		target: number,
		room: number,
	): number;
	/** @returns the decoded length, or 0 for a malformed blob */
	decode(source: number, length: number, target: number, room: number): number;
}

/** room past the raw size for the header, refitted tables and incompressible blocks */
const encodeRoom = (length: number): number => length + (length >> 3) + 16_384;

/** a codec instance; it isn't reentrant, so each thread makes its own */
export class Bc7Codec {
	readonly #wasm: CodecExports;

	private constructor(wasm: CodecExports) {
		this.#wasm = wasm;
	}

	/**
	 * @param wasm the bytes of `codec.wasm`
	 * @param profiles the trained tables: `profiles.bin.zst`, decompressed
	 * @returns a ready codec
	 */
	static async create(wasm: BufferSource, profiles: Uint8Array): Promise<Bc7Codec> {
		const { instance } = await WebAssembly.instantiate(wasm);
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the module's exports, declared above
		const exports = instance.exports as unknown as CodecExports;
		const pointer = exports.alloc(profiles.length);
		new Uint8Array(exports.memory.buffer).set(profiles, pointer);
		exports.profiles(pointer, profiles.length);
		return new Bc7Codec(exports);
	}

	/**
	 * @param blocks a piece's BC7 blocks
	 * @param shape its images; their blocks must add up to `blocks`
	 * @returns the encoded piece, or `null` if it needs more memory than wasm has or `shape` doesn't match
	 */
	encode(blocks: Uint8Array, shape: Bc7Shape): Uint8Array<ArrayBuffer> | null {
		const wasm = this.#wasm;
		wasm.reset();
		const source = wasm.alloc(blocks.length);
		const room = encodeRoom(blocks.length);
		const target = wasm.alloc(room);
		if (source === 0 || target === 0) {
			return null;
		}
		new Uint8Array(wasm.memory.buffer).set(blocks, source);
		const { width, height, layers, levels } = shape;
		const length = wasm.encode(source, blocks.length, width, height, layers, levels, target, room);
		// the memory may have grown, which detaches earlier views
		return length === 0 ? null : new Uint8Array(wasm.memory.buffer).slice(target, target + length);
	}

	/**
	 * @param encoded a piece from {@link encode}
	 * @param rawLength its blocks' byte length
	 * @returns the blocks, in a buffer of their own
	 * @throws {Error} if the bytes don't decode to `rawLength` bytes
	 */
	decode(encoded: Uint8Array, rawLength: number): Uint8Array<ArrayBuffer> {
		const wasm = this.#wasm;
		wasm.reset();
		const source = wasm.alloc(encoded.length);
		const target = wasm.alloc(rawLength);
		if (source === 0 || target === 0) {
			throw new Error(`no memory to decode a BC7 piece of ${rawLength} bytes`);
		}
		new Uint8Array(wasm.memory.buffer).set(encoded, source);
		const length = wasm.decode(source, encoded.length, target, rawLength);
		if (length !== rawLength) {
			throw new Error(`BC7 piece decoded to ${length} bytes, expected ${rawLength}`);
		}
		return new Uint8Array(wasm.memory.buffer).slice(target, target + length);
	}
}
