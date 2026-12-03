// Installation of the devtools instrumentation (no side effects on import).
// See install.ts to install it as early as possible.

import type { DevtoolsConfig } from "../../shared/types";
import { installConsole } from "./console";
import { installNetwork } from "./network";
import { installPerformance } from "./performance";
import { configure } from "./state";
import { installTraceListeners } from "./trace";
import { installTraceHooks } from "./trace-hooks";

let installed = false;

export function installDevtools(config?: DevtoolsConfig): void {
  if (config) configure(config);
  if (installed || typeof window === "undefined") return;
  installed = true;
  installNetwork();
  installConsole();
  installPerformance();
  installTraceListeners();
  installTraceHooks();
}

