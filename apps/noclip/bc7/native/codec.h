// codes the blocks of one image without loss. a block is parsed into its fields, and each field is coded with a
// distribution picked by what its neighbourhood predicts, from tables trained ahead (`Profile`):
//
// - endpoints: a linear predictor over the neighbouring blocks and the channels already coded, then a token for
//   the residual. the token's context is how far off the last value was and how much the channel varies nearby
// - weights: texels are visited along anti-diagonals. the neighbours left, above and across are placed on the
//   block's own endpoint line, and their classes there are the context
//
// symbols are split between two rANS states that share one stream of words, so a CPU can work on both at once.
// one template covers decoding, encoding and gathering statistics, which keeps their contexts identical
#pragma once

#include "partitions.h"
#include "simd.h"

// #region block layout

struct Mode {
	u8 subsets, partitionBits, rotationBits, selectorBits, colorBits, alphaBits;
	/** a p-bit per endpoint, or one shared by a subset's two */
	u8 endpointPBits, sharedPBits;
	/** weight bits of the first and second plane; the second is 0 without one */
	u8 weightBits, secondWeightBits;
};

static constexpr Mode kModes[8] = {
	{3, 4, 0, 0, 4, 0, 1, 0, 3, 0}, {2, 6, 0, 0, 6, 0, 0, 1, 3, 0}, {3, 6, 0, 0, 5, 0, 0, 0, 2, 0},
	{2, 6, 0, 0, 7, 0, 1, 0, 2, 0}, {1, 0, 2, 1, 5, 6, 0, 0, 2, 3}, {1, 0, 2, 0, 7, 8, 0, 0, 2, 2},
	{1, 0, 0, 0, 7, 7, 1, 0, 4, 0}, {2, 6, 0, 0, 5, 5, 1, 0, 2, 0},
};

/** blocks whose first byte is 0: reserved by the format, stored as they are */
static const int kReservedMode = 8;

/** the interpolation weights, in 64ths, by weight bits */
static const u8 kWeights[5][16] = {
	{0},
	{0},
	{0, 21, 43, 64},
	{0, 9, 18, 27, 37, 46, 55, 64},
	{0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64},
};

/** a block's fields; channel 3 of the endpoints is alpha, or the scalar plane before its rotation */
struct Block {
	u8 mode, partition, rotation, selector;
	u8 pBits[6];
	u8 endpoints[3][2][4];
	u8 weights[2][16];
};

/** @returns the texel of a subset whose weight omits its top bit */
INLINE int anchorOf(int subsets, int partition, int subset) {
	if (subset == 0) {
		return 0;
	}
	if (subsets == 2) {
		return kAnchors2[partition];
	}
	return subset == 1 ? kAnchors3Second[partition] : kAnchors3Third[partition];
}

INLINE constexpr int pBitCount(const Mode &mode) {
	return mode.endpointPBits ? mode.subsets * 2 : mode.sharedPBits ? mode.subsets : 0;
}

/** @returns a bit per texel that's its subset's anchor */
INLINE u32 anchorMask(int subsets, int partition) {
	u32 mask = 1;
	for (int subset = 1; subset < subsets; subset++) {
		mask |= 1u << anchorOf(subsets, partition, subset);
	}
	return mask;
}

static void parseBlock(const u8 *data, Block &block) {
	__builtin_memset(&block, 0, sizeof block);
	if (data[0] == 0) {
		block.mode = kReservedMode;
		return;
	}
	u64 low, high;
	COPY(&low, data, 8);
	COPY(&high, data + 8, 8);
	const auto take = [&](int bits) -> u8 {
		if (bits == 0) {
			return 0;
		}
		const u8 value = (u8)(low & ((1u << bits) - 1));
		low = low >> bits | high << (64 - bits);
		high >>= bits;
		return value;
	};
	block.mode = (u8)__builtin_ctz(data[0]);
	take(block.mode + 1);
	const Mode &mode = kModes[block.mode];
	const int subsets = mode.subsets;
	block.partition = take(mode.partitionBits);
	block.rotation = take(mode.rotationBits);
	block.selector = take(mode.selectorBits);
	for (int channel = 0; channel < (mode.alphaBits ? 4 : 3); channel++) {
		for (int subset = 0; subset < subsets; subset++) {
			for (int end = 0; end < 2; end++) {
				block.endpoints[subset][end][channel] = take(channel == 3 ? mode.alphaBits : mode.colorBits);
			}
		}
	}
	for (int i = 0; i < pBitCount(mode); i++) {
		block.pBits[i] = take(1);
	}
	const u32 anchors = anchorMask(subsets, block.partition);
	for (int plane = 0; plane < (mode.secondWeightBits ? 2 : 1); plane++) {
		const int bits = plane ? mode.secondWeightBits : mode.weightBits;
		for (int texel = 0; texel < 16; texel++) {
			block.weights[plane][texel] = take(bits - (anchors >> texel & 1));
		}
	}
}

/**
 * the inverse of `parseBlock`, with a plane's weights given as one word holding texel `t`'s at bit `t * bits`:
 * squeezing out the anchors' top bits, which are always 0, leaves the block's own layout. everything known from
 * the mode is a constant here
 */
