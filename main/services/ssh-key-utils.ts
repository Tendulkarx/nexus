import * as path from "path";

export function sanitizeSshKeyName(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^\w.-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 80);
  return cleaned || "ssh-key";
}

export function uniqueSshKeyBase(
  name: string,
  exists: (candidate: string) => boolean,
): string {
  const base = sanitizeSshKeyName(name);
  if (!exists(base)) return base;
  for (let n = 2; n < 10000; n++) {
    const candidate = `${base}-${n}`;
    if (!exists(candidate)) return candidate;
  }
  throw new Error("Could not find an available SSH key name");
}

export function parseSshKeyFingerprint(output: string): string {
  const first = output
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) throw new Error("ssh-keygen did not return a fingerprint");
  const parts = first.split(/\s+/);
  return parts[1] && parts[1].includes(":") ? parts[1] : first;
}

export function publicKeyPathFor(privateKeyPath: string): string {
  return `${privateKeyPath}.pub`;
}

export function isManagedKeyPath(keyPath: string, managedDir: string): boolean {
  const relative = path.relative(path.resolve(managedDir), path.resolve(keyPath));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}
