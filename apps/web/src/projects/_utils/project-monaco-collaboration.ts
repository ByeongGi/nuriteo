import * as monaco from "monaco-editor";
import type { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

/**
 * Binds a Monaco editor's current model to a shared Y.Text, in the manner of y-monaco: model edits
 * become Yjs operations, remote operations become model edits, the local selection is published in
 * awareness as Yjs relative positions, and other people's selections are drawn as decorations.
 *
 * y-monaco itself imports `monaco-editor/esm/vs/editor/editor.api.js`, which monaco-editor 0.57's
 * exports map no longer resolves, and it leaves its selection listeners on the editor after
 * `destroy()`. This binding uses the app's own Monaco import and disposes everything it adds.
 */
export interface MonacoTextBinding {
  /** Redraws other people's cursors, for example after a name or color changed. */
  refresh(): void;
  dispose(): void;
}

interface RelativeSelection {
  readonly anchor: Y.RelativePosition;
  readonly head: Y.RelativePosition;
}

interface RemoteSelectionState {
  readonly selection?: { readonly anchor?: unknown; readonly head?: unknown } | null;
  readonly user?: { readonly color?: unknown; readonly name?: unknown };
}

const REMOTE_STYLE_ELEMENT_ID = "nuriteo-remote-cursor-styles";
const DEFAULT_REMOTE_COLOR = "#2563eb";
const HEX_COLOR = /^#[0-9a-f]{6}$/iu;

export function bindMonacoText(
  editor: monaco.editor.IStandaloneCodeEditor,
  text: Y.Text,
  awareness: Awareness
): MonacoTextBinding | undefined {
  const model = editor.getModel();
  const doc = text.doc;
  if (!model || !doc) return undefined;
  const origin = { binding: "monaco" };
  let applyingRemote = false;
  let savedSelection: RelativeSelection | undefined;
  const decorations = editor.createDecorationsCollection();

  const shared = text.toString();
  if (model.getValue() !== shared) {
    applyingRemote = true;
    try {
      model.setValue(shared);
    } finally {
      applyingRemote = false;
    }
  }

  const saveSelection = () => {
    if (applyingRemote || editor.getModel() !== model) return;
    savedSelection = relativeSelection(editor, model, text);
  };

  const applyRemote = (event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (transaction.origin === origin) return;
    applyingRemote = true;
    try {
      let index = 0;
      const edits: monaco.editor.IIdentifiedSingleEditOperation[] = [];
      for (const operation of event.delta) {
        if (operation.retain !== undefined) {
          index += operation.retain;
        } else if (typeof operation.insert === "string") {
          const position = model.getPositionAt(index);
          edits.push({ range: monaco.Range.fromPositions(position, position), text: operation.insert });
          // Offsets below refer to the text before these edits, so inserted text is not counted.
        } else if (operation.delete !== undefined) {
          edits.push({
            range: monaco.Range.fromPositions(
              model.getPositionAt(index),
              model.getPositionAt(index + operation.delete)
            ),
            text: ""
          });
          index += operation.delete;
        }
      }
      model.applyEdits(edits);
      if (savedSelection && editor.getModel() === model) {
        const restored = absoluteSelection(model, text, savedSelection);
        if (restored) editor.setSelection(restored);
      }
    } finally {
      applyingRemote = false;
    }
    renderRemoteSelections();
  };

  const contentListener = model.onDidChangeContent((event) => {
    if (applyingRemote) return;
    doc.transact(() => {
      // Right to left, so earlier offsets stay valid.
      const changes = [...event.changes].sort((left, right) => right.rangeOffset - left.rangeOffset);
      for (const change of changes) {
        if (change.rangeLength > 0) text.delete(change.rangeOffset, change.rangeLength);
        if (change.text.length > 0) text.insert(change.rangeOffset, change.text);
      }
    }, origin);
  });

  const publishSelection = () => {
    if (editor.getModel() !== model) return;
    const selection = relativeSelection(editor, model, text);
    awareness.setLocalStateField(
      "selection",
      selection
        ? {
            anchor: Y.relativePositionToJSON(selection.anchor),
            head: Y.relativePositionToJSON(selection.head)
          }
        : null
    );
  };
  const selectionListener = editor.onDidChangeCursorSelection(publishSelection);
  const blurListener = editor.onDidBlurEditorText(() => awareness.setLocalStateField("selection", null));

  const boundModel: monaco.editor.ITextModel = model;
  function renderRemoteSelections() {
    const model = boundModel;
    if (editor.getModel() !== model) {
      decorations.clear();
      return;
    }
    const next: monaco.editor.IModelDeltaDecoration[] = [];
    awareness.getStates().forEach((value, clientId) => {
      if (clientId === doc?.clientID) return;
      const state = value as RemoteSelectionState;
      const anchor = readRelativePosition(state.selection?.anchor);
      const head = readRelativePosition(state.selection?.head);
      if (!anchor || !head) return;
      const selection = absoluteSelection(model, text, { anchor, head });
      if (!selection) return;
      const name = typeof state.user?.name === "string" ? state.user.name : "";
      if (!selection.isEmpty()) {
        next.push({
          range: selection,
          options: {
            className: `nuriteo-remote-selection nuriteo-remote-selection-${clientId}`,
            stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges
          }
        });
      }
      const headPosition = selection.getPosition();
      next.push({
        range: monaco.Range.fromPositions(headPosition, headPosition),
        options: {
          beforeContentClassName: `nuriteo-remote-cursor nuriteo-remote-cursor-${clientId}`,
          hoverMessage: name ? { value: name } : null,
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges
        }
      });
    });
    decorations.set(next);
    writeRemoteCursorStyles(awareness);
  }

  doc.on("beforeAllTransactions", saveSelection);
  text.observe(applyRemote);
  awareness.on("change", renderRemoteSelections);
  publishSelection();
  renderRemoteSelections();

  return {
    refresh: renderRemoteSelections,
    dispose() {
      doc.off("beforeAllTransactions", saveSelection);
      text.unobserve(applyRemote);
      awareness.off("change", renderRemoteSelections);
      contentListener.dispose();
      selectionListener.dispose();
      blurListener.dispose();
      decorations.clear();
      awareness.setLocalStateField("selection", null);
    }
  };
}

function relativeSelection(
  editor: monaco.editor.IStandaloneCodeEditor,
  model: monaco.editor.ITextModel,
  text: Y.Text
): RelativeSelection | undefined {
  const selection = editor.getSelection();
  if (!selection) return undefined;
  const anchorOffset = model.getOffsetAt(selection.getSelectionStart());
  const headOffset = model.getOffsetAt(selection.getPosition());
  return {
    anchor: Y.createRelativePositionFromTypeIndex(text, anchorOffset),
    head: Y.createRelativePositionFromTypeIndex(text, headOffset)
  };
}

function absoluteSelection(
  model: monaco.editor.ITextModel,
  text: Y.Text,
  selection: RelativeSelection
): monaco.Selection | undefined {
  const doc = text.doc;
  if (!doc) return undefined;
  const anchor = Y.createAbsolutePositionFromRelativePosition(selection.anchor, doc);
  const head = Y.createAbsolutePositionFromRelativePosition(selection.head, doc);
  if (!anchor || !head || anchor.type !== text || head.type !== text) return undefined;
  const anchorPosition = model.getPositionAt(anchor.index);
  const headPosition = model.getPositionAt(head.index);
  return new monaco.Selection(
    anchorPosition.lineNumber,
    anchorPosition.column,
    headPosition.lineNumber,
    headPosition.column
  );
}

function readRelativePosition(value: unknown): Y.RelativePosition | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return Y.createRelativePositionFromJSON(value);
  } catch {
    return undefined;
  }
}