template <int M>
INLINE void packMode(const Block &block, const u64 *weights, u8 *data) {
	constexpr Mode mode = kModes[M];
	constexpr int subsets = mode.subsets;
	u64 low = 1u << M;
	u64 high = 0;
	int at = M + 1;
	const auto put = [&](int bits, u64 value) {
		if (at < 64) {
			low |= value << at;
			if (at + bits > 64) {
				high |= value >> (64 - at);
			}
		} else {
			high |= value << (at - 64);
		}
		at += bits;
	};
	if (mode.partitionBits) {
		put(mode.partitionBits, block.partition);
	}
	if (mode.rotationBits) {
		put(mode.rotationBits, block.rotation);
	}
	if (mode.selectorBits) {
		put(mode.selectorBits, block.selector);
	}
#pragma unroll
	for (int channel = 0; channel < (mode.alphaBits ? 4 : 3); channel++) {
		const int bits = channel == 3 ? mode.alphaBits : mode.colorBits;
#pragma unroll
		for (int subset = 0; subset < subsets; subset++) {
			const auto &ends = block.endpoints[subset];
			put(2 * bits, ends[0][channel] | ends[1][channel] << bits);
		}
	}
	constexpr int pBits = pBitCount(mode);
	if (pBits) {
		u32 value = 0;
#pragma unroll
		for (int i = 0; i < pBits; i++) {
			value |= block.pBits[i] << i;
		}
		put(pBits, value);
	}
	int anchors[3] = {0, 0, 0};
	if (subsets > 1) {
		anchors[1] = anchorOf(subsets, block.partition, 1);
	}
	if (subsets > 2) {
		anchors[2] = anchorOf(subsets, block.partition, 2);
		if (anchors[1] > anchors[2]) {
			const int swapped = anchors[1];
			anchors[1] = anchors[2];
			anchors[2] = swapped;
		}
	}
#pragma unroll
	for (int plane = 0; plane < (mode.secondWeightBits ? 2 : 1); plane++) {
		const int bits = plane ? mode.secondWeightBits : mode.weightBits;
		u64 word = weights[plane];
		// from the last anchor down, so earlier positions stay put
#pragma unroll
		for (int i = subsets - 1; i >= 0; i--) {
			const u64 below = (1ull << (anchors[i] * bits + bits - 1)) - 1;
			word = (word & below) | (word >> 1 & ~below);
		}
		put(bits * 16 - subsets, word);
	}
	COPY(data, &low, 8);
	COPY(data + 8, &high, 8);
}

INLINE void packBlock(const Block &block, const u64 *weights, u8 *data) {
	switch (block.mode) {
		case 0: return packMode<0>(block, weights, data);
		case 1: return packMode<1>(block, weights, data);
		case 2: return packMode<2>(block, weights, data);
		case 3: return packMode<3>(block, weights, data);
		case 4: return packMode<4>(block, weights, data);
		case 5: return packMode<5>(block, weights, data);
		case 6: return packMode<6>(block, weights, data);
		default: return packMode<7>(block, weights, data);
	}
}

// #endregion

// #region trained tables

/** kinds of symbols. the first four use the 16-symbol tables, the rest the 8-symbol ones */
enum Kind {
	kMode,
	/** the partition's top four bits, mode 0's only ones */
	kPartitionHigh,
	kToken,
	kWeight4,
	/** the partition's low two bits */
	kPartitionLow,
	/** rotation, and the plane selector above it */
	kRotation,
	/** a pair of p-bits */
	kPBits,
	kWeight3,
	/** two-bit weights of colour and of a scalar plane, whose statistics differ */
	kWeight2Color,
	kWeight2Scalar,
	kKinds,
};

/** the first kind with 8-symbol tables */
static const int kSmallKinds = kPartitionLow;

/** position classes along the endpoint line, for 4-bit weights and for narrower ones */
static const int kLevels4 = 16;
static const int kLevels = 12;

/** classes of an endpoint line's length, and one for the anchor texel */
static const int kSpans = 8;
static const int kAnchorSpan = kSpans;

/** weight contexts per span: the classes of the texels left and above, and the one across at half precision */
INLINE constexpr int spanContexts(int levels) { return levels * levels * (levels / 2); }

static constexpr int kEndpointKinds = 8 * 3 * 2 * 4; // by mode, subset, end and channel

// what one step of each context's leading part spans; the formulas in `codeImage` and `codeEndpoints` use them
/** the modes a neighbour can have, `kReservedMode` included */
static const int kNeighborModes = 9;
/** the rotations a neighbour can have, `kNoRotation` included */
static const int kNeighborRotations = 5;
/** the pairs of p-bits a block can have coded last, `kNoPair` included */
static const int kLastPairs = 5;
static const int kMagnitudes = 8;
static const int kTokenContexts = kMagnitudes * kMagnitudes;

static const int kNoRotation = 4;
static const int kNoPair = 4;

static constexpr int kContexts[kKinds] = {
	kNeighborModes * kNeighborModes,
	8,
	kEndpointKinds * kTokenContexts,
	(kSpans + 1) * spanContexts(kLevels4),
	8 * 16,
	2 * kNeighborRotations * kNeighborRotations,
	8 * kLastPairs,
	(kSpans + 1) * spanContexts(kLevels),
	(kSpans + 1) * spanContexts(kLevels),
	(kSpans + 1) * spanContexts(kLevels),
};
static const int kSymbols[kKinds] = {9, 16, 16, 16, 4, 8, 4, 8, 4, 4};

INLINE constexpr int contextsBefore(int kind) {
	int count = 0;
	for (int i = 0; i < kind; i++) {
		count += kContexts[i];
	}
	return count;
}
static constexpr int kAllContexts = contextsBefore(kKinds);
// a damaged stream can yield all 8 symbols of a small table where a pair of p-bits has 4, and so a context past
// `kPBits`' own, which has to stay within `Profile::tableOf`
static_assert(contextsBefore(kPBits) + 7 * kLastPairs + 7 < kAllContexts);

/** distributions out of 32768: cumulative starts, which a decoder compares all at once, then frequencies */
struct alignas(16) Table16 {
	i16x8 starts[2];
	u16 frequencies[16];
};
struct alignas(16) Table8 {
	i16x8 starts;
	u16 frequencies[8];
};
static const int kTablesPerSize = 256;
struct alignas(16) Tables {
	Table16 large[kTablesPerSize];
	Table8 small[kTablesPerSize];
};

/**
 * an endpoint predictor's inputs: 8 around the block, 8 of the block's earlier channels (the last always 0), 4 of its
 * earlier subsets
 */
static const int kInputs = 20;
/** predictor coefficients are in 8192ths */
static const int kCoefficientBits = 13;

