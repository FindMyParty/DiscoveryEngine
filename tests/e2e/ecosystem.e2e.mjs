// End-to-end check of US-018: Gateway → Profile → Discovery → Match, with real services.
// Prerequisite: Gateway (3000), Profile (3001), Match (3003) and Discovery (3004) running,
// each started by its own start.sh, sharing one RabbitMQ. Run with `npm run test:e2e`.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const GATEWAY_URL = process.env.E2E_GATEWAY_URL ?? "http://localhost:3000";
const DISCOVERY_URL = process.env.E2E_DISCOVERY_URL ?? "http://localhost:3004";
const RABBITMQ_API_URL = process.env.E2E_RABBITMQ_API_URL ?? "http://localhost:15672/api";
const RABBITMQ_AUTHORIZATION = `Basic ${Buffer.from("guest:guest").toString("base64")}`;
const REPLENISH_COOLDOWN_MS = Number(process.env.E2E_REPLENISH_COOLDOWN_SECONDS ?? 60) * 1_000;
const SERVICE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const POLL_INTERVAL_MS = 500;
const EVENT_TIMEOUT_MS = 15_000;
const QUIET_PERIOD_MS = 4_000;
const SUGGESTION_COUNT = 50;
const PASSWORD = "Senha-e2e-123";
const RUN_ID = Date.now();

const OBSERVERS = {
  suggestions: { queue: `e2e.${RUN_ID}.suggestions`, exchange: "suggestion", routingKey: "discovery.suggestion.created" },
  triggered: { queue: `e2e.${RUN_ID}.triggered`, exchange: "discovery.events", routingKey: "discovery.discovery.triggered" },
  depleted: { queue: `e2e.${RUN_ID}.depleted`, exchange: "match", routingKey: "match.suggestion.depleted" },
};
const observed = { suggestions: [], triggered: [], depleted: [] };
const results = [];

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function check(description, passed, detail = "") {
  results.push({ description, passed });
  console.log(`${passed ? "  PASS" : "  FAIL"}  ${description}${detail ? `  (${detail})` : ""}`);
}

