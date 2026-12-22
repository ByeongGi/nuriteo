/**
 * Product templates that only the virtual kernel runs: Vite + Vue, Vite + Svelte, Vite + TypeScript
 * (vanilla) and Node.js + Express. The shipped runtime starts a product template through its React,
 * vanilla or Next.js workflow (workflowTemplateForProjectTemplate) from lockfile markers it resolves
 * to the packages it ships; it has no workflow for Vue or Svelte and none for a project's own Node
 * server, and these templates were not verified on it, so they have no shipped variant and the
 * Studio offers them only with the kernel on.
 *
 * Each template's package.json is its kernel manifest: the packages are the ones the Studio's kernel
 * browser test (apps/web/test/runtime/kernel-templates-browser.test.ts) installs from the pinned
 * tarballs of tests/fixtures/<id>-kernel, whose package.json lists the same dependencies. Vite 8
 * loads lightningcss, which the kernel substitutes with lightningcss-wasm
 * (packages/module-loader/src/substitution/table.ts). npm writes the lockfile on the first install.
 *
 * The example apps (Next.js dashboard, React kanban, Express chat) live as ordinary projects in
 * packages/browser-host/examples/ and install the same packages as next-app, vite-react and node-express.
 */
import { EXAMPLE_FILES } from "./example-templates.generated.ts";
import type { ProjectTemplate, TemplateFile } from "./templates.ts";

export type KernelOnlyTemplateId = "vite-vue" | "vite-svelte" | "vite-vanilla" | "node-express" | keyof typeof EXAMPLE_FILES;

const VITE_SCRIPTS = {
  dev: "vite --host 127.0.0.1",
  build: "vite build",
  preview: "vite preview --host 127.0.0.1"
};

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const lines = (...text: string[]): string => `${text.join("\n")}\n`;

function viteManifest(name: string, framework: Record<string, string>): TemplateFile {
  return {
    path: "package.json",
    data: json({
      name,
      private: true,
      version: "0.0.0",
      type: "module",
      scripts: VITE_SCRIPTS,
      dependencies: { vite: "8.2.0", typescript: "6.0.3", ...framework, "lightningcss-wasm": "1.33.0" }
    })
  };
}

function indexHtml(title: string, entry: string): TemplateFile {
  return {
    path: "index.html",
    data: lines(
      "<!doctype html>",
      "<html lang=\"en\">",
      "  <head>",
      "    <meta charset=\"UTF-8\" />",
      "    <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />",
      `    <title>${title}</title>`,
      "  </head>",
      "  <body>",
      "    <div id=\"app\"></div>",
      `    <script type="module" src="${entry}"></script>`,
      "  </body>",
      "</html>"
    )
  };
}

function tsconfig(include: readonly string[], extra: Record<string, unknown> = {}): TemplateFile {
  return {
    path: "tsconfig.json",
    data: json({
      compilerOptions: {
        target: "ES2022",
        useDefineForClassFields: true,
        module: "ESNext",
        lib: ["ES2022", "DOM", "DOM.Iterable"],
        skipLibCheck: true,
        moduleResolution: "bundler",
        allowImportingTsExtensions: true,
        isolatedModules: true,
        moduleDetection: "force",
        noEmit: true,
        strict: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        noFallthroughCasesInSwitch: true,
        ...extra
      },
      include
    })
  };
}

const STYLE_CSS: TemplateFile = {
  path: "src/style.css",
  data: lines(
    ":root {",
    "  font-family: system-ui, Avenir, Helvetica, Arial, sans-serif;",
    "  line-height: 1.5;",
    "  color: #213547;",
    "  background-color: #ffffff;",
    "}",
    "",
    "body {",
    "  margin: 0;",
    "  min-width: 320px;",
    "  min-height: 100vh;",
    "}",
    "",
    "#app {",
    "  max-width: 48rem;",
    "  margin: 0 auto;",
    "  padding: 2rem;",
    "  text-align: center;",
    "}",
    "",
    "h1 {",
    "  font-size: 2.2em;",
    "  line-height: 1.1;",
    "}",
    "",
    "button {",
    "  border-radius: 8px;",
    "  border: 1px solid transparent;",
    "  padding: 0.6em 1.2em;",
    "  font-size: 1em;",
    "  font-weight: 500;",
    "  font-family: inherit;",
    "  background-color: #1a1a1a;",
    "  color: #fff;",
    "  cursor: pointer;",
    "}"
  )
};

const message = (label: string): TemplateFile => ({ path: "src/message.ts", data: `export const label = "${label}";\n` });