/** everything training decides; `profiles.bin` is an array of these */
struct alignas(16) Profile {
	Tables tables;
	/** how many symbols each table can meet; the large tables come first */
	u8 symbols[2 * kTablesPerSize];
	i16 coefficients[kEndpointKinds][kInputs];
	/** each context's table */
	u8 tableOf[kAllContexts];
	u8 padding[(16 - (kAllContexts & 15)) & 15];
};

// #endregion

// #region entropy coding

struct Decoder {
	static const bool decodes = true, gathers = false;
	const u16 *next;
	const u16 *end;
	u32 states[2];
	const Profile *profile;
	const Tables *tables;
};

/**
 * queues operations, which `flush` codes in reverse. a symbol is `state << 31 | start << 16 | frequency`; raw
 * bits, told apart by their frequency of 0, are `state << 31 | width << 24 | value << 16`
 */
struct Encoder {
	static const bool decodes = false, gathers = false;
	u32 *next;
	const Profile *profile;
	const Tables *tables;
};

/** a state holds 16 to 32 bits; one that drops below takes the next word */
template <int State>
INLINE void refill(Decoder &coder) {
	if (coder.states[State] < 65536) {
		// a damaged stream runs past its end harmlessly, and the caller notices
		const u32 word = coder.next < coder.end ? *coder.next : 0;
		coder.states[State] = coder.states[State] << 16 | word;
		coder.next++;
	}
}

/**
 * codes one symbol; every coder shares this signature, and a decoder ignores `symbol`
 *
 * @returns the symbol
 */
template <int State, int K, class Coder>
INLINE int code(Coder &coder, int context, int symbol) {
	constexpr int base = contextsBefore(K);
	if constexpr (Coder::gathers) {
		coder.symbol(K, context, symbol);
		return symbol;
	} else {
		const int table = coder.profile->tableOf[base + context];
		const i16 *starts;
		const u16 *frequencies;
		if constexpr (K < kSmallKinds) {
			const Table16 &large = coder.tables->large[table];
			starts = (const i16 *)large.starts;
			frequencies = large.frequencies;
			if constexpr (Coder::decodes) {
				const i16x8 value = splat(coder.states[State] & 32767);
				// starts ascend, so the first one past the value follows its symbol
				const u32 past =
					laneMask((i16x8)(large.starts[0] > value)) | laneMask((i16x8)(large.starts[1] > value)) << 8;
				symbol = __builtin_ctz(past | 1 << 16) - 1;
			}
		} else {
			const Table8 &small = coder.tables->small[table];
			starts = (const i16 *)&small.starts;
			frequencies = small.frequencies;
			if constexpr (Coder::decodes) {
				const u32 past = laneMask((i16x8)(small.starts > splat(coder.states[State] & 32767)));
				symbol = __builtin_ctz(past | 1 << 8) - 1;
			}
		}
		if constexpr (Coder::decodes) {
			const u32 state = coder.states[State];
			coder.states[State] = frequencies[symbol] * (state >> 15) + (state & 32767) - starts[symbol];
			refill<State>(coder);
		} else {
			*coder.next++ = (u32)State << 31 | (u32)starts[symbol] << 16 | frequencies[symbol];
		}
		return symbol;
	}
}

/** codes up to 8 bits as they are */
template <int State, class Coder>
INLINE int codeRaw(Coder &coder, int width, int value) {
	if constexpr (Coder::gathers) {
		coder.raw(width);
	} else if constexpr (Coder::decodes) {
		value = coder.states[State] & ((1 << width) - 1);
		coder.states[State] >>= width;
		refill<State>(coder);
	} else {
		*coder.next++ = (u32)State << 31 | (u32)width << 24 | (u32)value << 16;
	}
	return value;
}

/** both states start (and a sound stream ends) here */
static const u32 kInitialState = 65536;

/**
 * codes the queued operations backwards from `end`
 *
 * @returns the stream's first word: both states, high halves first, then the words in the order a decoder takes them
 */
static u16 *flush(const u32 *queue, const u32 *next, u16 *end) {
	u32 states[2] = {kInitialState, kInitialState};
	u16 *out = end;
	while (next > queue) {
		const u32 operation = *--next;
		u32 &state = states[operation >> 31];
		const u32 frequency = operation & 0xffff;
		if (frequency == 0) {
			const int width = operation >> 24 & 15;
			if (state >> (32 - width)) {
				*--out = (u16)state;
				state >>= 16;
			}
			state = state << width | (operation >> 16 & 255);
		} else {
			if ((u64)state >= (u64)frequency << 17) {
				*--out = (u16)state;
				state >>= 16;
			}
			state = (state / frequency << 15) + state % frequency + (operation >> 16 & 32767);
		}
	}
	for (int i = 1; i >= 0; i--) {
		*--out = (u16)states[i];
		*--out = (u16)(states[i] >> 16);
	}
	return out;
}

// #endregion

// #region lookups

/** magnitude classes of -384…383 */
static u8 magnitudes[768];
/** a weight's position class, by weight bits */
static u8 weightClasses[5][16];
/** 4- to 8-bit endpoint values widened to 8 bits */
static u8 widened[5][256];

/**
 * positions run from -12 to 76 in 64ths of the endpoint line, for neighbours a little past its ends, and are
 * split evenly into classes
 */
static const int kPositionMargin = 12;
static const int kPositions = 89;

/** fills the lookups; call once before anything else */
static void initLookups() {
	for (int i = 0; i < 768; i++) {
		const int size = i < 384 ? 384 - i : i - 384;
		const int width = size ? 32 - __builtin_clz(size) : 0;
		magnitudes[i] = (u8)(width < kMagnitudes ? width : kMagnitudes - 1);
	}
	for (int bits = 2; bits <= 4; bits++) {
		const int levels = bits == 4 ? kLevels4 : kLevels;
		for (int weight = 0; weight < 1 << bits; weight++) {
			weightClasses[bits][weight] = (u8)((kWeights[bits][weight] + kPositionMargin) * levels / kPositions);
		}
	}
	for (int bits = 4; bits <= 8; bits++) {
		const int most = (1 << bits) - 1;
		for (int value = 0; value <= most; value++) {
			widened[bits - 4][value] = (u8)((value * 255 + most / 2) / most);
		}
	}
}

