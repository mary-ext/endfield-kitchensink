// trains the profiles: train <samples> <out> <profiles>
//
// samples come from `apps/noclip/packer/scripts/dump-bc7-samples.ts`. each profile holds predictor coefficients fitted by least squares, and its
// contexts grouped into tables. textures are split between profiles by k-means on their coded size
#include "blob.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <thread>
#include <vector>

static const int kThreads = 14;
/** blocks of a level to train on, and to weigh a profile by */
static const int kFitBlocks = 1 << 16;
static const int kWeighBlocks = 1 << 14;
static const int kRounds = 7;

struct Level {
	int width, height;
	u32 texture;
	std::vector<u8> blocks;
};

template <class Work>
static void inParallel(size_t count, Work work) {
	std::atomic<size_t> next{0};
	std::vector<std::thread> threads;
	for (int thread = 0; thread < kThreads; thread++) {
		threads.emplace_back([&, thread] {
			for (size_t i; (i = next++) < count;) {
				work(i, thread);
			}
		});
	}
	for (std::thread &thread : threads) {
		thread.join();
	}
}

/** reads the training half of the samples */
static std::vector<Level> readSamples(const char *path) {
	std::vector<Level> levels;
	FILE *file = fopen(path, "rb");
	if (!file) {
		perror(path);
		exit(1);
	}
	// width and height in texels, held out, bytes, texture
	u32 head[5];
	while (fread(head, 4, 5, file) == 5) {
		Level level{blocksAcross(head[0]), blocksAcross(head[1]), head[4], std::vector<u8>(head[3])};
		if (fread(level.blocks.data(), 1, head[3], file) != head[3]) {
			break;
		}
		if (!head[2]) {
			levels.push_back(std::move(level));
		}
	}
	fclose(file);
	return levels;
}

// #region gathering

typedef std::vector<std::array<double, kInputs>> Coefficients;

/** the normal equations of one endpoint predictor */
struct Equations {
	double products[kInputs][kInputs];
	double targets[kInputs];
};

enum Gather { kFitPredictors, kCountSymbols, kWeigh };

/** one profile in training */
struct Candidate {
	Coefficients coefficients;
	std::unique_ptr<Profile> profile;
	/** 16 per context, over every kind */
	std::vector<u32> counts;
	std::vector<float> bits;
};

struct Gatherer {
	static const bool decodes = false, gathers = true;
	Gather task;
	const Candidate *candidate;
	Equations *equations;
	u32 *counts;
	double bits;

	INLINE_METHOD void symbol(int kind, int context, int symbol) {
		const size_t slot = (size_t)(contextsBefore(kind) + context) * 16 + symbol;
		if (task == kCountSymbols) {
			counts[slot]++;
		} else if (task == kWeigh) {
			bits += candidate->bits[slot];
		}
	}
	INLINE_METHOD void raw(int width) { bits += width; }
	INLINE_METHOD int predict(int kind, i16x8 around, i16x8 earlier, const i16 *subsets, int actual) {
		if (task != kFitPredictors) {
			return ::predict(candidate->profile->coefficients[kind], around, earlier, subsets, true);
		}
		double inputs[kInputs];
		for (int i = 0; i < 8; i++) {
			inputs[i] = around[i];
			inputs[8 + i] = earlier[i];
		}
		for (int i = 0; i < 4; i++) {
			inputs[16 + i] = subsets[i];
		}
		double predicted = 0;
		for (int i = 0; i < kInputs; i++) {
			predicted += candidate->coefficients[kind][i] * inputs[i];
		}
		// reweighted toward absolute error, which tracks the coded size better than squares do
		const double weight = 1 / (fabs(actual - predicted) + 2);
		Equations &own = equations[kind];
		for (int i = 0; i < kInputs; i++) {
			if (inputs[i]) {
				own.targets[i] += weight * inputs[i] * actual;
				for (int j = 0; j <= i; j++) {
					own.products[i][j] += weight * inputs[i] * inputs[j];
				}
			}
		}
		return actual;
	}
};

/** runs a gatherer over the middle rows of a level, up to about `blocks` */
static void gather(const Level &level, Gatherer &gatherer, int blocks) {
	std::vector<Edge> above(level.width);
	const int rows = std::min(level.height, std::max(1, blocks / level.width));
	const int first = (level.height - rows) / 2;
	codeImage(gatherer, const_cast<u8 *>(level.blocks.data()) + (size_t)first * level.width * 16, level.width, rows,
		above.data());
}