function createViteVueTemplate(): ProjectTemplate {
  // Mirrors `npm create vite@latest -- --template vue-ts`, without vue-tsc.
  return {
    id: "vite-vue",
    name: "Vite + Vue + TS",
    description: "Vite Vue 3 TypeScript starter with single-file components",
    packageManager: "npm",
    framework: "vite-vue-ts",
    files: [
      viteManifest("vite-vue-ts", { vue: "3.5.48", "@vitejs/plugin-vue": "6.1.2" }),
      indexHtml("Vite + Vue + TS", "/src/main.ts"),
      {
        path: "vite.config.ts",
        data: lines(
          "import { defineConfig } from \"vite\";",
          "import vue from \"@vitejs/plugin-vue\";",
          "",
          "// https://vite.dev/config/",
          "export default defineConfig({",
          "  plugins: [vue()],",
          "});"
        )
      },
      tsconfig(["src/**/*.ts", "src/**/*.vue", "vite.config.ts"], { jsx: "preserve" }),
      {
        path: "src/vite-env.d.ts",
        data: lines(
          "/// <reference types=\"vite/client\" />",
          "",
          "declare module \"*.vue\" {",
          "  import type { DefineComponent } from \"vue\";",
          "  const component: DefineComponent<object, object, unknown>;",
          "  export default component;",
          "}"
        )
      },
      {
        path: "src/main.ts",
        data: lines(
          "import { createApp } from \"vue\";",
          "import \"./style.css\";",
          "import App from \"./App.vue\";",
          "",
          "createApp(App).mount(\"#app\");"
        )
      },
      {
        path: "src/App.vue",
        data: lines(
          "<script setup lang=\"ts\">",
          "import { ref } from \"vue\";",
          "import { label } from \"./message\";",
          "",
          "const count = ref(1);",
          "</script>",
          "",
          "<template>",
          "  <h1>Vite + Vue + TS</h1>",
          "  <div class=\"card\">",
          "    <button type=\"button\" @click=\"count++\">{{ label }}:{{ count }}</button>",
          "    <p>Edit <code>src/App.vue</code> and save to test HMR</p>",
          "  </div>",
          "</template>",
          "",
          "<style scoped>",
          ".card {",
          "  padding: 1.5rem;",
          "}",
          "</style>"
        )
      },
      message("nuriteo"),
      STYLE_CSS
    ]
  };
}

function createViteSvelteTemplate(): ProjectTemplate {
  // Mirrors `npm create vite@latest -- --template svelte-ts`, without svelte-check; Svelte 5
  // strips `lang="ts"` types itself, so no preprocessor config is needed.
  return {
    id: "vite-svelte",
    name: "Vite + Svelte + TS",
    description: "Vite Svelte 5 TypeScript starter",
    packageManager: "npm",
    framework: "vite-svelte-ts",
    files: [
      viteManifest("vite-svelte-ts", { svelte: "5.63.0", "@sveltejs/vite-plugin-svelte": "7.3.3" }),
      indexHtml("Vite + Svelte + TS", "/src/main.ts"),
      {
        path: "vite.config.ts",
        data: lines(
          "import { defineConfig } from \"vite\";",
          "import { svelte } from \"@sveltejs/vite-plugin-svelte\";",
          "",
          "// https://vite.dev/config/",
          "export default defineConfig({",
          "  plugins: [svelte()],",
          "});"
        )
      },
      tsconfig(["src/**/*.ts", "src/**/*.svelte", "vite.config.ts"], { verbatimModuleSyntax: true }),
      {
        path: "src/vite-env.d.ts",
        data: lines("/// <reference types=\"svelte\" />", "/// <reference types=\"vite/client\" />")
      },
      {
        path: "src/main.ts",
        data: lines(
          "import { mount } from \"svelte\";",
          "import \"./style.css\";",
          "import App from \"./App.svelte\";",
          "",
          "const app = mount(App, { target: document.getElementById(\"app\")! });",
          "",
          "export default app;"
        )
      },
      {
        path: "src/App.svelte",
        data: lines(
          "<script lang=\"ts\">",
          "  import { label } from \"./message\";",
          "",
          "  let count = $state(1);",
          "</script>",
          "",
          "<h1>Vite + Svelte + TS</h1>",
          "<div class=\"card\">",
          "  <button type=\"button\" onclick={() => (count += 1)}>{label}:{count}</button>",
          "  <p>Edit <code>src/App.svelte</code> and save to test HMR</p>",
          "</div>",
          "",
          "<style>",
          "  .card {",
          "    padding: 1.5rem;",
          "  }",
          "</style>"
        )
      },
      message("nuriteo"),
      STYLE_CSS
    ]
  };
}

function createViteVanillaTemplate(): ProjectTemplate {
  // Mirrors `npm create vite@latest -- --template vanilla-ts`.
  return {
    id: "vite-vanilla",
    name: "Vite + TypeScript",
    description: "Vite vanilla TypeScript starter, no framework",
    packageManager: "npm",
    framework: "vite-ts",
    files: [
      viteManifest("vite-vanilla-ts", {}),
      indexHtml("Vite + TS", "/src/main.ts"),
      tsconfig(["src"]),
      { path: "src/vite-env.d.ts", data: "/// <reference types=\"vite/client\" />\n" },
      {
        path: "src/main.ts",
        data: lines(
          "import \"./style.css\";",
          "import { setupCounter } from \"./counter\";",
          "",
          "document.querySelector<HTMLDivElement>(\"#app\")!.innerHTML = `",
          "  <h1>Vite + TypeScript</h1>",
          "  <div class=\"card\">",
          "    <button id=\"counter\" type=\"button\"></button>",
          "    <p>Edit <code>src/style.css</code> and save to test HMR</p>",
          "  </div>",
          "`;",
          "",
          "setupCounter(document.querySelector<HTMLButtonElement>(\"#counter\")!);"
        )
      },
      {
        path: "src/counter.ts",
        data: lines(
          "import { label } from \"./message\";",
          "",
          "export function setupCounter(element: HTMLButtonElement) {",
          "  let counter = 1;",
          "  const setCounter = (count: number) => {",
          "    counter = count;",
          "    element.textContent = `${label}:${counter}`;",
          "  };",
          "  element.addEventListener(\"click\", () => setCounter(counter + 1));",
          "  setCounter(1);",
          "}"
        )
      },
      message("nuriteo"),
      STYLE_CSS
    ]
  };
}