INLINE int magnitude(int x) { return magnitudes[x + 384]; }

/** how a mode's endpoints become 8 bits: shifted up by a multiplication, then their top bits repeated below */
struct Expansion {
	u16 up[8], repeat[8];
	/** 255 in the alpha lanes of modes without alpha */
	i16 opaque[8];
};

static constexpr Expansion expansionOf(int index) {
	Expansion out{};
	const Mode &mode = kModes[index];
	const int pBit = mode.endpointPBits || mode.sharedPBits;
	for (int lane = 0; lane < 8; lane++) {
		const int bits = (lane & 3) == 3 ? mode.alphaBits : mode.colorBits;
		const int full = bits ? bits + pBit : 8;
		out.up[lane] = (u16)(1u << (8 - full));
		out.repeat[lane] = (u16)(full == 8 ? 0 : 1u << (16 - full));
		out.opaque[lane] = bits ? 0 : 255;
	}
	return out;
}
static constexpr Expansion kExpansions[8] = {
	expansionOf(0), expansionOf(1), expansionOf(2), expansionOf(3),
	expansionOf(4), expansionOf(5), expansionOf(6), expansionOf(7),
};

/** byte shuffles that swap alpha with the channel a rotation names */
alignas(16) static constexpr u8 kRotations[4][16] = {
	{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15},
	{6, 7, 2, 3, 4, 5, 0, 1, 14, 15, 10, 11, 12, 13, 8, 9},
	{0, 1, 6, 7, 4, 5, 2, 3, 8, 9, 14, 15, 12, 13, 10, 11},
	{0, 1, 2, 3, 6, 7, 4, 5, 8, 9, 10, 11, 14, 15, 12, 13},
};
/** the pixel channel the scalar plane drives under each rotation */
alignas(16) static constexpr i16 kScalarLanes[4][8] = {
	{0, 0, 0, -1, 0, 0, 0, -1},
	{-1, 0, 0, 0, -1, 0, 0, 0},
	{0, -1, 0, 0, 0, -1, 0, 0},
	{0, 0, -1, 0, 0, 0, -1, 0},
};

/** texels in the order weights are coded: along anti-diagonals, where neighbours in the order don't touch */
static constexpr u8 kDiagonals[16] = {0, 1, 4, 2, 5, 8, 3, 6, 9, 12, 7, 10, 13, 11, 14, 15};

// #endregion

// #region prediction

struct Pixel {
	u8 channels[4];
};

/** what later blocks read of one: the column or row of pixels touching them, and subset 0's endpoints */
struct Edge {
	Pixel pixels[4];
	Pixel ends[2];
	u8 mode;
	/** or `kNoRotation` */
	u8 rotation;
	u8 padding[6];
};
static const Edge kNoEdge = {{}, {}, kReservedMode, kNoRotation, {}};

/** what the blocks around one say about each pixel channel */
struct Surroundings {
	/** the first 8 inputs of the channel's endpoint predictors; the first belongs to the subset being coded */
	alignas(16) i16 inputs[4][8];
	/** the touching pixels' mean */
	alignas(16) i16 means[8];
	/** the magnitude class of their range */
	int ranges[4];
};

INLINE void survey(const Edge &left, const Edge &up, const Edge &upRight, Surroundings &out) {
	u8x16 l, u;
	COPY(&l, left.pixels, 16);
	COPY(&u, up.pixels, 16);
	u8x16 low = minU8(l, u);
	u8x16 high = maxU8(l, u);
	low = minU8(low, SHUFFLE(low, low, 8, 9, 10, 11, 12, 13, 14, 15, 0, 1, 2, 3, 4, 5, 6, 7));
	low = minU8(low, SHUFFLE(low, low, 4, 5, 6, 7, 0, 1, 2, 3, 8, 9, 10, 11, 12, 13, 14, 15));
	high = maxU8(high, SHUFFLE(high, high, 8, 9, 10, 11, 12, 13, 14, 15, 0, 1, 2, 3, 4, 5, 6, 7));
	high = maxU8(high, SHUFFLE(high, high, 4, 5, 6, 7, 0, 1, 2, 3, 8, 9, 10, 11, 12, 13, 14, 15));
	const u8x16 range = high - low;
	for (int channel = 0; channel < 4; channel++) {
		out.ranges[channel] = magnitude(range[channel]);
	}

	const i16x8 pairs = widenLow(l) + widenHigh(l) + widenLow(u) + widenHigh(u);
	const i16x8 mean = (pairs + SHUFFLE(pairs, pairs, 4, 5, 6, 7, 0, 1, 2, 3) + 4) >> 3;
	COPY(out.means, &mean, 16);
	const i16x8 corner = (widenLow(l) + widenLow(u) + 1) >> 1;
	const auto widen = [](const Pixel *two) {
		u8x8 bytes;
		COPY(&bytes, two, 8);
		return CONVERT(bytes, i16x8);
	};
	const i16x8 leftEnds = widen(left.ends);
	const i16x8 upEnds = widen(up.ends);
	const i16x8 beyond = widen(upRight.pixels);

	// transposes the rows corner, mean, left ends, up ends, up-right pixel and a constant into a row per channel
	const i16x8 a = SHUFFLE(corner, mean, 0, 8, 1, 9, 2, 10, 3, 11);
	const i16x8 b = SHUFFLE(leftEnds, leftEnds, 0, 4, 1, 5, 2, 6, 3, 7);
	const i16x8 c = SHUFFLE(upEnds, upEnds, 0, 4, 1, 5, 2, 6, 3, 7);
	const i16x8 d = SHUFFLE(beyond, splat(64), 0, 8, 1, 9, 2, 10, 3, 11);
	const i16x8 ab01 = SHUFFLE(a, b, 0, 1, 8, 9, 2, 3, 10, 11);
	const i16x8 ab23 = SHUFFLE(a, b, 4, 5, 12, 13, 6, 7, 14, 15);
	const i16x8 cd01 = SHUFFLE(c, d, 0, 1, 8, 9, 2, 3, 10, 11);
	const i16x8 cd23 = SHUFFLE(c, d, 4, 5, 12, 13, 6, 7, 14, 15);
	const i16x8 rows[4] = {
		SHUFFLE(ab01, cd01, 0, 1, 2, 3, 8, 9, 10, 11),
		SHUFFLE(ab01, cd01, 4, 5, 6, 7, 12, 13, 14, 15),
		SHUFFLE(ab23, cd23, 0, 1, 2, 3, 8, 9, 10, 11),
		SHUFFLE(ab23, cd23, 4, 5, 6, 7, 12, 13, 14, 15),
	};
	COPY(out.inputs, rows, 64);
}

