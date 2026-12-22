export function firefoxManifest(base: {
  permissions: string[];
  background: { service_worker: string; type?: string };
  [key: string]: unknown;
}): Record<string, unknown>;