function createNodeExpressTemplate(): ProjectTemplate {
  return {
    id: "node-express",
    name: "Node.js + Express",
    description: "Express HTTP server; `node --watch-path=src` restarts it on every save",
    packageManager: "npm",
    framework: "node-express",
    files: [
      {
        path: "package.json",
        data: json({
          name: "node-express",
          private: true,
          version: "0.0.0",
          type: "module",
          scripts: {
            // --watch-path rather than a bare --watch: the kernel's node runs an ES module's static
            // imports through the browser's module loader, which does not report them to watch mode.
            dev: "node --watch-path=src src/index.js",
            start: "node src/index.js"
          },
          dependencies: { express: "5.3.0" }
        })
      },
      {
        path: "src/index.js",
        data: lines(
          "import express from \"express\";",
          "import { routes } from \"./routes.js\";",
          "",
          "const app = express();",
          "const port = Number(process.env.PORT ?? 3000);",
          "",
          "app.use(express.json());",
          "app.use(express.static(\"public\"));",
          "app.use(\"/api\", routes);",
          "",
          "app.listen(port, \"127.0.0.1\", () => {",
          "  console.log(`Server listening on http://127.0.0.1:${port}`);",
          "});"
        )
      },
      {
        path: "src/routes.js",
        data: lines(
          "import { Router } from \"express\";",
          "",
          "export const routes = Router();",
          "",
          "routes.get(\"/hello\", (request, response) => {",
          "  const name = request.query.name ?? \"nuriteo\";",
          "  response.json({ message: `Hello, ${name}!` });",
          "});",
          "",
          "routes.post(\"/echo\", (request, response) => {",
          "  response.json({ received: request.body });",
          "});"
        )
      },
      {
        path: "public/index.html",
        data: lines(
          "<!doctype html>",
          "<html lang=\"en\">",
          "  <head>",
          "    <meta charset=\"UTF-8\" />",
          "    <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />",
          "    <title>Node.js + Express</title>",
          "    <link rel=\"stylesheet\" href=\"/style.css\" />",
          "  </head>",
          "  <body>",
          "    <main>",
          "      <h1>Node.js + Express</h1>",
          "      <p>Edit <code>src/routes.js</code> and save: the server restarts with your change.</p>",
          "      <button id=\"hello\" type=\"button\">GET /api/hello</button>",
          "      <pre id=\"result\"></pre>",
          "    </main>",
          "    <script>",
          "      document.querySelector(\"#hello\").addEventListener(\"click\", async () => {",
          "        const response = await fetch(\"/api/hello\");",
          "        document.querySelector(\"#result\").textContent = JSON.stringify(await response.json(), null, 2);",
          "      });",
          "    </script>",
          "  </body>",
          "</html>"
        )
      },
      {
        path: "public/style.css",
        data: lines(
          "body {",
          "  margin: 0;",
          "  font-family: system-ui, sans-serif;",
          "}",
          "",
          "main {",
          "  max-width: 48rem;",
          "  margin: 0 auto;",
          "  padding: 2rem;",
          "}",
          "",
          "pre {",
          "  padding: 1rem;",
          "  background: #f4f4f5;",
          "  border-radius: 8px;",
          "}"
        )
      }
    ]
  };
}

const EXAMPLE_TEMPLATES: readonly ProjectTemplate[] = [
  {
    id: "next-dashboard",
    name: "Next.js Orders Dashboard",
    description: "Orders admin: server components, server actions, URL filters and CSV export",
    packageManager: "npm",
    framework: "next-app",
    files: EXAMPLE_FILES["next-dashboard"]
  },
  {
    id: "react-kanban",
    name: "React Kanban Board",
    description: "Task board: drag and drop, keyboard moves, undo and redo, local storage",
    packageManager: "npm",
    framework: "vite-react",
    files: EXAMPLE_FILES["react-kanban"]
  },
  {
    id: "express-chat",
    name: "Express Realtime Chat",
    description: "Chat server: signed tokens, server-sent events, file storage and rate limits",
    packageManager: "npm",
    framework: "node-express",
    files: EXAMPLE_FILES["express-chat"]
  }
];

export function listKernelOnlyTemplates(): ProjectTemplate[] {
  return [createViteVueTemplate(), createViteSvelteTemplate(), createViteVanillaTemplate(), createNodeExpressTemplate(), ...EXAMPLE_TEMPLATES];
}
