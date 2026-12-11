import type { DatabaseEngine, ProviderCode } from './enums';

/**
 * Capability declaration for a provider adapter. Cloudbase never exposes a
 * feature in its UI or API unless the selected provider declares support.
 */
export interface ProviderCapabilities {
  code: ProviderCode;
  displayName: string;
  /** Resource family the provider offers. */
  kind: 'database' | 'object-storage';
  engines: DatabaseEngine[];
  /** Supabase-style: the provider manages a whole platform project, not a bare database instance. */
  platformManagedProject: boolean;
  supportsCreate: boolean;
  supportsDelete: boolean;
  supportsUpdate: boolean;
  supportsMetrics: boolean;
  supportsManualBackup: boolean;
  supportsBackupRestore: boolean;
  supportsPointInTimeRecovery: boolean;
  supportsDatabaseUsers: boolean;
  supportsNetworkAccessRules: boolean;
  supportsCredentialRotation: boolean;
  supportsAuthIntegration: boolean;
  supportsRealtime: boolean;
  supportsObjectStorage: boolean;
  /** Notes shown to administrators and in documentation (limits, caveats). */
  notes: string[];
}

export type CapabilityKey = Exclude<keyof ProviderCapabilities, 'code' | 'displayName' | 'kind' | 'engines' | 'notes'>;

export function hasCapability(capabilities: ProviderCapabilities, key: CapabilityKey): boolean {
  return capabilities[key] === true;
}