/** @returns an endpoint's predicted value in 8 bits; `subsets` is only read for subsets past the first */
INLINE int predict(const i16 *coefficients, i16x8 around, i16x8 earlier, const i16 *subsets, bool pastFirst) {
	int total = sum(dotPairs(around, load16(coefficients)) + dotPairs(earlier, load16(coefficients + 8)));
	total += 1 << (kCoefficientBits - 1);
	if (pastFirst) {
		for (int i = 0; i < 4; i++) {
			total += subsets[i] * coefficients[16 + i];
		}
	}
	return clamp(total >> kCoefficientBits, 0, 255);
}

// #endregion

// #region endpoints

/**
 * codes an endpoint value as its distance from a prediction, wrapped to the value's width. tokens 0–7 are the
 * zigzagged distance itself; later ones are its top one or two bits, and the rest follow raw
 */
template <class Coder>
INLINE int codeEndpoint(Coder &coder, int context, int bits, int predicted, int value) {
	const int mask = (1 << bits) - 1;
	const int half = 1 << (bits - 1);
	int token = 0, rest = 0, restBits = 0;
	if constexpr (!Coder::decodes) {
		const int distance = ((value - predicted + half) & mask) - half;
		const int zigzag = distance < 0 ? -2 * distance - 1 : 2 * distance;
		if (zigzag < 8) {
			token = zigzag;
		} else {
			const int top = 31 - __builtin_clz(zigzag);
			if (top < 6) {
				token = 8 + (top - 3) * 2 + (zigzag >> (top - 1) & 1);
				restBits = top - 1;
			} else {
				token = 8 + top;
				restBits = top;
			}
			rest = zigzag & ((1 << restBits) - 1);
		}
	}
	token = code<0, kToken>(coder, context, token);
	int zigzag = token;
	if (__builtin_expect(token >= 8, 0)) {
		const bool wide = token >= 14;
		restBits = wide ? token - 8 : 2 + (token - 8) / 2;
		zigzag = (wide ? 1 : 2 | (token & 1)) << restBits | codeRaw<1>(coder, restBits, rest);
	}
	if constexpr (Coder::decodes) {
		value = (predicted + ((zigzag >> 1) ^ -(zigzag & 1))) & mask;
	}
	return value;
}

/** codes every endpoint of a block; `channelOf` maps endpoint channels to pixel channels */
template <class Coder>
INLINE void codeEndpoints(
	Coder &coder, Block &block, const Edge &left, const Edge &up, Surroundings &around, const int *channelOf) {
	const Mode &mode = kModes[block.mode];
	const int channels = mode.alphaBits ? 4 : 3;
	const int widths[4] = {mode.colorBits, mode.colorBits, mode.colorBits, mode.alphaBits};
	int coded[3][2][4];
	for (int subset = 0; subset < mode.subsets; subset++) {
		int(&ends)[2][4] = coded[subset];
		if (subset) {
			// a later subset starts from the pixels beside its own anchor
			const int anchor = anchorOf(mode.subsets, block.partition, subset);
			for (int k = 0; k < channels; k++) {
				const int channel = channelOf[k];
				const int beside = left.pixels[anchor >> 2].channels[channel];
				const int above = up.pixels[anchor & 3].channels[channel];
				around.inputs[channel][0] = (i16)((beside + above + 1) >> 1);
			}
		}
		int error = 0;
		// the last channel's ends in lanes 0 and 1, the one before's in 2 and 3, the means of the pixels touching the
		// block in those channels in 4 and 5; lane 6 is this channel's end 0 once it's known
		i16x8 earlier = splat(0);
		u64 values = 0;
		for (int k = 0; k < channels; k++) {
			const int bits = widths[k];
			const int most = (1 << bits) - 1;
			const int channel = channelOf[k];
			const i16x8 inputs = load16(around.inputs[channel]);
			for (int end = 0; end < 2; end++) {
				const int kind = ((block.mode * 3 + subset) * 2 + end) * 4 + k;
				int value = Coder::decodes ? 0 : block.endpoints[subset][end][k];
				i16 subsets[4] = {0, 0, 0, 0};
				if (subset) {
					subsets[0] = (i16)coded[subset - 1][0][k];
					subsets[1] = (i16)coded[subset - 1][1][k];
					subsets[2] = (i16)coded[0][0][k];
					subsets[3] = (i16)coded[0][1][k];
				}
				int expected;
				if constexpr (Coder::gathers) {
					expected = coder.predict(kind, inputs, earlier, subsets, widened[bits - 4][value]);
				} else {
					expected = predict(coder.profile->coefficients[kind], inputs, earlier, subsets, subset);
				}
				// rounds `expected * most / 255`
				const int scaled = expected * most + 128;
				const int predicted = (scaled + (scaled >> 8)) >> 8;
				const int context = kind * kTokenContexts + magnitude(error) * kMagnitudes + around.ranges[channel];
				value = codeEndpoint(coder, context, bits, predicted, value);
				values |= (u64)value << (end * 32 + k * 8);
				const int full = widened[bits - 4][value];
				error = full - expected;
				ends[end][k] = full;
				if (end == 0) {
					earlier[6] = (i16)full;
				}
			}
			earlier = SHUFFLE(earlier, splat(0), 6, 8, 0, 1, 8, 4, 8, 8);
			earlier[1] = (i16)ends[1][k];
			earlier[4] = around.means[channel];
		}
		if constexpr (Coder::decodes) {
			// one store, which `expandEndpoints` can load without waiting
			COPY(block.endpoints[subset], &values, 8);
		}
	}
}

