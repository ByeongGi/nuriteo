// HTTP/1.1 requests parsed by the llhttp build Node's http_parser binding uses (node-native.wasm),
// so the relay reads a guest's bytes exactly as a Node server would.
import { httpParserClasses } from "../../../node-layer/src/bindings/http-parser.ts";
import { Native } from "../../../node-layer/src/native.ts";

export type RequestHead = {
  readonly method: string;
  readonly target: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly keepAlive: boolean;
  readonly upgrade: boolean;
};

export type RequestEvents = {
  readonly head: (head: RequestHead) => void;
  readonly body: (chunk: Uint8Array) => void;
  readonly complete: () => void;
};

type ParserObject = Record<number, unknown> & {
  initialize(type: number, resource: object, maxHeaderSize: number, lenient: number): void;
  execute(data: Uint8Array): number | Error | undefined;
  close(): void;
};
type ParserClass = (new () => ParserObject) &
  Readonly<Record<"REQUEST" | "kOnHeaders" | "kOnHeadersComplete" | "kOnBody" | "kOnMessageComplete", number>>;

const MAX_HEADER_SIZE = 65_536;

/** Makes request parsers over one instance of node-native.wasm. */
export function requestParsers(module: WebAssembly.Module): (events: RequestEvents) => RequestParser {
  const classes = httpParserClasses(new Native(module), {
    newBuffer: (length) => new Uint8Array(length),
    maxHeaderSize: () => MAX_HEADER_SIZE,
    nowNs: () => performance.now() * 1e6
  });
  const Parser = classes.HTTPParser as unknown as ParserClass;
  return (events) => new RequestParser(Parser, classes.methods, events);
}

export class RequestParser {
  readonly #parser: ParserObject;

  constructor(Parser: ParserClass, methods: readonly string[], events: RequestEvents) {
    const parser = new Parser();
    parser.initialize(Parser.REQUEST, {}, MAX_HEADER_SIZE, 0);
    // llhttp flushes headers early when there are many; they arrive here before headers-complete.
    let flushed: string[] = [];
    let flushedUrl = "";
    parser[Parser.kOnHeaders] = (headers: string[], url: string) => {
      flushed.push(...headers);
      flushedUrl += url;
    };
    parser[Parser.kOnHeadersComplete] = (
      _major: number,
      _minor: number,
      headers: string[] | undefined,
      method: number,
      url: string | undefined,
      _status: unknown,
      _message: unknown,
      upgrade: boolean,
      keepAlive: boolean
    ) => {
      const raw = headers ?? flushed;
      const pairs: [string, string][] = [];
      for (let at = 0; at + 1 < raw.length; at += 2) pairs.push([raw[at] ?? "", raw[at + 1] ?? ""]);
      events.head({ method: methods[method] ?? "GET", target: url ?? flushedUrl, headers: pairs, keepAlive, upgrade });
      flushed = [];
      flushedUrl = "";
      return 0;
    };
    parser[Parser.kOnBody] = (chunk: Uint8Array) => events.body(chunk);
    parser[Parser.kOnMessageComplete] = () => events.complete();
    this.#parser = parser;
  }

  /** Feeds bytes; a parse error comes back as an `Error` with llhttp's code. */
  execute(bytes: Uint8Array): Error | undefined {
    const result = this.#parser.execute(bytes);
    return result instanceof Error ? result : undefined;
  }

  close(): void {
    this.#parser.close();
  }
}
