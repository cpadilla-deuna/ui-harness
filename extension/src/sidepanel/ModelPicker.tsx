// Model selector for the session. The list comes from the server (`GET /models`),
// which asks the `claude` CLI, so it is loaded when the picker is first opened.

import { useEffect } from "react";
import type { ModelOption } from "../shared/types";

type Props = {
  /** Models offered by the server (empty until `onOpen` loads them). */
  models: ModelOption[];
  /** Chosen value; undefined = the CLI's default. */
  value?: string;
  /** Model `claude` reports it is running, to label the default. */
  running?: string;
  error?: string;
  /** Loads the list (idempotent): on mount, and again after a failure. */
  onOpen: () => void;
  onChange: (value?: string) => void;
  disabled?: boolean;
};

export function ModelPicker({ models, value, running, error, onOpen, onChange, disabled }: Props) {
  // On mount, so the options are there when the native dropdown opens; the
  // server caches the list, so this costs one request per panel.
  useEffect(() => {
    onOpen();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The server lists the default as a row of its own; here it is the empty value.
  const fallback = models.find((m) => m.value === "default");
  const choices = models.filter((m) => m.value !== "default");

  return (
    <select
      className="uih-model"
      value={value ?? ""}
      disabled={disabled}
      title={error ?? describe(models.find((m) => m.value === value) ?? fallback)}
      aria-label="Model"
      onFocus={onOpen}
      onMouseDown={onOpen}
      onChange={(e) => onChange(e.target.value || undefined)}
    >
      <option value="">{defaultLabel({ fallback, running, error })}</option>
      {/* A model saved earlier may not be in the list (other server, other repo). */}
      {value && !models.some((m) => m.value === value) && <option value={value}>{value}</option>}
      {choices.map((model) => (
        <option key={model.value} value={model.value}>
          {model.displayName}
        </option>
      ))}
    </select>
  );
}

interface DefaultLabelParams {
  fallback?: ModelOption;
  running?: string;
  error?: string;
}

function defaultLabel({ fallback, running, error }: DefaultLabelParams): string {
  if (error) return "Default (list unavailable)";
  if (fallback) return fallback.displayName;
  return running ? `Default · ${running}` : "Default";
}

const describe = (model?: ModelOption): string | undefined =>
  model && `${model.displayName} — ${model.description}`;
