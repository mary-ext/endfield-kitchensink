// integer and vector types over clang's vector extensions, with the few operations they lack for wasm and x86.
// a decode must give the same bits everywhere, so floats are used only where every step is exact IEEE
// arithmetic (built with -ffp-contract=off)
#pragma once

typedef unsigned char u8;
typedef unsigned short u16;
typedef unsigned int u32;
typedef unsigned long long u64;
typedef short i16;
typedef int i32;

typedef u8 u8x8 __attribute__((vector_size(8)));
typedef u8 u8x16 __attribute__((vector_size(16)));
typedef i16 i16x8 __attribute__((vector_size(16)));
typedef i32 i32x4 __attribute__((vector_size(16)));
typedef float f32x4 __attribute__((vector_size(16)));

#define INLINE static inline __attribute__((always_inline))
#define INLINE_METHOD inline __attribute__((always_inline))
#define COPY(target, source, bytes) __builtin_memcpy(target, source, bytes)
#define SHUFFLE __builtin_shufflevector
#define CONVERT __builtin_convertvector

#ifdef __wasm_simd128__
#include <wasm_simd128.h>

/** one bit per lane whose comparison held */
INLINE u32 laneMask(i16x8 v) { return wasm_i16x8_bitmask((v128_t)v); }
/** sums of adjacent products */
INLINE i32x4 dotPairs(i16x8 a, i16x8 b) { return (i32x4)wasm_i32x4_dot_i16x8((v128_t)a, (v128_t)b); }
INLINE f32x4 minF(f32x4 a, f32x4 b) { return (f32x4)wasm_f32x4_pmin((v128_t)a, (v128_t)b); }
INLINE f32x4 maxF(f32x4 a, f32x4 b) { return (f32x4)wasm_f32x4_pmax((v128_t)a, (v128_t)b); }
INLINE i32x4 truncate(f32x4 a) { return (i32x4)wasm_i32x4_trunc_sat_f32x4((v128_t)a); }
INLINE u8x16 minU8(u8x16 a, u8x16 b) { return (u8x16)wasm_u8x16_min((v128_t)a, (v128_t)b); }
INLINE u8x16 maxU8(u8x16 a, u8x16 b) { return (u8x16)wasm_u8x16_max((v128_t)a, (v128_t)b); }
INLINE i16x8 shuffleBytes(i16x8 a, const u8 *order) {
	return (i16x8)wasm_i8x16_swizzle((v128_t)a, wasm_v128_load(order));
}
/** the high halves of unsigned products */
INLINE i16x8 mulHighU16(i16x8 a, i16x8 b) {
	const v128_t low = wasm_u32x4_extmul_low_u16x8((v128_t)a, (v128_t)b);
	const v128_t high = wasm_u32x4_extmul_high_u16x8((v128_t)a, (v128_t)b);
	return (i16x8)wasm_i8x16_shuffle(low, high, 2, 3, 6, 7, 10, 11, 14, 15, 18, 19, 22, 23, 26, 27, 30, 31);
}
/** lanes saturated to bytes */
INLINE u8x8 narrow(i16x8 a) {
	const u8x16 bytes = (u8x16)wasm_u8x16_narrow_i16x8((v128_t)a, (v128_t)a);
	return SHUFFLE(bytes, bytes, 0, 1, 2, 3, 4, 5, 6, 7);
}
#else
#include <immintrin.h>

INLINE u32 laneMask(i16x8 v) { return _mm_movemask_epi8(_mm_packs_epi16((__m128i)v, _mm_setzero_si128())); }
INLINE i32x4 dotPairs(i16x8 a, i16x8 b) { return (i32x4)_mm_madd_epi16((__m128i)a, (__m128i)b); }
INLINE f32x4 minF(f32x4 a, f32x4 b) { return _mm_min_ps(a, b); }
INLINE f32x4 maxF(f32x4 a, f32x4 b) { return _mm_max_ps(a, b); }
INLINE i32x4 truncate(f32x4 a) { return (i32x4)_mm_cvttps_epi32(a); }
INLINE u8x16 minU8(u8x16 a, u8x16 b) { return (u8x16)_mm_min_epu8((__m128i)a, (__m128i)b); }
INLINE u8x16 maxU8(u8x16 a, u8x16 b) { return (u8x16)_mm_max_epu8((__m128i)a, (__m128i)b); }
INLINE i16x8 shuffleBytes(i16x8 a, const u8 *order) {
	return (i16x8)_mm_shuffle_epi8((__m128i)a, _mm_load_si128((const __m128i *)order));
}
INLINE i16x8 mulHighU16(i16x8 a, i16x8 b) { return (i16x8)_mm_mulhi_epu16((__m128i)a, (__m128i)b); }
INLINE u8x8 narrow(i16x8 a) {
	const u8x16 bytes = (u8x16)_mm_packus_epi16((__m128i)a, (__m128i)a);
	return SHUFFLE(bytes, bytes, 0, 1, 2, 3, 4, 5, 6, 7);
}
#endif

INLINE i16x8 load16(const void *from) {
	i16x8 v;
	COPY(&v, from, 16);
	return v;
}
INLINE i16x8 splat(int x) {
	const i16 s = (i16)x;
	return i16x8{s, s, s, s, s, s, s, s};
}
INLINE f32x4 splatF(float x) { return f32x4{x, x, x, x}; }
INLINE i16x8 widenLow(u8x16 v) { return CONVERT(SHUFFLE(v, v, 0, 1, 2, 3, 4, 5, 6, 7), i16x8); }
INLINE i16x8 widenHigh(u8x16 v) { return CONVERT(SHUFFLE(v, v, 8, 9, 10, 11, 12, 13, 14, 15), i16x8); }
INLINE i32 sum(i32x4 v) {
	v = v + SHUFFLE(v, v, 2, 3, 0, 1);
	return v[0] + v[1];
}
INLINE int clamp(int x, int low, int high) {
	x = x < low ? low : x;
	return x > high ? high : x;
}
