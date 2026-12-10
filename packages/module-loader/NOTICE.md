# Third-party code in @nuriteo/module-loader

## Vendored lexers

| Directory | Package | Version | License | Source |
|---|---|---|---|---|
| `vendor/es-module-lexer/` | es-module-lexer | 3.0.5 | MIT, Copyright (C) 2018-2022 Guy Bedford | `https://registry.npmjs.org/es-module-lexer/-/es-module-lexer-3.0.5.tgz`, integrity `sha512-RNq2lKJw53c7z9QRHeiKeA6Ez0oikOqiBGdmxQhKDxEiOX1g5QJR4IoFVwicn8uCZcRWNrXC3NZaJihgK7aEbg==` |
| `vendor/cjs-module-lexer/` | cjs-module-lexer | 2.3.0 | MIT, Copyright (C) 2018-2020 Guy Bedford | `https://registry.npmjs.org/cjs-module-lexer/-/cjs-module-lexer-2.3.0.tgz`, integrity `sha512-lmNyBzi6iYiqyrExTctfmjd8tInx+dHu9PBomTfH5RXS53c27JMFJgzNv5TyAnm3PgGf+MLy0+Ws41/HlVxdKQ==` |

Each directory holds the package's unmodified built file (`dist/lexer.js` and `dist/lexer.mjs`, both with the lexer's wasm inlined), its type declarations and its `LICENSE`. cjs-module-lexer's `lexer.d.mts` only re-exports `lexer.d.ts`, so the vendored `lexer.d.mts` holds the content of `lexer.d.ts`. Node.js itself ships cjs-module-lexer for the same purpose.

## Code ported from Node.js

`src/resolver/esm.ts`, `src/resolver/cjs.ts`, `src/resolver/package-json.ts`, `src/resolver/realpath.ts`, `src/resolver/format.ts` and the messages in `src/resolver/errors.ts` are ports of Node.js v24.17.0 (`lib/internal/modules/esm/resolve.js`, `lib/internal/modules/cjs/loader.js`, `lib/internal/modules/package_json_reader.js`, `src/node_modules.cc`, `lib/fs.js`, `lib/internal/modules/esm/get_format.js`, `lib/internal/errors.js`).

Node.js is licensed under the MIT license:

> Copyright Node.js contributors. All rights reserved.
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
