# npm registry fixture

Three tarballs exactly as registry.npmjs.org serves them, and one made here, for the offline npm test
(`pnpm test:npm-chrome`, `packages/module-loader/test/browser/npm.test.ts`). The test's registry
builds each packument from the tarball's own `package.json`.

| Tarball | Licence | Why |
|---|---|---|
| `ms-2.1.3.tgz` | MIT | a dependency of `debug` |
| `debug-4.4.1.tgz` | MIT | a package with a dependency |
| `semver-7.7.2.tgz` | ISC | a package with a bin, for `npx` |
| `lifecycle-probe-1.0.0.tgz` | MIT | made with `npm pack` for this test: `install` and `postinstall` scripts that run node, zlib, and crypto through the shell |
