// a texture piece as one blob, little-endian:
//
//   Header
//   table section  for each table a flag bit, then a 6-bit code per symbol if this blob refits it
//   u16 words      both rANS states, then refills. images follow each other in `writeTexture` order: levels
//                  largest first, each level's layers in turn
//
// refitting keeps the trained contexts but gives a table this texture's own frequencies, which is most of what
// an adaptive coder would gain, at no cost per block
#pragma once

#include "codec.h"

struct Header {
	/** texels of the first level */
	u16 width, height;
	u16 layers;
	u8 levels;
	/** index into the trained profiles */
	u8 profile;
	/** bytes of the table section, an even number */
	u32 tableBytes;
};
static_assert(sizeof(Header) == 12);

/** the least a blob holds: a header and both states */
static const u32 kLeastBlob = sizeof(Header) + 8;

INLINE int blocksAcross(int texels) { return (texels + 3) >> 2; }

/**
 * @returns how many edges `codeImage` needs for a piece this wide. one more than its blocks, as a malformed header can
 *   say 0 texels and still have an image one block wide
 */
INLINE u32 edgesFor(int width) { return (u32)blocksAcross(width) + 1; }

/** levels past this would all be 1×1, and shift a dimension away */
static const int kMostLevels = 16;

/** calls `visit(width, height, start)` for each image of a piece: its size in blocks, and its first byte */
template <class Visit>
INLINE void eachImage(const Header &header, Visit visit) {
	u64 start = 0;
	for (int level = 0; level < header.levels; level++) {
		const int texelsAcross = header.width >> level;
		const int texelsDown = header.height >> level;
		const int width = blocksAcross(texelsAcross ? texelsAcross : 1);
		const int height = blocksAcross(texelsDown ? texelsDown : 1);
		for (int layer = 0; layer < header.layers; layer++) {
			visit(width, height, start);
			start += (u64)width * height * 16;
		}
	}
}

/** @returns the bytes of a piece's blocks */
INLINE u64 bytesOf(const Header &header) {
	u64 bytes = 0;
	eachImage(header, [&](int width, int height, u64) { bytes += (u64)width * height * 16; });
	return bytes;
}

// #region refitted tables

static const int kTables = 2 * kTablesPerSize;
static const int kCodeBits = 6;

INLINE bool isLarge(int table) { return table < kTablesPerSize; }
INLINE int slotsOf(int table) { return isLarge(table) ? 16 : 8; }
INLINE i16 *startsOf(Tables &tables, int table) {
	return isLarge(table) ? (i16 *)tables.large[table].starts : (i16 *)&tables.small[table - kTablesPerSize].starts;
}
INLINE u16 *frequenciesOf(Tables &tables, int table) {
	return isLarge(table) ? tables.large[table].frequencies : tables.small[table - kTablesPerSize].frequencies;
}

INLINE void copyTable(Tables &to, const Tables &from, int table) {
	if (isLarge(table)) {
		to.large[table] = from.large[table];
	} else {
		to.small[table - kTablesPerSize] = from.small[table - kTablesPerSize];
	}
}

/**
 * writes a table's distribution. a decoder relies on every slot having at least 1, so that whatever a damaged stream
 * holds selects one of them
 *
 * @param frequencies one per slot, each at least 1; the largest is adjusted to bring their sum to 32768
 */
static void writeTable(Tables &tables, int table, u32 *frequencies) {
	const int slots = slotsOf(table);
	u32 used = 0;
	int largest = 0;
	for (int i = 0; i < slots; i++) {
		used += frequencies[i];
		if (frequencies[i] > frequencies[largest]) {
			largest = i;
		}
	}
	frequencies[largest] += 32768 - used;
	i16 *starts = startsOf(tables, table);
	u16 *out = frequenciesOf(tables, table);
	u32 start = 0;
	for (int i = 0; i < slots; i++) {
		starts[i] = (i16)start;
		out[i] = (u16)frequencies[i];
		start += frequencies[i];
	}
}

/** @returns the share a frequency code stands for: 0 for code 0, else 2^(-(code - 1) / 4), scaled by 2^30 */
INLINE u32 shareOf(int code) {
	static const u32 quarters[4] = {1u << 30, 902905651u, 759250125u, 638450708u};
	return code ? quarters[(code - 1) & 3] >> ((code - 1) >> 2) : 0;
}

/** fills a table from its frequency codes */
static void fillTable(Tables &tables, int table, const u8 *codes, int symbols) {
	const int slots = slotsOf(table);
	u64 total = 0;
	for (int i = 0; i < symbols; i++) {
		total += shareOf(codes[i]);
	}
	u32 frequencies[16];
	for (int i = 0; i < slots; i++) {
		const u64 share = i < symbols && total ? (u64)shareOf(codes[i]) * (32768 - slots) / total : 0;
		frequencies[i] = (u32)share + 1;
	}
	writeTable(tables, table, frequencies);
}

