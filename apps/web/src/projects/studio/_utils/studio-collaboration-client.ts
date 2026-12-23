import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import type * as monaco from "monaco-editor";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";

import { bindMonacoText, type MonacoTextBinding } from "@/projects/_utils/project-monaco-collaboration.ts";
import { textReplacement } from "@/projects/_utils/text-replacement.ts";
import {
  FINAL_CLOSE_CODES,
  decodeDocFrame,
  encodeDocFrame,
  parseServerMessage,
  type ClientMessage,
  type CollaborationMember,
  type CollaboratorIdentity,
  type ServerMessage
} from "@/projects/studio/_utils/studio-collaboration-protocol.ts";

/**
 * A Studio's connection to its project's realtime room.
 *
 * Every text file someone in the room has open is a shared Yjs document. This client keeps a replica
 * of each, applies remote changes to the Studio's own local draft (through `host.applyRemoteText`),
 * and sends the Studio's local text changes back. Editors bound with `bindEditor` edit the replica
 * directly and show other people's cursors. Files, the runtime and the terminal stay per user: only
 * text content travels through the room.
 */

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const SHARED_TEXT_NAME = "content";
const NOTICE_TTL_MS = 8_000;
const REMOTE = Symbol("remote");

export type CollaborationStatus = "connecting" | "live" | "offline" | "ended";

export interface CollaborationNotice {
  readonly kind: "saved";
  readonly by: CollaboratorIdentity;
  readonly projectVersion: number;
}

export interface CollaborationSnapshot {
  readonly status: CollaborationStatus;
  /** Whether the room lets this user edit; undefined until the server says. */
  readonly canEdit: boolean | undefined;
  readonly connectionId: string | undefined;
  readonly endedReason: "access" | "session" | undefined;
  readonly members: readonly CollaborationMember[];
  readonly notice: CollaborationNotice | undefined;
  readonly self: CollaboratorIdentity | undefined;
}

export interface CollaborationHost {
  /** The file's current local text, or undefined when this Studio does not have it. */
  readText(path: string): string | undefined;
  /** Another collaborator changed a shared file; the Studio updates its local draft. */
  applyRemoteText(path: string, text: string): void;
}

export interface StudioCollaborationOptions {
  readonly url: string;
  readonly host: CollaborationHost;
  readonly createSocket?: (url: string) => WebSocket;
}

type FilePhase = "opening" | "awaiting-state" | "pending" | "ready";

interface SharedFile {
  readonly doc: Y.Doc;
  readonly text: Y.Text;
  readonly awareness: awarenessProtocol.Awareness;
  epoch: string | undefined;
  phase: FilePhase;
  /** The replica has matched the room at least once in this epoch, so local edits made while
   * reconnecting go into it and merge when the room answers. */
  synced: boolean;
  dispose(): void;
}

interface EditorRequest {
  readonly path: string;
  binding: MonacoTextBinding | undefined;
}

const INITIAL_SNAPSHOT: CollaborationSnapshot = {
  canEdit: undefined,
  connectionId: undefined,
  endedReason: undefined,
  members: [],
  notice: undefined,
  self: undefined,
  status: "connecting"
};

export class StudioCollaboration {
  readonly #url: string;
  readonly #host: CollaborationHost;
  readonly #createSocket: (url: string) => WebSocket;
  readonly #listeners = new Set<() => void>();
  readonly #files = new Map<string, SharedFile>();
  readonly #editors = new Map<monaco.editor.IStandaloneCodeEditor, EditorRequest>();
  #snapshot: CollaborationSnapshot = INITIAL_SNAPSHOT;
  #socket: WebSocket | undefined;
  #openPaths: readonly string[] = [];
  #roomPaths: readonly string[] = [];
  #maxDocs = 32;
  #focus: string | null = null;
  #attempt = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #noticeTimer: ReturnType<typeof setTimeout> | undefined;
  #disposed = false;

