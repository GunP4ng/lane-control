import { ModelSpecError, type HarnessAdapter, type HarnessName, type PaneInfo, type ParsedModel } from "../types.ts";
import { agyAdapter } from "./agy.ts";
import { codexAdapter } from "./codex.ts";
import { ompAdapter } from "./omp.ts";
import { omoAdapter } from "./omo.ts";

/**
 * Explicit-prefix adapters come first; omo handles `omo:*` as well as bare legacy model IDs.
 */
export const ADAPTERS: readonly HarnessAdapter[] = [agyAdapter, codexAdapter, ompAdapter, omoAdapter];

export function getAdapter(name: HarnessName): HarnessAdapter {
  const found = ADAPTERS.find((adapter) => adapter.name === name);
  if (!found) throw new Error(`unknown harness: ${name}`);
  return found;
}

export function resolveAdapterForModel(spec: string): { adapter: HarnessAdapter; parsed: ParsedModel } {
  for (const adapter of ADAPTERS) {
    const parsed = adapter.parseModel(spec);
    if (parsed) return { adapter, parsed };
  }
  throw new ModelSpecError(`LAUNCH_REFUSED unsupported model specification: ${spec}`);
}

export function detectAdapterForPane(
  pane: PaneInfo | null,
  explicit?: HarnessName,
): HarnessAdapter {
  if (explicit) return getAdapter(explicit);
  const agent = pane?.agent?.toLowerCase();
  if (agent) {
    const found = ADAPTERS.find((adapter) => adapter.herdrAgents.includes(agent));
    if (found) return found;
  }
  // Default to omo when herdr agent metadata is absent.
  return omoAdapter;
}
