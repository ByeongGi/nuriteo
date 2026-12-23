"use client";

import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITerminalOptions, type ITheme } from "@xterm/xterm";
import { useEffect, useRef } from "react";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

import {
  appendTerminalHistory,
  readTerminalHistory,
  writeTerminalHistory
} from "@/projects/_utils/terminal-history.ts";
import { TerminalLineEditor, type TerminalCompletion } from "@/projects/_utils/terminal-line-editor.ts";

interface Props {
  readonly output: string;
  /** Names the project whose command history this terminal shares and keeps. */
  readonly historyKey: string;
  readonly onClear: () => void;
  readonly onComplete: (before: string) => TerminalCompletion;
  readonly onInput: (data: string) => void;
  readonly onInterrupt: () => void;
  readonly onResize: (cols: number, rows: number) => void;
  readonly onRun: (command: string, history: readonly string[]) => Promise<void>;
  /** True when the shell needs more lines before the command can run (open quote, here-document, trailing |). */
  readonly continues: (command: string) => boolean;
  readonly sessionName: string;
}

const PROMPT = "\x1b[1;32m❯\x1b[0m ";
const CONTINUATION_PROMPT = "\x1b[2m>\x1b[0m ";
/** `history -c` also forgets the history this terminal keeps for the project. */
const CLEAR_HISTORY = /^history\s+-c\s*$/u;

export function ProjectTerminalView(props: Props) {
  const editorText = useMessages().projectPanels.editor;
  const { output } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const editorRef = useRef<TerminalLineEditor | null>(null);
  const propsRef = useRef(props);
  const outputRef = useRef(props.output);
  const renderedOutputLengthRef = useRef(0);
  propsRef.current = props;
  outputRef.current = props.output;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const terminal = new Terminal({ ...terminalOptions(), convertEol: true });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    guardRenderServiceDimensions(terminal);
    terminal.open(host);
    terminalRef.current = terminal;

    const historyKey = propsRef.current.historyKey;
    let history = readTerminalHistory(historyKey);
    const editor = new TerminalLineEditor({
      prompt: PROMPT,
      continuationPrompt: CONTINUATION_PROMPT,
      columns: () => terminal.cols,
      history: () => history,
      complete: (before) => propsRef.current.onComplete(before),
      continues: (command) => propsRef.current.continues(command)
    });
    editorRef.current = editor;

    const initialOutput = outputRef.current;
    if (initialOutput) terminal.write(initialOutput);
    renderedOutputLengthRef.current = initialOutput.length;
    apply(editor.resume());
    terminal.focus();

    const dataSubscription = terminal.onData((data) => {
      if (!editor.accepting) {
        if (data === "\u0003") propsRef.current.onInterrupt();
        else propsRef.current.onInput(data);
        return;
      }
      apply(editor.feed(data));
    });
    let disposed = false;
    const fit = () => {
      if (disposed) return;
      fitTerminal(terminal, fitAddon);
    };
    const resizeSubscription = terminal.onResize(({ cols, rows }) => propsRef.current.onResize(cols, rows));
    const updateTheme = () => {
      terminal.options.theme = terminalTheme();
    };
    const themeObserver = new MutationObserver(updateTheme);
    themeObserver.observe(document.documentElement, { attributeFilter: ["data-theme-mode"], attributes: true });
    const colorScheme = globalThis.matchMedia("(prefers-color-scheme: dark)");
    colorScheme.addEventListener("change", updateTheme);
    const resizeObserver = new ResizeObserver(() => fit());
    resizeObserver.observe(host);
    fit();
    const fitFrame = requestAnimationFrame(fit);

    function apply(result: ReturnType<TerminalLineEditor["feed"]>): void {
      if (result.clearScreen) {
        renderedOutputLengthRef.current = 0;
        propsRef.current.onClear();
      }
      if (result.output) terminal.write(result.output);
      if (result.command !== undefined) void executeCommand(result.command);
    }

    async function executeCommand(command: string) {
      // Read again first: another terminal tab of the project may have added commands meanwhile.
      history = CLEAR_HISTORY.test(command) ? [] : appendTerminalHistory(readTerminalHistory(historyKey), command);
      writeTerminalHistory(historyKey, history);
      renderedOutputLengthRef.current += `❯ ${command}\n`.length;
      try {
        await propsRef.current.onRun(command, history);
      } finally {
        if (!disposed) {
          terminal.write("\r\n");
          apply(editor.resume());
          terminal.focus();
        }
      }
    }

    return () => {
      disposed = true;
      cancelAnimationFrame(fitFrame);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      colorScheme.removeEventListener("change", updateTheme);
      resizeSubscription.dispose();
      dataSubscription.dispose();
      terminal.dispose();
      terminalRef.current = null;
      editorRef.current = null;
    };
  }, []);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    const renderedLength = renderedOutputLengthRef.current;
    if (output.length < renderedLength) {
      terminal.reset();
      terminal.write(output);
      if (editorRef.current?.accepting) terminal.write(editorRef.current.redraw());
      renderedOutputLengthRef.current = output.length;
      return;
    }
    const nextOutput = output.slice(renderedLength);
    if (nextOutput) terminal.write(nextOutput);
    renderedOutputLengthRef.current = output.length;
  }, [output]);

  // The fit counts rows over the host's whole height, so the padding is on its parent.
  return (
    <div className="flex min-h-0 flex-1 bg-surface px-3 py-2">
      <div
        ref={hostRef}
        className="min-w-0 flex-1 overflow-hidden"
        role="application"
        aria-label={formatMessage(editorText.terminalLabel, { name: props.sessionName })}
      />
    </div>
  );
}