  constructor(options: StudioCollaborationOptions) {
    this.#url = options.url;
    this.#host = options.host;
    this.#createSocket = options.createSocket ?? ((url) => new WebSocket(url));
    this.#connect();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): CollaborationSnapshot => this.#snapshot;

  /** The files this Studio has open in tabs; they are joined first. */
  setOpenPaths(paths: readonly string[]): void {
    this.#openPaths = paths;
    this.#reconcileFiles();
  }

  setFocus(path: string | undefined): void {
    const next = path ?? null;
    if (next === this.#focus) return;
    this.#focus = next;
    this.#send({ type: "focus", path: next });
  }

  /** Whether `path` is shared live right now. */
  isLive(path: string): boolean {
    return this.#files.get(path)?.phase === "ready";
  }

  /** The Studio changed a file's text (an edit, a replace, an upload); share it if the file is live. */
  noteLocalText(path: string, text: string): void {
    const file = this.#files.get(path);
    if (!file?.synced || this.#snapshot.canEdit !== true) return;
    const replacement = textReplacement(file.text.toString(), text);
    if (!replacement) return;
    file.doc.transact(() => {
      if (replacement.remove > 0) file.text.delete(replacement.index, replacement.remove);
      if (replacement.insert.length > 0) file.text.insert(replacement.index, replacement.insert);
    });
  }

  noteSaved(projectVersion: number): void {
    this.#send({ type: "saved", projectVersion });
  }

  /** Lets an editor edit `path` together; returns the unbinding. */
  bindEditor(path: string, editor: monaco.editor.IStandaloneCodeEditor): () => void {
    this.#editors.get(editor)?.binding?.dispose();
    const request: EditorRequest = { binding: undefined, path };
    this.#editors.set(editor, request);
    this.#bindReady(editor, request);
    return () => {
      if (this.#editors.get(editor) !== request) return;
      request.binding?.dispose();
      this.#editors.delete(editor);
    };
  }

  dispose(): void {
    this.#disposed = true;
    clearTimeout(this.#reconnectTimer);
    clearTimeout(this.#noticeTimer);
    for (const request of this.#editors.values()) request.binding?.dispose();
    this.#editors.clear();
    for (const file of this.#files.values()) file.dispose();
    this.#files.clear();
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.close(1000, "closed");
    this.#listeners.clear();
  }

  #connect(): void {
    if (this.#disposed) return;
    this.#update({ status: this.#attempt === 0 ? "connecting" : "offline" });
    let socket: WebSocket;
    try {
      socket = this.#createSocket(this.#url);
    } catch {
      this.#scheduleReconnect();
      return;
    }
    socket.binaryType = "arraybuffer";
    this.#socket = socket;
    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket) return;
      if (typeof event.data === "string") this.#receiveControl(event.data);
      else if (event.data instanceof ArrayBuffer) this.#receiveFrame(new Uint8Array(event.data));
    });
    socket.addEventListener("close", (event) => {
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      for (const file of this.#files.values()) {
        file.phase = "opening";
        awarenessProtocol.removeAwarenessStates(
          file.awareness,
          [...file.awareness.getStates().keys()].filter((id) => id !== file.doc.clientID),
          REMOTE
        );
      }
      if (FINAL_CLOSE_CODES.has(event.code)) {
        // Editing continues locally; nothing is shared any more.
        this.#unbindAll();
        for (const file of this.#files.values()) file.dispose();
        this.#files.clear();
        this.#update({ endedReason: event.code === 4401 ? "session" : "access", members: [], status: "ended" });
        return;
      }
      this.#update({ members: [], status: "offline" });
      this.#scheduleReconnect();
    });
  }

  #scheduleReconnect(): void {
    if (this.#disposed) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.#attempt);
    this.#attempt += 1;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = setTimeout(() => this.#connect(), delay);
  }

  #receiveControl(text: string): void {
    const message = parseServerMessage(text);
    if (message) this.#handle(message);
  }

  #handle(message: ServerMessage): void {
    switch (message.type) {
      case "welcome":
        this.#attempt = 0;
        this.#maxDocs = message.limits.maxDocs;
        this.#update({
          canEdit: message.canEdit,
          connectionId: message.connectionId,
          endedReason: undefined,
          self: message.self,
          status: "live"
        });
        for (const path of this.#files.keys()) this.#send({ type: "open", path });
        if (this.#focus !== null) this.#send({ type: "focus", path: this.#focus });
        this.#reconcileFiles();
        return;
      case "presence":
        this.#roomPaths = message.docs;
        this.#update({ members: message.members });
        this.#reconcileFiles();
        return;
      case "opened":
        this.#opened(message.path, message.state, message.epoch);
        return;
      case "ready": {
        const file = this.#files.get(message.path);
        if (file && (file.phase === "pending" || file.phase === "opening")) this.#becomeReady(message.path, file);
        return;
      }
      case "access":
        this.#update({ canEdit: message.canEdit });
        return;
      case "saved":
        clearTimeout(this.#noticeTimer);
        this.#update({ notice: { by: message.by, kind: "saved", projectVersion: message.projectVersion } });
        this.#noticeTimer = setTimeout(() => this.#update({ notice: undefined }), NOTICE_TTL_MS);
        return;
      case "error":
        return;
    }
  }

  #opened(path: string, state: "pending" | "ready" | "seed", epoch: string): void {
    let file = this.#files.get(path);
    if (!file) return;
    if (file.epoch !== undefined && file.epoch !== epoch) {
      // The room's document was recreated: a fresh replica, never a merge into the new one.
      this.#unbindPath(path);
      file.dispose();
      file = this.#createFile(path);
    }
    file.epoch = epoch;
    if (state === "seed") {
      const local = this.#host.readText(path);
      if (local === undefined) {
        this.#close(path);
        return;
      }
      file.phase = "ready";
      if (file.text.length === 0 && local.length > 0) file.doc.transact(() => file.text.insert(0, local));
      this.#send({ type: "seeded", path });
      this.#becomeReady(path, file);
      return;
    }
    file.phase = state === "ready" ? "awaiting-state" : "pending";
  }

  #receiveFrame(bytes: Uint8Array): void {
    const frame = decodeDocFrame(bytes);
    if (!frame) return;
    const file = this.#files.get(frame.path);
    if (!file) return;
    const decoder = decoding.createDecoder(frame.message);
    const messageType = decoding.readVarUint(decoder);
    if (messageType === MESSAGE_SYNC) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      const syncType = syncProtocol.readSyncMessage(decoder, encoder, file.doc, REMOTE);
      if (syncType === syncProtocol.messageYjsSyncStep1 && this.#snapshot.canEdit === true) {
        this.#sendFrame(frame.path, encoding.toUint8Array(encoder));
      }
      if (syncType === syncProtocol.messageYjsSyncStep2 && file.phase === "awaiting-state")
        this.#becomeReady(frame.path, file);
    } else if (messageType === MESSAGE_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(file.awareness, decoding.readVarUint8Array(decoder), REMOTE);
    }
  }

  #becomeReady(path: string, file: SharedFile): void {
    file.phase = "ready";
    file.synced = true;
    const shared = file.text.toString();
    if (this.#host.readText(path) !== shared) this.#host.applyRemoteText(path, shared);
    for (const [editor, request] of this.#editors) {
      if (request.path === path) this.#bindReady(editor, request);
    }
    this.#publishLocalAwareness(path, file);
  }

  #bindReady(editor: monaco.editor.IStandaloneCodeEditor, request: EditorRequest): void {
    const file = this.#files.get(request.path);
    if (request.binding || !file || file.phase !== "ready") return;
    request.binding = bindMonacoText(editor, file.text, file.awareness);
  }

  #unbindPath(path: string): void {
    for (const request of this.#editors.values()) {
      if (request.path !== path) continue;
      request.binding?.dispose();
      request.binding = undefined;
    }
  }