// #endregion

// #region fitting

/** solves an endpoint predictor's equations by elimination, lightly damped */
static void solve(Equations &own, std::array<double, kInputs> &out) {
	for (int i = 0; i < kInputs; i++) {
		own.products[i][i] = own.products[i][i] * 1.0001 + 30;
		for (int j = 0; j < i; j++) {
			own.products[j][i] = own.products[i][j];
		}
	}
	for (int pivot = 0; pivot < kInputs; pivot++) {
		const double scale = own.products[pivot][pivot];
		for (int j = pivot; j < kInputs; j++) {
			own.products[pivot][j] /= scale;
		}
		own.targets[pivot] /= scale;
		for (int row = 0; row < kInputs; row++) {
			const double factor = own.products[row][pivot];
			if (row != pivot && factor) {
				for (int j = pivot; j < kInputs; j++) {
					own.products[row][j] -= factor * own.products[pivot][j];
				}
				own.targets[row] -= factor * own.targets[pivot];
			}
		}
	}
	for (int i = 0; i < kInputs; i++) {
		out[i] = own.targets[i];
	}
}

/** contexts that share a fallback distribution when they're rare */
static int groupSize(int kind) {
	switch (kind) {
		case kToken: return kTokenContexts;
		case kWeight4:
		case kWeight3:
		case kWeight2Color:
		case kWeight2Scalar: return kContexts[kind] / (kSpans + 1);
		case kMode:
		case kRotation: return kContexts[kind];
		default: return 1;
	}
}

/** @returns the counts of every context, each with a little of its group's distribution mixed in */
static std::vector<double> smooth(const std::vector<u32> &counts) {
	std::vector<double> out(counts.size(), 0);
	for (int kind = 0; kind < kKinds; kind++) {
		const int symbols = kSymbols[kind];
		const int step = groupSize(kind);
		for (int group = 0; group < kContexts[kind]; group += step) {
			const u32 *in = &counts[(size_t)(contextsBefore(kind) + group) * 16];
			double *smoothed = &out[(size_t)(contextsBefore(kind) + group) * 16];
			double shared[16];
			double total = 0;
			for (int y = 0; y < symbols; y++) {
				shared[y] = 0.5;
				for (int c = 0; c < step; c++) {
					shared[y] += in[c * 16 + y];
				}
				total += shared[y];
			}
			for (int c = 0; c < step; c++) {
				for (int y = 0; y < symbols; y++) {
					smoothed[c * 16 + y] = 6 * shared[y] / total + in[c * 16 + y];
				}
			}
		}
	}
	return out;
}

/** refits a candidate's predictors, then its contexts' distributions, to its levels */
static void fit(const std::vector<const Level *> &levels, Candidate &candidate, int iterations) {
	for (int iteration = 0; iteration < iterations; iteration++) {
		std::vector<std::vector<Equations>> partial(kThreads, std::vector<Equations>(kEndpointKinds));
		for (auto &equations : partial) {
			memset((void *)equations.data(), 0, equations.size() * sizeof(Equations));
		}
		inParallel(levels.size(), [&](size_t i, int thread) {
			Gatherer gatherer{kFitPredictors, &candidate, partial[thread].data(), nullptr, 0};
			gather(*levels[i], gatherer, kFitBlocks);
		});
		inParallel(kEndpointKinds, [&](size_t kind, int) {
			Equations own = partial[0][kind];
			for (int thread = 1; thread < kThreads; thread++) {
				for (int i = 0; i < kInputs; i++) {
					own.targets[i] += partial[thread][kind].targets[i];
					for (int j = 0; j <= i; j++) {
						own.products[i][j] += partial[thread][kind].products[i][j];
					}
				}
			}
			solve(own, candidate.coefficients[kind]);
		});
	}
	for (int kind = 0; kind < kEndpointKinds; kind++) {
		for (int i = 0; i < kInputs; i++) {
			const double scaled = round(candidate.coefficients[kind][i] * (1 << kCoefficientBits));
			candidate.profile->coefficients[kind][i] = (i16)std::clamp(scaled, -32767., 32767.);
		}
	}

	std::vector<std::vector<u32>> partial(kThreads, std::vector<u32>((size_t)kAllContexts * 16, 0));
	inParallel(levels.size(), [&](size_t i, int thread) {
		Gatherer gatherer{kCountSymbols, &candidate, nullptr, partial[thread].data(), 0};
		gather(*levels[i], gatherer, kFitBlocks);
	});
	candidate.counts = partial[0];
	for (int thread = 1; thread < kThreads; thread++) {
		for (size_t i = 0; i < candidate.counts.size(); i++) {
			candidate.counts[i] += partial[thread][i];
		}
	}
	const std::vector<double> smoothed = smooth(candidate.counts);
	candidate.bits.assign(smoothed.size(), 0);
	for (size_t context = 0; context < smoothed.size(); context += 16) {
		double total = 0;
		for (int y = 0; y < 16; y++) {
			total += smoothed[context + y];
		}
		for (int y = 0; y < 16; y++) {
			if (smoothed[context + y] > 0) {
				candidate.bits[context + y] = (float)-log2(smoothed[context + y] / total);
			}
		}
	}
}

