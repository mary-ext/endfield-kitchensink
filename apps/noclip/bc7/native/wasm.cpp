// the module's exports, described by `CodecExports` in `src/codec.ts`. memory is a bump arena: the caller
// allocates a call's input and output, makes the call, and resets
#include "blob.h"

#define EXPORT(name) extern "C" __attribute__((export_name(#name)))

typedef unsigned long usize;

extern u8 __heap_base;
static usize top = 0;
/** where `reset` returns to: the end of the profiles */
static usize kept = 0;
static const Profile *profiles;
static int profileCount;

/** @returns 64-byte aligned memory, or null when it can't grow */
EXPORT(alloc) u8 *alloc(usize bytes) {
	const usize at = ((top ? top : (usize)&__heap_base) + 63) & ~63ul;
	const usize end = at + bytes;
	const usize size = (usize)__builtin_wasm_memory_size(0) << 16;
	if (end < at) {
		return nullptr;
	}
	if (end > size && __builtin_wasm_memory_grow(0, (end - size + 65535) >> 16) == (usize)-1) {
		return nullptr;
	}
	top = end;
	return (u8 *)at;
}

/** adopts trained profiles, which `alloc` placed first */
EXPORT(profiles) void adoptProfiles(const u8 *data, usize bytes) {
	initLookups();
	profiles = (const Profile *)data;
	profileCount = (int)(bytes / sizeof(Profile));
	kept = top;
}

EXPORT(reset) void reset() { top = kept; }

/** @returns the bytes written to `out`, or 0 for a malformed blob or without memory */
EXPORT(decode) u32 decode(const u8 *blob, u32 length, u8 *out, u32 room) {
	if (length < kLeastBlob) {
		return 0;
	}
	Header header;
	COPY(&header, blob, sizeof header);
	Tables *tables = (Tables *)alloc(sizeof(Tables));
	Edge *above = (Edge *)alloc(sizeof(Edge) * edgesFor(header.width));
	if (!tables || !above) {
		return 0;
	}
	return decodeBlob(blob, length, out, room, profiles, profileCount, *tables, above);
}

/** @returns the blob's length at `out`, or 0 without memory or when `bytes` isn't what the shape takes */
EXPORT(encode) u32 encode(
	const u8 *blocks, u32 bytes, int width, int height, int layers, int levels, u8 *out, u32 room) {
	const Header header{(u16)width, (u16)height, (u16)layers, (u8)levels, 0, 0};
	// the queue takes 16 times the blocks' bytes, which from 256 MB on is more than an address reaches
	if (levels > kMostLevels || bytes >= 1u << 28 || bytesOf(header) != bytes) {
		return 0;
	}
	Tables *tables = (Tables *)alloc(sizeof(Tables));
	Edge *above = (Edge *)alloc(sizeof(Edge) * edgesFor(width));
	u32 *counts = (u32 *)alloc(2 * kCountBytes);
	u32 *queue = (u32 *)alloc(bytes / 16 * kOperationsPerBlock * sizeof(u32));
	if (!tables || !above || !counts || !queue) {
		return 0;
	}
	return encodeBlob(blocks, header, profiles, profileCount, *tables, above, counts, queue, out, room);
}
