// Tailwind through PostCSS, which webpack reads; the template's `turbopack.rules` loader applies only
// to Turbopack. The getter gives every run a fresh Tailwind state: @tailwindcss/postcss keys its cache
// on `optimize`, and a cached state rescans with @tailwindcss/oxide-wasm32-wasi's parallel walk, which
// finds no files under Node's WASI (host Node 24 and the browser kernel alike). See README.md.
let run = 0;

const config = {
  plugins: {
    "@tailwindcss/postcss": {
      get optimize() {
        return { minify: false, run: run++ };
      },
    },
  },
};

export default config;