/** a subset's endpoints as the GPU sees them, in pixel channels */
struct Line {
	/** end 0, then end 1 */
	i16x8 ends;
	/** end 1 minus end 0, twice */
	i16x8 direction;
};

INLINE void expandEndpoints(const Block &block, Line *lines) {
	const Mode &mode = kModes[block.mode];
	const Expansion &expansion = kExpansions[block.mode];
	for (int subset = 0; subset < mode.subsets; subset++) {
		u8x8 bytes;
		COPY(&bytes, block.endpoints[subset], 8);
		i16x8 v = CONVERT(bytes, i16x8);
		if (pBitCount(mode)) {
			const i16 first = block.pBits[mode.endpointPBits ? subset * 2 : subset];
			const i16 second = block.pBits[mode.endpointPBits ? subset * 2 + 1 : subset];
			v = v + v + i16x8{first, first, first, first, second, second, second, second};
		}
		v = v * load16(expansion.up);
		v = v | mulHighU16(v, load16(expansion.repeat)) | load16(expansion.opaque);
		if (mode.rotationBits) {
			v = shuffleBytes(v, kRotations[block.rotation]);
		}
		lines[subset].ends = v;
		lines[subset].direction =
			SHUFFLE(v, v, 4, 5, 6, 7, 4, 5, 6, 7) - SHUFFLE(v, v, 0, 1, 2, 3, 0, 1, 2, 3);
	}
}

// #endregion

// #region weights

/**
 * position classes along one endpoint line of a block's texels and of the pixels above and left of them: a 5×5
 * grid whose first row and column are those pixels
 */
struct Grid {
	int classes[25];
	/** the context offset of the line's length */
	int span;
};
/** @returns where a texel sits in a grid */
INLINE int cellOf(int texel) { return 6 + texel + (texel >> 2); }

/** turns weights of one subset into classes along another's line */
struct Transfer {
	float offset, scale;
};

/**
 * projects the pixels around a block onto a line, and prepares transfers from the other subsets' lines
 *
 * @param direction the line's direction, zeroed in the channels another plane drives
 * @param levels how many classes positions have
 */
INLINE void project(const Line *lines, int subsets, int subset, i16x8 direction, int levels, const Edge &left,
	const Edge &up, Pixel corner, Grid &grid, Transfer *transfers) {
	int *classes = grid.classes;
	const i32x4 squares = dotPairs(direction, direction);
	const int length = squares[0] + squares[1];
	if (length) {
		const auto along = [&](i16x8 ends) {
			const i32x4 products = dotPairs(SHUFFLE(ends, ends, 0, 1, 2, 3, 0, 1, 2, 3), direction);
			return products[0] + products[1];
		};
		const int origin = along(lines[subset].ends);
		const float perPosition = (float)levels * (1.f / kPositions);
		const float scale = 64.f * perPosition / (float)length;
		const float margin = (float)kPositionMargin * perPosition;
		const float most = (float)(levels - 1);
		const auto four = [&](const Pixel *pixels) {
			u8x16 bytes;
			COPY(&bytes, pixels, 16);
			const i32x4 low = dotPairs(widenLow(bytes), direction);
			const i32x4 high = dotPairs(widenHigh(bytes), direction);
			const i32x4 products = SHUFFLE(low, high, 0, 2, 4, 6) + SHUFFLE(low, high, 1, 3, 5, 7) -
				i32x4{origin, origin, origin, origin};
			const f32x4 position = CONVERT(products, f32x4) * splatF(scale) + splatF(margin);
			return truncate(minF(maxF(position, splatF(0)), splatF(most)));
		};
		const i32x4 above = four(up.pixels);
		const i32x4 beside = four(left.pixels);
		COPY(classes + 1, &above, 16);
		classes[5] = beside[0];
		classes[10] = beside[1];
		classes[15] = beside[2];
		classes[20] = beside[3];
		{
			const Pixel twice[2] = {corner, corner};
			u8x8 bytes;
			COPY(&bytes, twice, 8);
			const i32x4 products = dotPairs(CONVERT(bytes, i16x8), direction);
			float position = (float)(products[0] + products[1] - origin) * scale + margin;
			position = position < 0.f ? 0.f : position;
			classes[0] = (int)(position > most ? most : position);
		}
		for (int other = 0; other < subsets; other++) {
			if (other != subset) {
				const i32x4 step = dotPairs(lines[other].direction, direction);
				transfers[other].offset = (float)(along(lines[other].ends) - origin) * scale + margin;
				transfers[other].scale = (float)(step[0] + step[1]) * scale * (1.f / 64.f);
			}
		}
	} else {
		// both ends agree, so every position is the middle
		const int middle = (32 + kPositionMargin) * levels / kPositions;
		for (int i = 0; i < 5; i++) {
			classes[i] = classes[i * 5] = middle;
		}
		for (int other = 0; other < subsets; other++) {
			transfers[other] = {(float)middle, 0};
		}
	}
	const int doublings = (33 - __builtin_clz(length | 1)) >> 1;
	const int span = length < 4 ? 0 : doublings - 1;
	grid.span = (span >= kSpans ? kSpans - 1 : span) * spanContexts(levels);
}

