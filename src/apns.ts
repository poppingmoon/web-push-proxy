import { decodeBase64, encodeBase64 } from "hono/utils/encode";
import { decodeJwt, SignJWT } from "jose";

import { fetchWithRetry } from "./fetch-with-retry";

// https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
export async function sendNotification(
  account: string,
  body: ArrayBuffer,
  deviceToken: string,
  env: Cloudflare.Env,
): Promise<void> {
  const bundleId = env.APPLE_BUNDLE_ID;

  const endpoint = `https://api.push.apple.com/3/device/${deviceToken}`;
  const providerToken = await getProviderToken(env);
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${providerToken}`,
    "apns-topic": bundleId,
    "apns-push-type": "alert",
  };
  const request = {
    method: "POST",
    headers,
    body: JSON.stringify({
      aps: {
        alert: {
          title: "🔔",
        },
        sound: "default",
        "mutable-content": 1,
      },
      account: account,
      payload: encodeBase64(body),
    }),
  };

  const response = await fetchWithRetry(endpoint, request);

  if (response.status === 403) {
    let reason: string | undefined;
    try {
      const body = await response.json();
      if (
        typeof body === "object" &&
        body !== null &&
        "reason" in body &&
        typeof body.reason === "string"
      ) {
        reason = body.reason;
      }
    } catch {}

    switch (reason) {
      case "ExpiredProviderToken":
      case "InvalidProviderToken": {
        const providerToken = await getProviderToken(env, {
          forceRefresh: true,
        });
        const response = await fetchWithRetry(
          endpoint,
          {
            ...request,
            headers: {
              ...headers,
              authorization: `Bearer ${providerToken}`,
            },
          },
        );
        if (response.ok) {
          return;
        } else {
          throw { status: response.status };
        }
      }
      default:
        throw { status: response.status };
    }
  } else if (!response.ok) {
    throw { status: response.status };
  }
}

// https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns#Create-and-encrypt-your-JSON-token
async function getProviderToken(
  env: Cloudflare.Env,
  options: { forceRefresh: boolean } = { forceRefresh: false },
): Promise<string> {
  if (options.forceRefresh) {
    await deleteCachedProviderToken(env);
  } else {
    const cachedToken = await getCachedProviderToken(env);
    if (typeof cachedToken === "string") {
      try {
        const { iat } = decodeJwt(cachedToken);
        const now = Math.trunc(Date.now() / 1000);
        // Use the cached token if it was created in the last 30 minutes.
        if (iat && now - 30 * 60 < iat && iat < now + 60) {
          return cachedToken;
        }
      } catch {}
    }
  }

  const pem = env.APPLE_ENCRYPTION_KEY;
  const keyId = env.APPLE_ENCRYPTION_KEY_ID;
  const teamId = env.APPLE_TEAM_ID;

  const encryptionKeyBase64 = pem
    .replaceAll("\\n", "")
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "");
  const encryptionKey = await crypto.subtle.importKey(
    "pkcs8",
    decodeBase64(encryptionKeyBase64),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );

  const token = await new SignJWT()
    .setProtectedHeader({ "alg": "ES256", kid: keyId })
    .setIssuedAt()
    .setIssuer(teamId)
    .sign(encryptionKey);

  await setCachedProviderToken(env, token);

  return token;
}

const appleProviderTokenCacheKey = "appleProviderToken";

async function getCachedProviderToken(
  env: Cloudflare.Env,
): Promise<string | null> {
  try {
    return await env.KV.get(appleProviderTokenCacheKey);
  } catch {
    return null;
  }
}

async function setCachedProviderToken(
  env: Cloudflare.Env,
  token: string,
): Promise<void> {
  try {
    await env.KV.put(appleProviderTokenCacheKey, token, {
      expirationTtl: 30 * 60,
    });
  } catch {}
}

async function deleteCachedProviderToken(
  env: Cloudflare.Env,
): Promise<void> {
  try {
    await env.KV.delete(appleProviderTokenCacheKey);
  } catch {}
}
