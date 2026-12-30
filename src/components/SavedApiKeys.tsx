import { useState } from "react";
import type { InstanceInfo } from "@/state/store";
import { t } from "@/lib/i18n";
import { pill } from "./account-pill";
import { ApiKeyEngineManage, apiKeySection, EngineSetup, hasSavedApiKey, isApiKeyEngine } from "./EngineSetup";

export function savedKeyEngines(instances: readonly InstanceInfo[]): InstanceInfo[] {
  const keys = new Set<string>();
  return instances.filter((instance) => {
    if (!hasSavedApiKey(instance)) return false;
    const key = apiKeySection(instance) ?? instance.instanceId;
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  });
}

const ADDABLE_KEY_ENGINES: ReadonlySet<string> = new Set(["openai", "claudeApi", "xaiApi"]);

function addable(instance: InstanceInfo): boolean {
  return ADDABLE_KEY_ENGINES.has(instance.instanceId) && isApiKeyEngine(instance) && !instance.policy && !instance.snapshot.authenticationUnavailableReason;
}

export function keyEngines(instances: readonly InstanceInfo[]): InstanceInfo[] {
  const saved = savedKeyEngines(instances);
  const held = new Set(saved.map((instance) => apiKeySection(instance) ?? instance.instanceId));
  const missing = instances.filter((instance) => addable(instance) && !hasSavedApiKey(instance) && !held.has(apiKeySection(instance) ?? instance.instanceId));
  return [...saved, ...missing];
}

export function SavedApiKeys({ instances }: { instances: readonly InstanceInfo[] }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <ul data-saved-api-keys className="divide-y divide-hairline/40 rounded-xl bg-card">
      {instances.map((instance) => {
        const expanded = open === instance.instanceId;
        return (
          <li key={instance.instanceId} data-saved-api-key={instance.instanceId} className="px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="truncate text-[13px] text-ink">{instance.displayName}</div>
                <div className="text-[12px] text-ink-secondary">{t("model.apiKeyHint")}</div>
              </div>
              <button type="button" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : instance.instanceId)} className={pill}>
                {expanded ? t("common.close") : t(hasSavedApiKey(instance) ? "keys.change" : "connectors.addKey")}
              </button>
            </div>
            {expanded && (hasSavedApiKey(instance)
              ? <ApiKeyEngineManage instance={instance} className="mt-3" />
              : <EngineSetup instance={instance} className="mt-3" />)}
          </li>
        );
      })}
    </ul>
  );
}