template <int V>
struct Constant {
	static const int value = V;
};

INLINE constexpr int weightBitsOf(int kind) { return kind == kWeight4 ? 4 : kind == kWeight3 ? 3 : 2; }

/** a block's weights, texel `t`'s at bit `t * bits` of its plane's word */
struct WeightWords {
	u64 planes[2];
};

/** codes one texel's weight; `state` and `kind` are `Constant`s */
template <class Coder, class State, class K>
INLINE int codeWeight(Coder &coder, State, K, const Block &block, Grid &grid, int span, int texel, int plane,
	WeightWords &words) {
	constexpr int kind = K::value;
	constexpr int bits = weightBitsOf(kind);
	constexpr int levels = kind == kWeight4 ? kLevels4 : kLevels;
	int *cell = grid.classes + cellOf(texel);
	const int beside = cell[-1];
	const int above = cell[-5];
	const int across = cell[-6];
	const int context = span + (beside * levels + above) * (levels / 2) + (across >> 1);
	const int weight = code<State::value, kind>(coder, context, Coder::decodes ? 0 : block.weights[plane][texel]);
	words.planes[plane] |= (u64)weight << (texel * bits);
	*cell = weightClasses[bits][weight];
	return weight;
}

/** two planes at once, a rANS state each: they don't depend on each other */
template <int First, int Second, class Coder>
INLINE void codePlanes(Coder &coder, const Block &block, Grid &first, Grid &second, WeightWords &words) {
	const int anchor = kAnchorSpan * spanContexts(kLevels);
#pragma unroll
	for (int i = 0; i < 16; i++) {
		const int texel = kDiagonals[i];
		codeWeight(coder, Constant<0>{}, Constant<First>{}, block, first, i ? first.span : anchor, texel, 0, words);
		codeWeight(coder, Constant<1>{}, Constant<Second>{}, block, second, i ? second.span : anchor, texel, 1, words);
	}
}

/** the weights of a block with several subsets, keeping every subset's grid up to date */
template <int K, class Coder>
INLINE void codeSubsets(Coder &coder, const Block &block, int subsets, const u8 *subsetOf, Grid *grids,
	const Transfer (*transfers)[3], WeightWords &words) {
	constexpr int bits = weightBitsOf(K);
	const float most = (float)(kLevels - 1);
	const u32 anchors = anchorMask(subsets, block.partition);
	const auto texelAt = [&](auto state, int texel) {
		const int subset = subsetOf[texel];
		Grid &grid = grids[subset];
		const int span = anchors >> texel & 1 ? kAnchorSpan * spanContexts(kLevels) : grid.span;
		const int weight = codeWeight(coder, state, Constant<K>{}, block, grid, span, texel, 0, words);
		const float position = (float)kWeights[bits][weight];
		for (int other = 0; other < subsets; other++) {
			if (other != subset) {
				const Transfer &transfer = transfers[other][subset];
				float moved = transfer.offset + transfer.scale * position;
				moved = moved < 0.f ? 0.f : moved;
				grids[other].classes[cellOf(texel)] = (int)(moved > most ? most : moved);
			}
		}
	};
	for (int i = 0; i < 16; i += 2) {
		texelAt(Constant<0>{}, kDiagonals[i]);
		texelAt(Constant<1>{}, kDiagonals[i + 1]);
	}
}

template <class Coder>
INLINE void codeWeights(Coder &coder, const Block &block, const Line *lines, const u8 *subsetOf, const Edge &left,
	const Edge &up, Pixel corner, WeightWords &words) {
	const Mode &mode = kModes[block.mode];
	const int subsets = mode.subsets;
	Grid grids[3];
	Transfer transfers[3][3];
	const auto projectOnto = [&](int subset, i16x8 direction, int levels, Grid &grid) {
		project(lines, subsets, subset, direction, levels, left, up, corner, grid, transfers[subset]);
	};
	if (subsets > 1) {
		for (int subset = 0; subset < subsets; subset++) {
			projectOnto(subset, lines[subset].direction, kLevels, grids[subset]);
		}
		if (mode.weightBits == 3) {
			codeSubsets<kWeight3>(coder, block, subsets, subsetOf, grids, transfers, words);
		} else {
			codeSubsets<kWeight2Color>(coder, block, subsets, subsetOf, grids, transfers, words);
		}
	} else if (mode.secondWeightBits) {
		Grid &color = grids[0];
		Grid &scalar = grids[1];
		const i16x8 scalarLanes = load16(kScalarLanes[block.rotation]);
		projectOnto(0, lines[0].direction & ~scalarLanes, kLevels, color);
		projectOnto(0, lines[0].direction & scalarLanes, kLevels, scalar);
		if (block.selector) {
			codePlanes<kWeight2Scalar, kWeight3>(coder, block, scalar, color, words);
		} else if (mode.secondWeightBits == 3) {
			codePlanes<kWeight2Color, kWeight3>(coder, block, color, scalar, words);
		} else {
			codePlanes<kWeight2Color, kWeight2Scalar>(coder, block, color, scalar, words);
		}
	} else {
		Grid &grid = grids[0];
		projectOnto(0, lines[0].direction, kLevels4, grid);
		const int anchor = kAnchorSpan * spanContexts(kLevels4);
#pragma unroll
		for (int i = 0; i < 16; i += 2) {
			const Constant<kWeight4> kind;
			codeWeight(coder, Constant<0>{}, kind, block, grid, i ? grid.span : anchor, kDiagonals[i], 0, words);
			codeWeight(coder, Constant<1>{}, kind, block, grid, grid.span, kDiagonals[i + 1], 0, words);
		}
	}
}

// #endregion

// #region images

