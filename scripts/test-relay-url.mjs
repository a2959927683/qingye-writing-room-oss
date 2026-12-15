import { strict as assert } from "node:assert";
import {
  assertOutboundUrlSafe,
  isPrivateOrReservedIp,
  normalizeBaseUrl,
} from "../server/src/modules/relay-url.ts";

function expectCode(fn, code, label) {
  assert.throws(
    fn,
    (err) => err && err.code === code,
    `Expected ${code} for ${label}`,
  );
}

async function expectCodeAsync(promise, code, label) {
  await assert.rejects(
    promise,
    (err) => err && err.code === code,
    `Expected ${code} for ${label}`,
  );
}

const origNodeEnv = process.env.NODE_ENV;
const origBlockPrivate = process.env.WRITE_BLOCK_PRIVATE_NET;
const origAllowMetadata = process.env.WRITE_ALLOW_PRIVATE_RELAY;

try {
  // 1. Default mode: allows localhost / private relay for local tools (e.g. Ollama)
  delete process.env.WRITE_BLOCK_PRIVATE_NET;
  delete process.env.WRITE_ALLOW_PRIVATE_RELAY;
  process.env.NODE_ENV = "production";

  assert.equal(normalizeBaseUrl("http://127.0.0.1:11434/v1/chat/completions"), "http://127.0.0.1:11434/v1");
  assert.equal(normalizeBaseUrl("http://localhost:11434/v1"), "http://localhost:11434/v1");
  await assertOutboundUrlSafe("http://127.0.0.1:11434/v1/models");

  // Still blocks cloud metadata / unroutable hosts in production by default
  expectCode(() => normalizeBaseUrl("http://169.254.169.254/v1"), "invalid_base_url", "AWS metadata");
  expectCode(() => normalizeBaseUrl("http://100.100.100.200/v1"), "invalid_base_url", "Alibaba metadata");

  // 2. Private network guard enabled: blocks loopback, RFC1918, CGNAT, ULA, IPv4-mapped, .local, .internal
  process.env.WRITE_BLOCK_PRIVATE_NET = "1";

  const blockedInputs = [
    "http://localhost:3150/v1",
    "http://sub.localhost/v1",
    "http://127.0.0.1:8080/v1",
    "http://127.255.0.1/v1",
    "http://[::1]:8080/v1",
    "http://[::ffff:127.0.0.1]/v1",
    "http://[::ffff:7f00:1]/v1",
    "http://2130706433/v1",
    "http://10.0.0.5/v1",
    "http://172.18.0.1:7890/v1",
    "http://192.168.1.2/v1",
    "http://100.64.0.1/v1",
    "http://198.18.0.1/v1",
    "http://ollama.local/v1",
    "http://service.internal/v1",
    "http://[fd12:3456:789a::1]/v1",
    "http://[fe80::1]/v1",
  ];
  for (const url of blockedInputs) {
    expectCode(() => normalizeBaseUrl(url), "private_relay_blocked", url);
    await expectCodeAsync(assertOutboundUrlSafe(url), "private_relay_blocked", url);
  }

  // Public IPs and hostnames pass normalizeBaseUrl
  assert.equal(normalizeBaseUrl("https://api.openai.com/v1"), "https://api.openai.com/v1");
  assert.equal(normalizeBaseUrl("https://1.1.1.1/v1"), "https://1.1.1.1/v1");

  // DNS resolution check blocks hostnames resolving to private IPs
  await expectCodeAsync(
    assertOutboundUrlSafe("https://rebind.example.com/v1/models", async () => [{ address: "127.0.0.1" }]),
    "private_relay_blocked",
    "DNS -> 127.0.0.1",
  );
  await expectCodeAsync(
    assertOutboundUrlSafe("https://dualstack.example.com/v1/models", async () => [
      { address: "93.184.216.34" },
      { address: "172.18.0.1" },
    ]),
    "private_relay_blocked",
    "DNS dualstack -> 172.18.0.1",
  );
  await expectCodeAsync(
    assertOutboundUrlSafe("https://v6.example.com/v1/models", async () => [{ address: "::ffff:10.0.0.1" }]),
    "private_relay_blocked",
    "DNS -> ::ffff:10.0.0.1",
  );

  // Public DNS resolution succeeds
  await assertOutboundUrlSafe("https://api.example.com/v1/models", async () => [{ address: "93.184.216.34" }]);

  // Boundary IP sanity checks
  assert.equal(isPrivateOrReservedIp("172.15.255.255"), false);
  assert.equal(isPrivateOrReservedIp("172.16.0.1"), true);
  assert.equal(isPrivateOrReservedIp("172.31.255.254"), true);
  assert.equal(isPrivateOrReservedIp("172.32.0.1"), false);
  assert.equal(isPrivateOrReservedIp("100.63.255.255"), false);
  assert.equal(isPrivateOrReservedIp("100.64.0.0"), true);
  assert.equal(isPrivateOrReservedIp("100.127.255.255"), true);
  assert.equal(isPrivateOrReservedIp("100.128.0.0"), false);

  console.log("ok: relay-url default local compatibility and WRITE_BLOCK_PRIVATE_NET SSRF protections verified");
} finally {
  if (origNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = origNodeEnv;
  if (origBlockPrivate === undefined) delete process.env.WRITE_BLOCK_PRIVATE_NET;
  else process.env.WRITE_BLOCK_PRIVATE_NET = origBlockPrivate;
  if (origAllowMetadata === undefined) delete process.env.WRITE_ALLOW_PRIVATE_RELAY;
  else process.env.WRITE_ALLOW_PRIVATE_RELAY = origAllowMetadata;
}
