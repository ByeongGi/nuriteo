-- Example apps to start from: an orders dashboard, a kanban board and a chat server.
ALTER TABLE projects
    DROP CONSTRAINT projects_template_id_check,
    ADD CONSTRAINT projects_template_id_check
        CHECK (template_id IN (
            'vite-react', 'next-app', 'vite-vue', 'vite-svelte', 'vite-vanilla', 'node-express',
            'next-dashboard', 'react-kanban', 'express-chat'
        ));
