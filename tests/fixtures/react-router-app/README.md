# React Router (framework mode) default-starter fixture

What `npx create-react-router@latest` writes (create-react-router 8.5.5, React Router 8.5.5, the
successor of Remix, with Tailwind CSS 4 and Vite 8.4.4), for `pnpm test:react-router-chrome`
(`packages/browser-host/test/preview/frameworks.test.ts react-router`). The guest's real npm
installs it from a local registry that serves the tarballs pinned in `tarballs.json`, as
`tests/fixtures/next-app/README.md` describes.

```sh
pnpm fetch:test-inputs                                                              # fetch and verify
node packages/module-loader/test/browser/test-inputs.ts --update react-router-app   # re-pin
```

The starter's files are unchanged except:

- `README.md` is replaced by this file; `Dockerfile`, `.dockerignore` and `.agents/` are left out.
- **`lightningcss-wasm`** in `devDependencies`, for `vite build`'s CSS minifier (as in
  `tests/fixtures/astro-app/README.md`).

`react-router dev` restarts itself with `node --conditions=development`; the module service
resolves every static import of the process with the conditions it was started with. The test
runs `npm run dev`, edits `app/welcome/welcome.tsx` (React Fast Refresh, no reload),
`npm run build` and `npm start` (`react-router-serve`).