/** What both Studio terminals share: the editor's font, a thin cursor, and the theme's colors. */
export function terminalOptions(): ITerminalOptions {
  return {
    allowTransparency: false,
    cursorBlink: true,
    cursorInactiveStyle: "outline",
    cursorStyle: "bar",
    cursorWidth: 2,
    fontFamily:
      getComputedStyle(document.documentElement).getPropertyValue("--n-font-family-mono").trim() || "monospace",
    fontSize: 13,
    lineHeight: 1.4,
    // Programs also pick colors outside the 16; xterm shifts any that would be hard to read here.
    minimumContrastRatio: 4.5,
    scrollback: 5_000,
    theme: terminalTheme()
  };
}

export function terminalTheme(): ITheme {
  const styles = getComputedStyle(document.documentElement);
  const color = (name: string) => styles.getPropertyValue(`--n-color-${name}`).trim();
  return {
    black: color("terminal-black"),
    red: color("terminal-red"),
    green: color("terminal-green"),
    yellow: color("terminal-yellow"),
    blue: color("terminal-blue"),
    magenta: color("terminal-magenta"),
    cyan: color("terminal-cyan"),
    white: color("terminal-white"),
    brightBlack: color("terminal-bright-black"),
    brightRed: color("terminal-bright-red"),
    brightGreen: color("terminal-bright-green"),
    brightYellow: color("terminal-bright-yellow"),
    brightBlue: color("terminal-bright-blue"),
    brightMagenta: color("terminal-bright-magenta"),
    brightCyan: color("terminal-bright-cyan"),
    brightWhite: color("terminal-bright-white"),
    background: color("bg-surface"),
    cursor: color("action-primary"),
    cursorAccent: color("bg-surface"),
    foreground: color("fg-default"),
    selectionBackground: `${color("terminal-blue")}55`
  };
}

const EMPTY_RENDER_DIMENSIONS = {
  css: { canvas: { width: 0, height: 0 }, cell: { width: 0, height: 0 } },
  device: {
    canvas: { width: 0, height: 0 },
    cell: { width: 0, height: 0 },
    char: { width: 0, height: 0, left: 0, top: 0 }
  }
};

export function guardRenderServiceDimensions(terminal: Terminal): void {
  const instantiation = (
    terminal as unknown as {
      _core?: { _instantiationService?: { createInstance: (...args: unknown[]) => unknown } };
    }
  )._core?._instantiationService;
  if (
    !instantiation ||
    (Object.hasOwn(instantiation, "createInstance") &&
      (instantiation as { __nuriteoPatched?: boolean }).__nuriteoPatched)
  )
    return;
  const original = instantiation.createInstance.bind(instantiation);
  instantiation.createInstance = (...args: unknown[]) => {
    const instance = original(...args);
    guardCreatedRenderService(instance);
    return instance;
  };
  (instantiation as { __nuriteoPatched?: boolean }).__nuriteoPatched = true;
}

function guardCreatedRenderService(instance: unknown): void {
  if (!instance || typeof instance !== "object") return;
  const service = instance as { _renderer?: { value?: unknown } };
  if (!service._renderer || Object.hasOwn(service, "dimensions")) return;
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), "dimensions");
  if (!descriptor?.get) return;
  // The render service is created during open(), and xterm 5.5 emits
  // onDimensionsChange before `_renderer.value` exists. Viewport.syncScrollArea
  // then throws on the stock getter.
  Object.defineProperty(service, "dimensions", {
    configurable: true,
    get() {
      if (!service._renderer?.value) return EMPTY_RENDER_DIMENSIONS;
      return descriptor.get!.call(service);
    }
  });
}

export function fitTerminal(terminal: Terminal, fitAddon: FitAddon): void {
  const element = terminal.element;
  if (!element?.isConnected || element.clientWidth < 2 || element.clientHeight < 2) return;
  const renderService = (
    terminal as unknown as {
      _core?: { _renderService?: { _renderer?: { value?: unknown } } };
    }
  )._core?._renderService;
  if (!renderService?._renderer?.value) return;
  try {
    fitAddon.fit();
  } catch {
    // A resize that races renderer disposal should not surface as a page error.
  }
}