/** One stylesheet colors and labels every remote cursor; names are CSS-escaped. */
function writeRemoteCursorStyles(awareness: Awareness): void {
  if (typeof document === "undefined") return;
  let element = document.getElementById(REMOTE_STYLE_ELEMENT_ID);
  if (!element) {
    element = document.createElement("style");
    element.id = REMOTE_STYLE_ELEMENT_ID;
    document.head.append(element);
  }
  const rules: string[] = [];
  awareness.getStates().forEach((value, clientId) => {
    const user = (value as RemoteSelectionState).user;
    const color = typeof user?.color === "string" && HEX_COLOR.test(user.color) ? user.color : DEFAULT_REMOTE_COLOR;
    const name = typeof user?.name === "string" ? user.name : "";
    rules.push(
      `.nuriteo-remote-selection-${clientId}{background-color:${color}33}`,
      `.nuriteo-remote-cursor-${clientId}{border-left:2px solid ${color}}`,
      `.nuriteo-remote-cursor-${clientId}::after{content:${cssString(name)};background-color:${color}}`
    );
  });
  const css = rules.join("\n");
  if (element.textContent !== css) element.textContent = css;
}

function cssString(value: string): string {
  const escaped = [...value]
    .map((character) =>
      /^[\p{L}\p{N} _.-]$/u.test(character) ? character : `\\${(character.codePointAt(0) ?? 0).toString(16)} `
    )
    .join("");
  return `"${escaped}"`;
}