/** reads the table section over a copy of the profile's tables; @returns false if it's too short */
static bool readTables(const Profile &profile, const u8 *section, u32 length, Tables &tables) {
	u64 pending = 0;
	int have = 0;
	u32 at = 0;
	const auto take = [&](int bits) {
		if (have < bits) {
			pending |= (u64)(at < length ? section[at] : 0) << have;
			at++;
			have += 8;
		}
		const u32 value = (u32)pending & ((1u << bits) - 1);
		pending >>= bits;
		have -= bits;
		return value;
	};
	tables = profile.tables;
	for (int table = 0; table < kTables; table++) {
		if (take(1)) {
			u8 codes[16];
			for (int i = 0; i < profile.symbols[table]; i++) {
				codes[i] = (u8)take(kCodeBits);
			}
			fillTable(tables, table, codes, profile.symbols[table]);
		}
	}
	return at <= length;
}

// #endregion

// #region decoding

/**
 * @param tables scratch
 * @param above scratch, `edgesFor` the first level's width
 * @returns the bytes written to `out`, or 0 for a blob that's malformed or needs more than `room`
 */
static u32 decodeBlob(const u8 *blob, u32 length, u8 *out, u32 room, const Profile *profiles, int profileCount,
	Tables &tables, Edge *above) {
	if (length < kLeastBlob) {
		return 0;
	}
	Header header;
	COPY(&header, blob, sizeof header);
	if (header.levels > kMostLevels) {
		return 0;
	}
	const u64 bytes = bytesOf(header);
	if (header.profile >= profileCount || header.tableBytes > length - kLeastBlob || header.tableBytes & 1 ||
		bytes > room) {
		return 0;
	}
	const Profile &profile = profiles[header.profile];
	if (!readTables(profile, blob + sizeof header, header.tableBytes, tables)) {
		return 0;
	}
	const u16 *words = (const u16 *)(blob + sizeof header + header.tableBytes);
	Decoder decoder;
	decoder.next = words + 4;
	decoder.end = (const u16 *)(blob + (length & ~1u));
	decoder.states[0] = (u32)words[0] << 16 | words[1];
	decoder.states[1] = (u32)words[2] << 16 | words[3];
	decoder.profile = &profile;
	decoder.tables = &tables;
	eachImage(header, [&](int width, int height, u64 start) {
		codeImage(decoder, out + start, width, height, above);
	});
	// a sound stream ends where the encoder started. this catches truncation and most damage, but not flips in raw
	// bits, which don't disturb the states
	const bool sound = decoder.next == decoder.end && decoder.states[0] == kInitialState &&
		decoder.states[1] == kInitialState;
	return sound ? (u32)bytes : 0;
}

// #endregion

// #region encoding

/** a coder that only counts each table's symbols */
struct Counter {
	static const bool decodes = false, gathers = true;
	const Profile *profile;
	/** 16 per table */
	u32 *counts;
	u32 rawBits;

	INLINE_METHOD void symbol(int kind, int context, int symbol) {
		const int table = profile->tableOf[contextsBefore(kind) + context];
		counts[((kind < kSmallKinds ? 0 : kTablesPerSize) + table) * 16 + symbol]++;
	}
	INLINE_METHOD void raw(int bits) { rawBits += bits; }
	INLINE_METHOD int predict(int kind, i16x8 around, i16x8 earlier, const i16 *subsets, int) {
		return ::predict(profile->coefficients[kind], around, earlier, subsets, true);
	}
};
static const u32 kCountBytes = kTables * 16 * sizeof(u32);

/** log2 to about 1e-5; it only steers the encoder's choices */
static double log2Of(double x) {
	u64 bits;
	COPY(&bits, &x, 8);
	int exponent = (int)(bits >> 52) - 1023;
	bits = (bits & 0xfffffffffffffull) | 0x3ff0000000000000ull;
	double mantissa;
	COPY(&mantissa, &bits, 8);
	if (mantissa > 1.41421356) {
		mantissa *= 0.5;
		exponent++;
	}
	const double t = (mantissa - 1) / (mantissa + 1);
	const double u = t * t;
	return exponent + 2.885390081777927 * t * (1 + u * (1. / 3 + u * (0.2 + u / 7)));
}

static double bitsUnder(const u16 *frequencies, const u32 *counts, int slots) {
	double bits = 0;
	for (int i = 0; i < slots; i++) {
		if (counts[i]) {
			bits -= counts[i] * log2Of(frequencies[i] / 32768.);
		}
	}
	return bits;
}

/**
 * refits the tables whose savings outweigh their codes
 *
 * @param section where to write the table section, or null to only weigh it
 * @param sectionBytes set to the section's length
 * @returns the bits the counted symbols and the section take
 */
