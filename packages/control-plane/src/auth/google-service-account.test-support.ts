/** Test-only: a freshly generated service-account key file, so no real key is ever committed. */

let cachedPem: string | undefined;

async function privateKeyPem(): Promise<string> {
  if (cachedPem) return cachedPem;
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer
  );
  const base64 = btoa(String.fromCharCode(...der));
  cachedPem = `-----BEGIN PRIVATE KEY-----\n${base64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
  return cachedPem;
}

export async function fakeServiceAccountJson(
  overrides: Record<string, unknown> = {}
): Promise<string> {
  return JSON.stringify({
    type: "service_account",
    project_id: "demo-project",
    private_key_id: "kid-1",
    private_key: await privateKeyPem(),
    client_email: "svc@demo-project.iam.gserviceaccount.com",
    token_uri: "https://oauth2.googleapis.com/token",
    ...overrides,
  });
}