  #unbindAll(): void {
    for (const request of this.#editors.values()) {
      request.binding?.dispose();
      request.binding = undefined;
    }
  }

  /** Joins open tabs first, then every other file the room shares, up to the server's limit. */
  #reconcileFiles(): void {
    if (this.#snapshot.status !== "live") return;
    const wanted = [...new Set([...this.#openPaths, ...this.#roomPaths])].slice(0, this.#maxDocs);
    const wantedSet = new Set(wanted);
    for (const path of [...this.#files.keys()]) {
      if (!wantedSet.has(path)) this.#close(path);
    }
    for (const path of wanted) {
      if (this.#files.has(path)) continue;
      this.#createFile(path);
      this.#send({ type: "open", path });
    }
  }

  #close(path: string): void {
    const file = this.#files.get(path);
    if (!file) return;
    this.#unbindPath(path);
    file.dispose();
    this.#files.delete(path);
    this.#send({ type: "close", path });
  }

  #createFile(path: string): SharedFile {
    const doc = new Y.Doc();
    const text = doc.getText(SHARED_TEXT_NAME);
    const awareness = new awarenessProtocol.Awareness(doc);
    awareness.setLocalState({ selection: null });
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE || this.#snapshot.canEdit !== true) return;
      const current = this.#files.get(path);
      if (current?.doc !== doc || current.phase !== "ready") return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      syncProtocol.writeUpdate(encoder, update);
      this.#sendFrame(path, encoding.toUint8Array(encoder));
    };
    const onText = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
      if (transaction.origin !== REMOTE || this.#files.get(path)?.phase !== "ready") return;
      this.#host.applyRemoteText(path, text.toString());
    };
    const onAwareness = (
      { added, removed, updated }: { added: number[]; removed: number[]; updated: number[] },
      origin: unknown
    ) => {
      if (origin === REMOTE) return;
      const changed = [...added, ...updated, ...removed];
      const current = this.#files.get(path);
      if (current?.doc !== doc || current.phase !== "ready") return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness, changed));
      this.#sendFrame(path, encoding.toUint8Array(encoder));
    };
    doc.on("update", onUpdate);
    text.observe(onText);
    awareness.on("update", onAwareness);
    const file: SharedFile = {
      awareness,
      doc,
      epoch: undefined,
      phase: "opening",
      synced: false,
      text,
      dispose() {
        doc.off("update", onUpdate);
        text.unobserve(onText);
        awareness.off("update", onAwareness);
        awareness.destroy();
        doc.destroy();
      }
    };
    this.#files.set(path, file);
    return file;
  }

  #publishLocalAwareness(path: string, file: SharedFile): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(file.awareness, [file.doc.clientID]));
    this.#sendFrame(path, encoding.toUint8Array(encoder));
  }

  #send(message: ClientMessage): void {
    if (this.#socket?.readyState === WebSocket.OPEN && this.#snapshot.status === "live")
      this.#socket.send(JSON.stringify(message));
  }

  #sendFrame(path: string, message: Uint8Array): void {
    if (this.#socket?.readyState === WebSocket.OPEN && this.#snapshot.status === "live")
      this.#socket.send(encodeDocFrame(path, message));
  }

  #update(patch: Partial<CollaborationSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }
}
