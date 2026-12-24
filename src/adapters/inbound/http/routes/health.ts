import type { FastifyInstance, FastifyPluginAsync } from "fastify";

export type DependencyChecker = () => Promise<string>;

interface HealthPluginOptions {
  dependencyCheckers?: Record<string, DependencyChecker>;
  checkTimeoutMs?: number;
}

const HEALTHY = "ok";
const DEGRADED = "degraded";
const UNHEALTHY = "error";
const HTTP_OK = 200;
const HTTP_SERVICE_UNAVAILABLE = 503;
const DEFAULT_CHECK_TIMEOUT_MS = 3_000;

const healthResponseSchema = (statuses: string[]) => ({
  type: "object",
  properties: {
    status: { type: "string", enum: statuses },
    dependencies: { type: "object", additionalProperties: { type: "string" } },
  },
});

const routeSchema = {
  tags: ["Observability"],
  summary: "Health check",
  description: "Returns the health status of the service and its dependencies.",
  response: {
    [HTTP_OK]: healthResponseSchema([HEALTHY]),
    [HTTP_SERVICE_UNAVAILABLE]: healthResponseSchema([DEGRADED]),
  },
};

function rejectAfter(timeoutMs: number): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error(`Health check timed out after ${timeoutMs}ms`)), timeoutMs).unref();
  });
}

async function runCheck(check: DependencyChecker, timeoutMs: number): Promise<string> {
  try {
    return await Promise.race([check(), rejectAfter(timeoutMs)]);
  } catch {
    return UNHEALTHY;
  }
}

async function checkDependencies(
  checkers: Record<string, DependencyChecker>,
  timeoutMs: number,
): Promise<Record<string, string>> {
  const entries = Object.entries(checkers);
  const statuses = await Promise.all(entries.map(([, check]) => runCheck(check, timeoutMs)));
  return Object.fromEntries(entries.map(([name], index) => [name, statuses[index]]));
}

const healthRoutes: FastifyPluginAsync<HealthPluginOptions> = async (
  fastify: FastifyInstance,
  options: HealthPluginOptions,
) => {
  const checkers = options.dependencyCheckers ?? {};
  const timeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;

  fastify.get("/health", { schema: routeSchema }, async (_request, reply) => {
    const dependencies = await checkDependencies(checkers, timeoutMs);
    const allHealthy = Object.values(dependencies).every((status) => status === HEALTHY);

    return reply.status(allHealthy ? HTTP_OK : HTTP_SERVICE_UNAVAILABLE).send({
      status: allHealthy ? HEALTHY : DEGRADED,
      dependencies,
    });
  });
};

export default healthRoutes;
