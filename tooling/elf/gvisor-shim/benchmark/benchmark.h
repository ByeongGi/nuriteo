// What the tests use of google/benchmark: a value the compiler has to keep. They define no benchmarks.
#pragma once

namespace benchmark {

inline bool FLAGS_benchmark_list_tests = false;
inline void Initialize(int*, char**) {}
inline void RunSpecifiedBenchmarks() {}

template <typename T>
inline void DoNotOptimize(T const& value) {
  asm volatile("" : : "r,m"(value) : "memory");
}

}  // namespace benchmark
