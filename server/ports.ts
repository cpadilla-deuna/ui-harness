// Port allocation: several instances of the server coexist, one per repo, on
// 11000 and upwards (11000, 11001, …). The extension discovers them by probing
// that range and asking each one `GET /about` (see server/about.ts).

// BASE_PORT / PORT_SPAN live in the extension's shared types: clients probe the same range.
export { BASE_PORT, PORT_SPAN } from "../extension/src/shared/types";

const isAddrInUse = (err: unknown): boolean =>
  typeof err === "object" && err !== null && (err as { code?: string }).code === "EADDRINUSE";

export interface ServeOnFreePortOptions<R extends string = never> {
  serve: Omit<Bun.Serve.Options<undefined, R>, "port">;
  basePort: number;
  span: number;
}

/**
 * Serves on the first free port of `[basePort, basePort + span)`.
 * Any error other than EADDRINUSE (bad hostname, permissions) is rethrown.
 */
export function serveOnFreePort<R extends string = never>({
  serve,
  basePort,
  span,
}: ServeOnFreePortOptions<R>): Bun.Server<undefined> {
  for (let port = basePort; port < basePort + span; port++) {
    try {
      return Bun.serve({ ...serve, port } as Bun.Serve.Options<undefined, R>);
    } catch (err) {
      if (!isAddrInUse(err)) throw err;
    }
  }
  throw new Error(
    `No free port in ${basePort}-${basePort + span - 1}. Stop an instance or set PORT.`,
  );
}
