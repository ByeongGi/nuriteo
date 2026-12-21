-- Vite + Vue, Vite + Svelte, Vite + TypeScript (vanilla) and Node.js + Express starters (issue #15).
ALTER TABLE projects
    DROP CONSTRAINT projects_template_id_check,
    ADD CONSTRAINT projects_template_id_check
        CHECK (template_id IN (
            'vite-react', 'next-app', 'vite-vue', 'vite-svelte', 'vite-vanilla', 'node-express'
        ));
