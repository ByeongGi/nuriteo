// The url binding over the worker's WHATWG URL parser, reporting ada's component offsets.
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";

const OMITTED = 0xffffffff;
/** ada::scheme::type. */
const SCHEME_TYPE: Readonly<Record<string, number>> = {
  "http:": 0,
  "https:": 2,
  "ws:": 3,
  "ftp:": 4,
  "wss:": 5,
  "file:": 6
};
const SETTERS = [
  "protocol",
  "host",
  "hostname",
  "port",
  "username",
  "password",
  "pathname",
  "search",
  "hash",
  "href"
] as const;

export function urlBinding(rt: Runtime): BindingObject {
  const HostURL = rt.host.URL;
  const components = new Uint32Array(9);

  /** Fills urlComponents the way ada's url_aggregator does and returns the href. */
  const publish = (url: URL): string => {
    const { href } = url;
    const protocolEnd = url.protocol.length;
    let usernameEnd = protocolEnd;
    let hostStart = protocolEnd;
    let hostEnd = protocolEnd;
    let pathStart = protocolEnd;
    if (href.startsWith("//", protocolEnd)) {
      usernameEnd = protocolEnd + 2 + url.username.length;
      const at = url.username !== "" || url.password !== "" ? href.indexOf("@", protocolEnd + 2) : -1;
      hostStart = at >= 0 ? at : usernameEnd;
      hostEnd = (at >= 0 ? at + 1 : hostStart) + url.hostname.length;
      pathStart = hostEnd + (url.port === "" ? 0 : 1 + url.port.length);
    }
    const hashStart = url.hash !== "" ? href.length - url.hash.length : href.endsWith("#") ? href.length - 1 : OMITTED;
    // A '?' inside the path or credentials is always percent-encoded in href.
    const query = href.indexOf("?", pathStart);
    const searchStart = query >= 0 && query < (hashStart === OMITTED ? href.length : hashStart) ? query : OMITTED;
    components.set([
      protocolEnd,
      usernameEnd,
      hostStart,
      hostEnd,
      url.port === "" ? OMITTED : Number(url.port),
      pathStart,
      searchStart,
      hashStart,
      SCHEME_TYPE[url.protocol] ?? 1
    ]);
    return href;
  };

  const invalid = (input: string, base: string | undefined): Error => {
    const errors = Object(requireBuiltin(rt, "internal/errors"));
    const Ctor: unknown = Reflect.get(Object(Reflect.get(errors, "codes")), "ERR_INVALID_URL");
    const made: unknown =
      typeof Ctor === "function" ? Reflect.construct(Ctor, base === undefined ? [input] : [input, base]) : undefined;
    return made instanceof Error ? made : new TypeError("Invalid URL");
  };

  const parse = (input: string, base: string | undefined): URL | undefined => {
    try {
      return base === undefined ? new HostURL(input) : new HostURL(input, base);
    } catch {
      return undefined;
    }
  };

  return {
    urlComponents: components,
    parse(input: string, base: string | undefined, raise: boolean): string | undefined {
      const url = parse(input, base);
      if (url === undefined) {
        if (raise) throw invalid(input, base);
        return undefined;
      }
      return publish(url);
    },
    canParse: (input: string, base?: string) => parse(input, base) !== undefined,
    update(href: string, action: number, value: string): string | false {
      const url = new HostURL(href);
      const setter = SETTERS[action];
      if (setter === undefined) return false;
      try {
        // The WHATWG href setter throws on a URL that does not parse (ada's set_href returns false);
        // a valid one that serializes to the current href is still a success.
        url[setter] = value;
      } catch {
        return false;
      }
      return publish(url);
    },
    format(href: string, hash: boolean, _unicode: boolean, search: boolean, auth: boolean): string {
      const url = new HostURL(href);
      if (!hash) url.hash = "";
      if (!search) url.search = "";
      if (!auth) {
        url.username = "";
        url.password = "";
      }
      return url.href;
    },
    pathToFileURL(path: string, _windows: boolean, hostname?: string): string {
      const escaped = path.replace(
        /[%\\\n\r\t]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`
      );
      const url = new HostURL("file://");
      if (hostname !== undefined) url.hostname = hostname;
      url.pathname = escaped.replace(/\?/g, "%3F").replace(/#/g, "%23");
      return publish(url);
    },
    domainToASCII(domain: string): string {
      return parse(`ws://${domain}`, undefined)?.hostname ?? "";
    },
    domainToUnicode: (domain: string) => domain,
    getOrigin: (href: string) => new HostURL(href).origin
  };
}