static double refitTables(const Profile &profile, const u32 *counts, Tables &tables, u8 *section, u32 &sectionBytes) {
	u64 pending = 0;
	int have = 0;
	sectionBytes = 0;
	const auto put = [&](u32 value, int bits) {
		pending |= (u64)value << have;
		have += bits;
		while (have >= 8) {
			if (section) {
				section[sectionBytes] = (u8)pending;
			}
			sectionBytes++;
			pending >>= 8;
			have -= 8;
		}
	};
	double total = kTables;
	tables = profile.tables;
	for (int table = 0; table < kTables; table++) {
		const u32 *own = counts + table * 16;
		const int symbols = profile.symbols[table];
		u32 most = 0;
		for (int i = 0; i < symbols; i++) {
			most = own[i] > most ? own[i] : most;
		}
		const double trained = bitsUnder(frequenciesOf(tables, table), own, slotsOf(table));
		const int cost = symbols * kCodeBits;
		if (trained > cost) {
			u8 codes[16] = {0};
			for (int i = 0; i < symbols; i++) {
				if (own[i]) {
					const int code = (int)(-4 * log2Of(own[i] / (double)most) + 0.5) + 1;
					codes[i] = (u8)(code > 63 ? 63 : code);
				}
			}
			fillTable(tables, table, codes, symbols);
			const double refitted = bitsUnder(frequenciesOf(tables, table), own, slotsOf(table)) + cost;
			if (refitted < trained) {
				total += refitted;
				put(1, 1);
				for (int i = 0; i < symbols; i++) {
					put(codes[i], kCodeBits);
				}
				continue;
			}
			copyTable(tables, profile.tables, table);
		}
		total += trained;
		put(0, 1);
	}
	while (have || sectionBytes & 1) {
		put(0, 8 - have);
	}
	return total;
}

/** the most operations a block queues */
static const u32 kOperationsPerBlock = 64;
/** the profile is picked on about this many blocks, in bands spread over a larger piece's first level */
static const int kSampledBlocks = 8192;
static const int kSampledBands = 16;

/** counts a piece's symbols under a profile, or only a sample of a large piece's */
static void countPiece(const Header &header, const u8 *blocks, bool sample, Counter &counter, Edge *above) {
	__builtin_memset(counter.counts, 0, kCountBytes);
	counter.rawBits = 0;
	// `codeImage` only writes blocks when it decodes
	u8 *source = const_cast<u8 *>(blocks);
	if (sample) {
		const int width = blocksAcross(header.width);
		const int height = blocksAcross(header.height);
		const int rows = kSampledBlocks / kSampledBands / width;
		const int band = rows < 1 ? 1 : rows;
		for (int i = 0; i < kSampledBands; i++) {
			const int row = (int)((long long)(height - band) * i / (kSampledBands - 1));
			codeImage(counter, source + (u64)row * width * 16, width, band, above);
		}
		return;
	}
	eachImage(header, [&](int across, int down, u64 start) {
		codeImage(counter, source + start, across, down, above);
	});
}

/**
 * @param header its shape; the rest is filled in here
 * @param tables scratch
 * @param above scratch, `edgesFor` the first level's width
 * @param counts scratch, twice `kCountBytes`
 * @param queue scratch, `kOperationsPerBlock` for each block
 * @param room bytes at `out`: the blocks', an eighth more, and 16 KB always do
 * @returns the blob's length
 */
static u32 encodeBlob(const u8 *blocks, Header header, const Profile *profiles, int profileCount, Tables &tables,
	Edge *above, u32 *counts, u32 *queue, u8 *out, u32 room) {
	const bool sample = blocksAcross(header.width) * blocksAcross(header.height) > kSampledBlocks;
	Counter counter{profiles, counts, 0};
	u32 *best = counts + kTables * 16;
	double fewest = 1e30;
	for (int i = 0; i < profileCount; i++) {
		counter.profile = profiles + i;
		countPiece(header, blocks, sample, counter, above);
		const double bits =
			refitTables(profiles[i], counter.counts, tables, nullptr, header.tableBytes) + counter.rawBits;
		if (bits < fewest) {
			fewest = bits;
			header.profile = (u8)i;
			u32 *spare = best;
			best = counter.counts;
			counter.counts = spare;
		}
	}
	const Profile &profile = profiles[header.profile];
	if (sample) {
		counter.profile = &profile;
		counter.counts = best;
		countPiece(header, blocks, false, counter, above);
	}
	refitTables(profile, best, tables, out + sizeof header, header.tableBytes);
	COPY(out, &header, sizeof header);

	Encoder encoder{queue, &profile, &tables};
	u8 *source = const_cast<u8 *>(blocks);
	eachImage(header, [&](int width, int height, u64 start) {
		codeImage(encoder, source + start, width, height, above);
	});
	// the stream is built backwards from the end of the room, then moved up against the tables
	u16 *end = (u16 *)(out + (room & ~1u));
	const u16 *first = flush(queue, encoder.next, end);
	const u32 bytes = (u32)((u8 *)end - (u8 *)first);
	const u32 start = sizeof header + header.tableBytes;
	__builtin_memmove(out + start, first, bytes);
	return start + bytes;
}

// #endregion
