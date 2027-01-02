// Bazel's lookup of the files a test needs, for a test that Bazel does not run: they are under TEST_SRCDIR.
#pragma once

#include <cstdlib>
#include <string>

namespace bazel::tools::cpp::runfiles {

class Runfiles {
 public:
  static Runfiles* CreateForTest(std::string*) { return new Runfiles(); }
  std::string Rlocation(const std::string& path) const {
    const char* root = std::getenv("TEST_SRCDIR");
    return std::string(root == nullptr ? "" : root) + "/" + path;
  }
};

}  // namespace bazel::tools::cpp::runfiles
