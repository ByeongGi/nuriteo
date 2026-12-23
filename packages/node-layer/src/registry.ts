/** Thrown when guest code reaches a binding member this layer does not provide yet. */
export class BindingNotImplementedError extends Error {
  readonly code = "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED";
  readonly binding: string;
  readonly member: string;

  constructor(binding: string, member: string, reason?: string) {
    super(
      `internalBinding('${binding}').${member} is not implemented by the node layer${reason === undefined ? "" : `: ${reason}`}`
    );
    this.name = "BindingNotImplementedError";
    this.binding = binding;
    this.member = member;
  }
}

export type BindingObject = Record<string, unknown>;

/**
 * `implemented`: members not in the object are gaps, which `gaps` explains when the binding is partial.
 * `stub`: the binding is left for a later unit; `members` holds only what Node's modules read while
 * loading (constants, classes to extend).
 */
export type BindingSpec =
  | { readonly kind: "implemented"; readonly create: () => BindingObject; readonly gaps?: string }
  | { readonly kind: "stub"; readonly reason: string; readonly members?: () => BindingObject };

/** Each binding's members as the guest read them, for tests and gap reports. */
export type BindingUse = {
  readonly touched: ReadonlyMap<string, ReadonlySet<string>>;
  readonly missing: ReadonlyMap<string, ReadonlySet<string>>;
};

/** A function that throws a named not-implemented error when called or constructed. */
export function notImplemented(binding: string, member: string, reason?: string): () => never {
  return function notImplementedMember(): never {
    throw new BindingNotImplementedError(binding, member, reason);
  };
}

const PASS_THROUGH = new Set(["then", "toJSON", "constructor", "prototype", "__proto__"]);

/**
 * Hands out bindings by name. A read of an absent member yields a throwing stub, so destructuring
 * at module load succeeds and the call site names the gap. Every member read is recorded.
 */
export class BindingRegistry {
  readonly #specs: ReadonlyMap<string, BindingSpec>;
  readonly #loaded = new Map<string, BindingObject>();
  readonly #touched = new Map<string, Set<string>>();
  readonly #missing = new Map<string, Set<string>>();

  constructor(specs: ReadonlyMap<string, BindingSpec>) {
    this.#specs = specs;
  }

  get(name: string): BindingObject {
    const loaded = this.#loaded.get(name);
    if (loaded !== undefined) return loaded;
    const spec = this.#specs.get(name);
    if (spec === undefined) throw new BindingNotImplementedError(name, "<binding>", "no such binding");
    const touched = new Set<string>();
    const missing = new Set<string>();
    this.#touched.set(name, touched);
    this.#missing.set(name, missing);
    const target = spec.kind === "implemented" ? spec.create() : (spec.members?.() ?? {});
    const reason = spec.kind === "stub" ? spec.reason : spec.gaps;
    const binding = new Proxy(target, {
      get(object, prop, receiver) {
        if (typeof prop === "symbol") return Reflect.get(object, prop, receiver);
        touched.add(prop);
        if (prop in object || PASS_THROUGH.has(prop)) return Reflect.get(object, prop, receiver);
        missing.add(prop);
        return notImplemented(name, prop, reason);
      }
    });
    this.#loaded.set(name, binding);
    return binding;
  }

  use(): BindingUse {
    return { touched: this.#touched, missing: this.#missing };
  }
}
