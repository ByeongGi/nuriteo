import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";

import { ProjectMonacoEditor } from "../../src/projects/_components/project-monaco-editor.tsx";
import { StudioPresence } from "../../src/projects/studio/_components/studio-presence.tsx";
import { StudioCollaboration } from "../../src/projects/studio/_utils/studio-collaboration-client.ts";

/**
 * One collaborator's Studio editor, reduced to what the room touches: the editor with its
 * collaboration binding, the presence list, and the local draft text the room feeds.
 */
const PATH = "src/main.ts";
const INITIAL_TEXT = 'export const greeting = "hello";\n';
const url = new URLSearchParams(globalThis.location.search).get("ws") ?? "";

declare global {
  interface Window {
    __realtimeFixture: { client: StudioCollaboration; text: () => string };
  }
}

function Fixture() {
  const [text, setText] = useState(INITIAL_TEXT);
  const textRef = useRef(text);
  textRef.current = text;
  const client = useMemo(
    () =>
      new StudioCollaboration({
        host: {
          applyRemoteText: (_path, next) => {
            textRef.current = next;
            setText(next);
          },
          readText: (path) => (path === PATH ? textRef.current : undefined)
        },
        url
      }),
    []
  );
  useEffect(() => {
    client.setOpenPaths([PATH]);
    client.setFocus(PATH);
    window.__realtimeFixture = { client, text: () => textRef.current };
  }, [client]);
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);
  return (
    <main>
      <header style={{ display: "flex", gap: 8 }}>
        <span data-testid="status">
          {snapshot.status}:{String(snapshot.canEdit)}
        </span>
        <StudioPresence snapshot={snapshot} onFollow={() => undefined} />
      </header>
      <div style={{ height: 320, width: 720 }}>
        <ProjectMonacoEditor
          collaboration={client}
          path={PATH}
          projectKey="realtime-fixture"
          readOnly={snapshot.canEdit !== true}
          themePreference="system"
          value={text}
          onChange={(next) => {
            textRef.current = next;
            setText(next);
            client.noteLocalText(PATH, next);
          }}
        />
      </div>
      <pre data-testid="text">{text}</pre>
    </main>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Fixture />);