/** decodes the right column and bottom row of a block's pixels */
INLINE void rebuildEdges(const Block &block, const Line *lines, const u8 *subsetOf, const WeightWords &words,
	Edge &right, Edge &bottom) {
	const Mode &mode = kModes[block.mode];
	const bool planes = mode.secondWeightBits;
	const int colorPlane = planes && block.selector;
	const int colorBits = colorPlane ? mode.secondWeightBits : mode.weightBits;
	const int scalarBits = colorPlane ? mode.weightBits : mode.secondWeightBits;
	const i16x8 scalarLanes = load16(kScalarLanes[block.rotation]);
	const auto weightsOf = [&](int plane, int bits, int a, int b) {
		const u64 word = words.planes[plane];
		const u32 mask = (1u << bits) - 1;
		const i16 first = kWeights[bits][word >> (a * bits) & mask];
		const i16 second = kWeights[bits][word >> (b * bits) & mask];
		return i16x8{first, first, first, first, second, second, second, second};
	};
	const auto pixels = [&](int a, int b) {
		i16x8 weights = weightsOf(colorPlane, colorBits, a, b);
		if (planes) {
			weights = (weights & ~scalarLanes) | (weightsOf(!colorPlane, scalarBits, a, b) & scalarLanes);
		}
		i16x8 ends = lines[0].ends;
		i16x8 direction = lines[0].direction;
		if (mode.subsets == 1) {
			ends = SHUFFLE(ends, ends, 0, 1, 2, 3, 0, 1, 2, 3);
		} else {
			const Line &first = lines[subsetOf[a]];
			const Line &second = lines[subsetOf[b]];
			ends = SHUFFLE(first.ends, second.ends, 0, 1, 2, 3, 8, 9, 10, 11);
			direction = SHUFFLE(first.direction, second.direction, 0, 1, 2, 3, 8, 9, 10, 11);
		}
		return narrow((ends * (i16)64 + direction * weights + (i16)32) >> (i16)6);
	};
	// whole vectors, so the next block's loads don't wait on partial stores
	const auto store = [](Pixel *target, u8x8 low, u8x8 high) {
		const u8x16 all = SHUFFLE(low, high, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15);
		COPY(target, &all, 16);
	};
	store(right.pixels, pixels(3, 7), pixels(11, 15));
	store(bottom.pixels, pixels(12, 13), pixels(14, 15));
	const u8x8 ends = narrow(lines[0].ends);
	COPY(right.ends, &ends, 8);
	COPY(bottom.ends, &ends, 8);
	right.mode = bottom.mode = block.mode;
	right.rotation = bottom.rotation = mode.rotationBits ? block.rotation : kNoRotation;
}

/**
 * codes one image, its blocks in rows
 *
 * @param blocks 16 bytes per block: written when decoding, read otherwise
 * @param above scratch, an edge per block of a row
 */
template <class Coder>
static void codeImage(Coder &shared, u8 *blocks, int width, int height, Edge *above) {
	// a local copy, which the compiler can keep in registers
	Coder coder = shared;
	for (int y = 0; y < height; y++) {
		Edge beside = kNoEdge;
		Pixel corner{};
		for (int x = 0; x < width; x++, blocks += 16) {
			// at the image's borders, the one neighbour there is stands in for the other
			const Edge &up = y ? above[x] : beside;
			const Edge &left = x ? beside : up;
			Block block;
			if constexpr (Coder::decodes) {
				block.partition = block.rotation = block.selector = 0;
			} else {
				parseBlock(blocks, block);
			}
			block.mode = (u8)code<0, kMode>(coder, left.mode * kNeighborModes + up.mode, Coder::decodes ? 0 : block.mode);
			if (block.mode >= kReservedMode) {
				for (int i = 0; i < 16; i++) {
					const int value = codeRaw<1>(coder, 8, blocks[i]);
					if constexpr (Coder::decodes) {
						blocks[i] = (u8)value;
					}
				}
				corner = y ? above[x].pixels[3] : Pixel{};
				beside = above[x] = kNoEdge;
				continue;
			}
			const Mode &mode = kModes[block.mode];
			if (mode.partitionBits) {
				const int lowBits = mode.partitionBits - 4;
				const int low = block.partition & 3;
				const int high = code<0, kPartitionHigh>(coder, block.mode, block.partition >> lowBits);
				block.partition = (u8)high;
				if (lowBits) {
					block.partition = (u8)(high << 2 | code<1, kPartitionLow>(coder, block.mode * 16 + high, low));
				}
			}
			int channelOf[4] = {0, 1, 2, 3};
			if (mode.rotationBits) {
				const int context = ((block.mode - 4) * kNeighborRotations + left.rotation) * kNeighborRotations + up.rotation;
				const int symbol = code<1, kRotation>(coder, context, block.rotation | block.selector << 2);
				block.rotation = symbol & 3;
				block.selector = (u8)(symbol >> 2);
				if (block.rotation) {
					channelOf[block.rotation - 1] = 3;
					channelOf[3] = block.rotation - 1;
				}
			}
			Surroundings around;
			survey(left, up, y && x + 1 < width ? above[x + 1] : up, around);
			codeEndpoints(coder, block, left, up, around, channelOf);
			for (int i = 0, last = kNoPair; i < pBitCount(mode); i += 2) {
				const int pair = Coder::decodes ? 0 : block.pBits[i] | block.pBits[i + 1] << 1;
				last = code<1, kPBits>(coder, block.mode * kLastPairs + last, pair);
				block.pBits[i] = last & 1;
				block.pBits[i + 1] = (u8)(last >> 1);
			}
			Line lines[3];
			expandEndpoints(block, lines);
			const u8 *subsetOf = mode.subsets == 2 ? kPartitions2[block.partition] : kPartitions3[block.partition];
			WeightWords words = {{0, 0}};
			codeWeights(coder, block, lines, subsetOf, left, up, corner, words);
			if constexpr (Coder::decodes) {
				packBlock(block, words.planes, blocks);
			}
			corner = y ? above[x].pixels[3] : Pixel{};
			rebuildEdges(block, lines, subsetOf, words, beside, above[x]);
		}
	}
	shared = coder;
}

// #endregion