// #endregion

// #region grouping contexts into tables

typedef std::array<float, 16> Costs;

/** @returns bits per symbol under a distribution, with a floor for symbols it lacks */
static Costs costsOf(const double *counts, int slots) {
	double total = 0;
	for (int y = 0; y < slots; y++) {
		total += counts[y];
	}
	Costs out{};
	for (int y = 0; y < slots; y++) {
		out[y] = (float)-log2((counts[y] + total * 1e-4) / (total * (1 + slots * 1e-4)));
	}
	return out;
}

/** k-means over the contexts of one table size, by the bits a shared table wastes */
static void groupContexts(Candidate &candidate, bool large) {
	const std::vector<double> counts = smooth(candidate.counts);
	const int slots = large ? 16 : 8;
	const int firstKind = large ? 0 : kSmallKinds;
	const int endKind = large ? kSmallKinds : kKinds;
	std::vector<double> totals(kAllContexts, 0);
	std::vector<int> contexts;
	std::vector<int> kindOf(kAllContexts, 0);
	for (int kind = firstKind; kind < endKind; kind++) {
		for (int context = contextsBefore(kind); context < contextsBefore(kind + 1); context++) {
			contexts.push_back(context);
			kindOf[context] = kind;
			for (int y = 0; y < slots; y++) {
				totals[context] += counts[(size_t)context * 16 + y];
			}
		}
	}
	std::sort(contexts.begin(), contexts.end(), [&](int a, int b) { return totals[a] > totals[b]; });

	const size_t count = contexts.size();
	std::vector<float> entropies(count);
	for (size_t i = 0; i < count; i++) {
		double bits = 0;
		for (int y = 0; y < slots; y++) {
			const double own = counts[(size_t)contexts[i] * 16 + y];
			if (own > 0) {
				bits -= own * log2(own / totals[contexts[i]]);
			}
		}
		entropies[i] = (float)bits;
	}
	std::vector<Costs> centres(kTablesPerSize);
	std::vector<float> best(count, 1e30f);
	std::vector<int> assigned(count, 0);
	const auto bitsUnderCentre = [&](size_t i, int centre) {
		const double *own = &counts[(size_t)contexts[i] * 16];
		float bits = 0;
		for (int y = 0; y < slots; y++) {
			bits += (float)own[y] * centres[centre][y];
		}
		return bits;
	};
	const size_t chunk = 512;
	const auto overContexts = [&](auto work) {
		inParallel((count + chunk - 1) / chunk, [&](size_t part, int) {
			for (size_t i = part * chunk; i < std::min(count, (part + 1) * chunk); i++) {
				work(i);
			}
		});
	};

	// seeds each centre with the context that the ones so far serve worst
	size_t worst = 0;
	for (int centre = 0; centre < kTablesPerSize; centre++) {
		centres[centre] = costsOf(&counts[(size_t)contexts[worst] * 16], slots);
		overContexts([&](size_t i) {
			const float bits = bitsUnderCentre(i, centre);
			if (bits < best[i]) {
				best[i] = bits;
				assigned[i] = centre;
			}
		});
		float most = -1;
		for (size_t i = 0; i < count; i++) {
			if (best[i] - entropies[i] > most) {
				most = best[i] - entropies[i];
				worst = i;
			}
		}
	}

	std::vector<std::array<double, 16>> sums(kTablesPerSize);
	const int iterations = 12;
	for (int iteration = 0; iteration < iterations; iteration++) {
		for (auto &sum : sums) {
			sum.fill(0);
		}
		for (size_t i = 0; i < count; i++) {
			for (int y = 0; y < slots; y++) {
				sums[assigned[i]][y] += counts[(size_t)contexts[i] * 16 + y];
			}
		}
		if (iteration == iterations - 1) {
			break;
		}
		for (int centre = 0; centre < kTablesPerSize; centre++) {
			double total = 0;
			for (double sum : sums[centre]) {
				total += sum;
			}
			if (total > 0) {
				centres[centre] = costsOf(sums[centre].data(), slots);
			}
		}
		overContexts([&](size_t i) {
			float least = 1e30f;
			for (int centre = 0; centre < kTablesPerSize; centre++) {
				const float bits = bitsUnderCentre(i, centre);
				if (bits < least) {
					least = bits;
					assigned[i] = centre;
				}
			}
		});
	}

	Profile &profile = *candidate.profile;
	std::vector<int> symbols(kTablesPerSize, 1);
	for (size_t i = 0; i < count; i++) {
		profile.tableOf[contexts[i]] = (u8)assigned[i];
		symbols[assigned[i]] = std::max(symbols[assigned[i]], kSymbols[kindOf[contexts[i]]]);
	}
	for (int centre = 0; centre < kTablesPerSize; centre++) {
		const int table = large ? centre : kTablesPerSize + centre;
		profile.symbols[table] = (u8)symbols[centre];
		double total = 0;
		for (double sum : sums[centre]) {
			total += sum;
		}
		u32 frequencies[16];
		for (int y = 0; y < slots; y++) {
			const int share = total > 0 ? (int)(sums[centre][y] / total * 32768) : 32768 / slots;
			frequencies[y] = (u32)std::max(y < symbols[centre] ? 8 : 1, share);
		}
		writeTable(profile.tables, table, frequencies);
	}
}

