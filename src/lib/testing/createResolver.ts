import type {
  DefaultBodyType,
  HttpHandler,
  HttpResponseResolver,
  PathParams,
} from "msw";
import { delay, http, HttpResponse } from "msw";

type Method = "get" | "post" | "put" | "patch" | "delete";

export type ResolverInfo = Parameters<
  HttpResponseResolver<PathParams, DefaultBodyType>
>[0];

type Reply = (info: ResolverInfo) => Response | Promise<Response>;

export type VariantOptions = {
  /** Only intercept requests matching this predicate; others pass through to the next handler. */
  when?: (info: ResolverInfo) => boolean;
};

type ResolverOptions<TData, TError> = {
  method: Method;
  /** MSW URL pattern, e.g. `/MAAS/a/v3/zones/:id` or `/users/me:statistics`. */
  path: string;
  /** Default success payload passed to `handler()`. */
  data?: TData;
  /** Default error payload passed to `error()`; its `code` must be an HTTP error status (400-599). */
  error: TError;
  /** Success status code; defaults to 200. */
  status?: number;
  /** Custom success response, e.g. looking up an item by path param. */
  respond?: (data: TData | undefined, info: ResolverInfo) => Response;
};

export type Resolver<TData, TError> = {
  /** Whether any variant intercepted a request since creation or the last reset. */
  resolved: boolean;
  /** Parsed JSON body of the last intercepted request, or `null` if unavailable. */
  body: unknown;
  /** Responds with `data`; pass a promise to hold the response until it settles. */
  handler: (
    data?: TData | Promise<TData>,
    options?: VariantOptions,
  ) => HttpHandler;
  /** Responds with an error payload; throws if its `code` is not an HTTP error status. */
  error: (error?: TError, options?: VariantOptions) => HttpHandler;
  /** Simulates a transport failure (connection refused/reset). */
  networkError: (options?: VariantOptions) => HttpHandler;
  /** Delays the success response; `"infinite"` leaves the request pending. */
  delayed: (
    ms: number | "infinite",
    data?: TData,
    options?: VariantOptions,
  ) => HttpHandler;
  /** Responds with a non-JSON body, e.g. a proxy error page. */
  malformed: (status?: number, options?: VariantOptions) => HttpHandler;
};

const registry = new Set<Resolver<unknown, unknown>>();

/**
 * Clears request tracking on every resolver created by `createResolver`.
 *
 * Call in `beforeEach` to reset `resolved` and `body` between tests.
 */
export const resetResolvers = (): void => {
  registry.forEach((resolver) => {
    resolver.resolved = false;
    resolver.body = null;
  });
};

/**
 * Creates a JSON response for a resource that could not be found.
 *
 * @returns A 404 response with a "Not found" error payload.
 */
export const notFound = (): Response =>
  HttpResponse.json(
    { message: "Not found", code: 404, kind: "Error" },
    { status: 404 },
  );

/**
 * Creates MSW request handler variants with shared request tracking.
 *
 * Register the returned handlers with an MSW server to simulate successful,
 * error, delayed, network failure, or malformed responses. Each matching
 * request updates `resolved` and `body`; a variant's `when` predicate can
 * leave non-matching requests for the next handler.
 *
 * URL patterns support path parameters (e.g. `zones/:id`) and literal action
 * separators (e.g. `zones:statistics`). Only pathname action separators are
 * escaped; full URLs retain their scheme and authority. No API base path is added.
 *
 * @typeParam TData  - The success payload type.
 * @typeParam TError - The error payload type, with an HTTP error status code.
 * @param options         - Request matching and default response options.
 * @param options.method  - The HTTP method to intercept.
 * @param options.path    - The MSW URL pattern to match.
 * @param options.data    - The default success payload.
 * @param options.error   - The default error payload; `error()` requires its
 *                          `code` to be an integer from 400 to 599.
 * @param options.status  - The success status code (defaults to 200).
 * @param options.respond - An optional custom success response factory,
 *                          receiving the payload and request information.
 * @returns Handler factories and shared `resolved` and `body` tracking.
 */
export const createResolver = <TData, TError extends { code?: number }>({
  method,
  path,
  data: defaultData,
  error: defaultError,
  status,
  respond,
}: ResolverOptions<TData, TError>): Resolver<TData, TError> => {
  // The first capture optionally matches the scheme and authority (e.g.
  // https://maas-ui-demo.internal:5443), excluding the pathname's leading slash.
  // The second captures the pathname up to any query or fragment, so only action
  // separators are escaped while path parameters remain unchanged.
  const url = path.replace(
    /^((?:[a-z][a-z\d+.-]*:)?\/\/[^/?#]*)?([^?#]*)/i,
    (_match, authority: string | undefined, pathname: string) =>
      `${authority ?? ""}${pathname.replace(/([^/]):/g, "$1\\:")}`,
  );

  const intercept = (reply: Reply, { when }: VariantOptions = {}) =>
    http[method](url, async (info) => {
      if (when && !when(info)) {
        return undefined;
      }
      resolver.resolved = true;
      resolver.body = null;
      if (
        info.request.headers.get("content-type")?.includes("application/json")
      ) {
        try {
          resolver.body = await info.request.clone().json();
        } catch (error) {
          if (!(error instanceof SyntaxError)) {
            throw error;
          }
          // eslint-disable-next-line no-console -- Report invalid JSON without changing the configured response.
          console.error(
            `[createResolver] Could not parse JSON request body for ${info.request.method} ${info.request.url}`,
            error,
          );
        }
      }
      return reply(info);
    });

  const succeed =
    (data: TData | Promise<TData> | undefined): Reply =>
    async (info) => {
      const settled = await data;
      return respond
        ? respond(settled, info)
        : HttpResponse.json(settled as DefaultBodyType, { status });
    };

  const resolver: Resolver<TData, TError> = {
    resolved: false,
    body: null,
    handler: (data = defaultData, options) => intercept(succeed(data), options),
    error: (error = defaultError, options) => {
      const errorStatus = error.code;
      if (
        errorStatus === undefined ||
        !Number.isInteger(errorStatus) ||
        errorStatus < 400 ||
        errorStatus > 599
      ) {
        throw new RangeError(
          "createResolver.error() requires an HTTP error code between 400 and 599.",
        );
      }
      return intercept(
        () => HttpResponse.json(error, { status: errorStatus }),
        options,
      );
    },
    networkError: (options) => intercept(() => HttpResponse.error(), options),
    delayed: (ms, data = defaultData, options) =>
      intercept(async (info) => {
        await delay(ms);
        return succeed(data)(info);
      }, options),
    malformed: (malformedStatus = 502, options) =>
      intercept(
        () =>
          new HttpResponse('<html lang="en"><body>Bad Gateway</body></html>', {
            status: malformedStatus,
            headers: { "Content-Type": "text/html" },
          }),
        options,
      ),
  };

  registry.add(resolver as Resolver<unknown, unknown>);
  return resolver;
};