async function request(url, { method = "GET", token, body, headers = {} } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const rabbit = (resource, options = {}) =>
  request(`${RABBITMQ_API_URL}${resource}`, { ...options, headers: { authorization: RABBITMQ_AUTHORIZATION } });

async function createObservers() {
  for (const { queue, exchange, routingKey } of Object.values(OBSERVERS)) {
    await rabbit(`/queues/%2F/${queue}`, { method: "PUT", body: { durable: false, auto_delete: false } });
    await rabbit(`/bindings/%2F/e/${exchange}/q/${queue}`, { method: "POST", body: { routing_key: routingKey } });
  }
}

async function deleteObservers() {
  for (const { queue } of Object.values(OBSERVERS)) {
    await rabbit(`/queues/%2F/${queue}`, { method: "DELETE" });
  }
}

async function drainObservers() {
  for (const [name, { queue }] of Object.entries(OBSERVERS)) {
    const { body } = await rabbit(`/queues/%2F/${queue}/get`, {
      method: "POST",
      body: { count: 500, ackmode: "ack_requeue_false", encoding: "auto" },
    });
    for (const message of body ?? []) observed[name].push(JSON.parse(message.payload));
  }
}

async function waitFor(description, predicate, timeoutMs = EVENT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await drainObservers();
    const value = await predicate();
    if (value) return value;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

function discoverySql(query) {
  return execFileSync(
    "docker",
    ["compose", "exec", "-T", "postgres", "psql", "-U", "user", "-d", "discovery_engine", "-tA", "-F", "|", "-c", query],
    { cwd: SERVICE_ROOT, encoding: "utf8" },
  ).trim();
}

async function register(name) {
  const { status, body } = await request(`${GATEWAY_URL}/auth/register`, {
    method: "POST",
    body: { email: `${name}-${RUN_ID}@e2e.findmyparty.test`, password: PASSWORD },
  });
  if (status !== 201) throw new Error(`register ${name} → ${status} ${JSON.stringify(body)}`);
  return body.accessToken;
}

async function createProfile(token, profile) {
  const { status, body } = await request(`${GATEWAY_URL}/profile/profiles`, { method: "POST", token, body: profile });
  if (status !== 201) throw new Error(`create profile → ${status} ${JSON.stringify(body)}`);
  return body.data.id;
}

async function getSuggestions(token) {
  const { status, body } = await request(`${GATEWAY_URL}/match/suggestions?count=${SUGGESTION_COUNT}`, { token });
  if (status !== 200) throw new Error(`suggestions → ${status} ${JSON.stringify(body)}`);
  return body.data;
}

const swipe = (token, targetId, liked) =>
  request(`${GATEWAY_URL}/match/swipes`, { method: "POST", token, body: { targetId, liked } });

const updateProfile = (token, id, changes) =>
  request(`${GATEWAY_URL}/profile/profiles/${id}`, { method: "PUT", token, body: changes });

const lastSuggestionFor = (profileId) =>
  observed.suggestions.filter((event) => event.profileId === profileId).at(-1);

const suggestionsSince = (index, profileId) =>
  observed.suggestions.slice(index).filter((event) => event.profileId === profileId);

async function queueDepths() {
  const container = execFileSync("docker", ["ps", "--filter", "publish=5672", "--format", "{{.Names}}"], { encoding: "utf8" }).trim().split("\n")[0];
  const output = execFileSync("docker", ["exec", container, "rabbitmqctl", "list_queues", "-q", "name", "messages"], { encoding: "utf8" });
  return output.trim().split("\n").map((line) => line.trim().split(/\s+/)).filter(([name]) => name);
}

async function main() {
  console.log(`E2E run ${RUN_ID}`);
  const health = await request(`${DISCOVERY_URL}/health`);
  check("Discovery /health ok (postgres, rabbitmq, otel)", health.status === 200, JSON.stringify(health.body));
  await createObservers();

  console.log("\n1. Register A, B, C and create their profiles");
  const tokens = { A: await register("alice"), B: await register("bruno"), C: await register("carla") };
  const ids = {};
  ids.A = await createProfile(tokens.A, { name: "Alice Mestre", isDM: true, isPlayer: false, experience: "veteran", latitude: -23.5505, longitude: -46.6333 });
  await waitFor("trigger for A", () => observed.triggered.some((event) => event.profileId === ids.A));
  ids.B = await createProfile(tokens.B, { name: "Bruno Bardo", isRemote: true, experience: "intermediate", latitude: -23.5614, longitude: -46.6559 });
  await waitFor("suggestions for B", () => lastSuggestionFor(ids.B));
  ids.C = await createProfile(tokens.C, { name: "Carla Clériga", experience: "beginner" });
  await waitFor("suggestions for C", () => lastSuggestionFor(ids.C));
  const copies = discoverySql(`select count(*) from profiles where id in ('${ids.A}','${ids.B}','${ids.C}') and is_active`);
  check("Discovery copied the three active profiles", copies === "3", `rows=${copies}`);
  check("B (created after A) received A", lastSuggestionFor(ids.B).suggestions.includes(ids.A));
  check("C received B and A, newest first", JSON.stringify(lastSuggestionFor(ids.C).suggestions.slice(0, 2)) === JSON.stringify([ids.B, ids.A]));

  console.log("\n2. Suggestions reach the Match (A's list starts empty → depleted → replenished)");
  const firstForA = await getSuggestions(tokens.A);
  const replenishStartedAt = Date.now();
  await waitFor("depleted for A", () => observed.depleted.some((event) => event.profileId === ids.A));
  check("Match published match.suggestion.depleted for A's empty list", true, `first GET returned ${firstForA.length}`);
  await waitFor("replenished suggestions for A", () => lastSuggestionFor(ids.A));
  const listForA = await waitFor("A's list in Match", async () => {
    const list = await getSuggestions(tokens.A);
    return list.length > 0 ? list : null;
  });
  check("GET /match/suggestions for A returns B", listForA.includes(ids.B), JSON.stringify(listForA));
  const listForB = await getSuggestions(tokens.B);
  check("GET /match/suggestions for B returns A", listForB.includes(ids.A), JSON.stringify(listForB));

  console.log("\n3. Mutual like A ↔ B → match");
  const triggeredBefore = observed.triggered.length;
  const suggestionsBeforeMatch = observed.suggestions.length;
  const likeStatuses = [(await swipe(tokens.A, ids.B, true)).status, (await swipe(tokens.B, ids.A, true)).status];
  check("Both likes accepted (202)", likeStatuses.every((status) => status === 202), likeStatuses.join(","));
  const matchRow = await waitFor("match row in Discovery", () => discoverySql(`select count(*) from matches where '${ids.A}' in (profile_id_1, profile_id_2) and '${ids.B}' in (profile_id_1, profile_id_2)`) === "1");
  check("Discovery stored the A-B match", matchRow === true);
  const likes = discoverySql(`select count(*) from swipes where liked and ((requester_id='${ids.A}' and target_id='${ids.B}') or (requester_id='${ids.B}' and target_id='${ids.A}'))`);
  check("Discovery stored both likes", likes === "2", `rows=${likes}`);
  await waitFor("two triggers after match", () => {
    const after = observed.triggered.slice(triggeredBefore).map((event) => event.profileId);
    return after.includes(ids.A) && after.includes(ids.B);
  });
  check("Two discovery.discovery.triggered (A and B) after the match", true);
  const afterMatchForA = await waitFor("post-match lot for A", () => suggestionsSince(suggestionsBeforeMatch, ids.A).at(-1));
  check("A's new lot does not include B", !afterMatchForA.suggestions.includes(ids.B), JSON.stringify(afterMatchForA.suggestions));
  const afterMatchForB = await waitFor("post-match lot for B", () => suggestionsSince(suggestionsBeforeMatch, ids.B).at(-1));
  check("B's new lot does not include A", !afterMatchForB.suggestions.includes(ids.A), JSON.stringify(afterMatchForB.suggestions));

  console.log("\n4. A dislikes C");
  const dislikeStatus = (await swipe(tokens.A, ids.C, false)).status;
  const dislike = await waitFor("dislike row", () => discoverySql(`select liked from swipes where requester_id='${ids.A}' and target_id='${ids.C}'`));
  check("swipes has (A, C, liked = false)", dislikeStatus === 202 && dislike === "f", `status=${dislikeStatus} liked=${dislike}`);

  console.log("\n5. B deactivated");
  const triggeredBeforeDeactivation = observed.triggered.length;
  const deactivation = await updateProfile(tokens.B, ids.B, { isActive: false });
  const inactive = await waitFor("B inactive in Discovery", () => discoverySql(`select is_active from profiles where id='${ids.B}'`) === "f");
  check("PUT isActive:false updated B in Discovery", deactivation.status === 200 && inactive === true);
  await sleep(QUIET_PERIOD_MS);
  await drainObservers();
  check("Inactive profile does not trigger a discovery", !observed.triggered.slice(triggeredBeforeDeactivation).some((event) => event.profileId === ids.B));

  console.log("\n6. C's list empties → replenished without B");
  const suggestionsBeforeC = observed.suggestions.length;
  await getSuggestions(tokens.C);
  const replenishedC = await waitFor("replenished lot for C", () => suggestionsSince(suggestionsBeforeC, ids.C).at(-1));
  check("C's replenished lot contains A and not B", replenishedC.suggestions.includes(ids.A) && !replenishedC.suggestions.includes(ids.B), JSON.stringify(replenishedC.suggestions));

  console.log("\n7. New profile D; A's list empties → only unevaluated profiles come back");
  const tokenD = await register("diego");
  ids.D = await createProfile(tokenD, { name: "Diego Druida", experience: "beginner" });
  await waitFor("D copied", () => discoverySql(`select count(*) from profiles where id='${ids.D}'`) === "1");
  await getSuggestions(tokens.A);
  const waitMs = Math.max(0, replenishStartedAt + REPLENISH_COOLDOWN_MS - Date.now());
  console.log(`  ...waiting ${Math.ceil(waitMs / 1000)}s for the Match replenish cooldown`);
  await sleep(waitMs + 1_000);
  const suggestionsBeforeA = observed.suggestions.length;
  const replenishmentsBefore = await replenishmentCount();
  const emptyList = await getSuggestions(tokens.A);
  const replenishedA = await waitFor("replenished lot for A", () => suggestionsSince(suggestionsBeforeA, ids.A).at(-1), EVENT_TIMEOUT_MS * 2);
  check("Empty list for A (GET after cooldown)", emptyList.length === 0, JSON.stringify(emptyList));
  check("Replenished lot for A is exactly [D] (no B: match/inactive; no C: disliked)", JSON.stringify(replenishedA.suggestions) === JSON.stringify([ids.D]), JSON.stringify(replenishedA.suggestions));
  const nextForA = await waitFor("A's list refilled", async () => {
    const list = await getSuggestions(tokens.A);
    return list.length > 0 ? list : null;
  });
  check("Next GET for A returns D", JSON.stringify(nextForA) === JSON.stringify([ids.D]), JSON.stringify(nextForA));
  check("discovery_engine_replenishments_total increased", (await replenishmentCount()) > replenishmentsBefore);

  console.log("\n8. No message parked in DLQs");
  await sleep(QUIET_PERIOD_MS);
  const parked = (await queueDepths()).filter(([name, messages]) => /\.(dlq|retry)$/.test(name) && /^(discovery-engine|match-service)\./.test(name) && messages !== "0");
  check("Every discovery-engine.* and match-service.* .dlq/.retry is empty", parked.length === 0, JSON.stringify(parked));

  console.log("\nCleanup: deactivating test profiles and removing observer queues");
  for (const [name, id] of Object.entries(ids)) {
    if (name !== "B") await updateProfile(name === "D" ? tokenD : tokens[name], id, { isActive: false });
  }
}

async function replenishmentCount() {
  const response = await fetch(`${DISCOVERY_URL}/metrics`);
  const line = (await response.text()).split("\n").find((entry) => entry.startsWith("discovery_engine_replenishments_total"));
  return line ? Number(line.trim().split(/\s+/).at(-1)) : 0;
}

try {
  await main();
} catch (error) {
  check("Run completed without errors", false, error instanceof Error ? error.message : String(error));
} finally {
  await deleteObservers().catch(() => undefined);
  const failed = results.filter((result) => !result.passed).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exitCode = failed === 0 ? 0 : 1;
}