// #endregion

int main(int argc, char **argv) {
	if (argc != 4) {
		fprintf(stderr, "usage: train <samples> <out> <profiles>\n");
		return 1;
	}
	initLookups();
	const std::vector<Level> levels = readSamples(argv[1]);
	const int count = atoi(argv[3]);
	std::vector<const Level *> all;
	for (const Level &level : levels) {
		all.push_back(&level);
	}
	printf("training on %zu levels\n", all.size());

	const auto blank = [] {
		std::unique_ptr<Profile> profile = std::make_unique<Profile>();
		memset((void *)profile.get(), 0, sizeof(Profile));
		return profile;
	};
	Candidate shared{Coefficients(kEndpointKinds, std::array<double, kInputs>{}), blank(), {}, {}};
	fit(all, shared, 3);

	std::vector<Candidate> candidates;
	for (int i = 0; i < count; i++) {
		candidates.push_back({shared.coefficients, std::make_unique<Profile>(*shared.profile), shared.counts, shared.bits});
	}
	// starts from an arbitrary split by texture, then moves each level to the profile that codes it smallest
	std::vector<int> assigned(all.size());
	for (size_t i = 0; i < all.size(); i++) {
		assigned[i] = (all[i]->texture * 2654435761u >> 16) % count;
	}
	const auto refit = [&](int iterations) {
		for (int candidate = 0; candidate < count; candidate++) {
			std::vector<const Level *> own;
			for (size_t i = 0; i < all.size(); i++) {
				if (assigned[i] == candidate) {
					own.push_back(all[i]);
				}
			}
			if (own.size() > 4) {
				fit(own, candidates[candidate], iterations);
			}
		}
	};
	if (count > 1) {
		for (int round = 0; round < kRounds; round++) {
			refit(round ? 1 : 2);
			inParallel(all.size(), [&](size_t i, int) {
				double fewest = 1e30;
				for (int candidate = 0; candidate < count; candidate++) {
					Gatherer gatherer{kWeigh, &candidates[candidate], nullptr, nullptr, 0};
					gather(*all[i], gatherer, kWeighBlocks);
					if (gatherer.bits < fewest) {
						fewest = gatherer.bits;
						assigned[i] = candidate;
					}
				}
			});
		}
		refit(1);
	}

	FILE *file = fopen(argv[2], "wb");
	if (!file) {
		perror(argv[2]);
		return 1;
	}
	for (Candidate &candidate : candidates) {
		groupContexts(candidate, true);
		groupContexts(candidate, false);
		fwrite(candidate.profile.get(), 1, sizeof(Profile), file);
	}
	fclose(file);
	printf("wrote %d profiles of %zu bytes\n", count, sizeof(Profile));
}
