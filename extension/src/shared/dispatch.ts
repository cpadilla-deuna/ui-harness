/** Reads an own key only: `map["constructor"]` must not reach `Object.prototype`. */
export function lookup<V>(map: Readonly<Record<string, V>>, key: string): V | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** A discriminated union member, identified by its `type`. */
export interface Typed {
  type: string;
}

/** One handler per `type` of the union `M`; each receives its own narrowed member. */
export type Handlers<M extends Typed, R> = {
  [K in M["type"]]: (message: Extract<M, { type: K }>) => R;
};

type AnyHandler<M, R> = (message: M) => R;

/** The only cast: TypeScript cannot correlate `message.type` with its handler's parameter. */
function handlerFor<M extends Typed, R>(handlers: object, message: M): AnyHandler<M, R> | undefined {
  return lookup(handlers as unknown as Record<string, AnyHandler<M, R>>, message.type);
}

/** Runs the handler for `message.type`; throws when the type has none. */
export function dispatch<M extends Typed, R>(handlers: Handlers<M, R>, message: M): R {
  const handler = handlerFor<M, R>(handlers, message);
  if (!handler) throw new Error(`Unknown message type: ${message.type}`);
  return handler(message);
}

/** Like `dispatch`, but the types without a handler are ignored. */
export function dispatchIfHandled<M extends Typed>(handlers: Partial<Handlers<M, void>>, message: M): void {
  handlerFor<M, void>(handlers, message)?.(message);
}
