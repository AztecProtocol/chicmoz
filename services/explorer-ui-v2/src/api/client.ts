import axios, { type AxiosError } from "axios";
import { ZodError, type z } from "zod";
import { API_URL } from "~/service/constants";

const client = axios.create({
  baseURL: API_URL,
});

client.defaults.headers.get["Content-Type"] = "application/json";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public type: "API" | "Schema" = "API",
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

let lastSuccessfulRequest: { date: Date; path: string } | null = null;
let lastError: { date: Date; error: ApiError; path: string } | null = null;

client.interceptors.response.use(
  (response) => {
    lastSuccessfulRequest = {
      date: new Date(),
      path: response.config.url ?? "Unknown",
    };
    return response;
  },
  (error: AxiosError) => {
    if (error.response) {
      let errorString = error.response.statusText;
      try {
        errorString =
          typeof error.response.data === "string"
            ? error.response.data
            : JSON.stringify(error.response.data);
      } catch {
        // ignore
      }
      lastError = {
        date: new Date(),
        path: error.config?.url ?? "Unknown",
        error: new ApiError(error.response.status, errorString, "API"),
      };
    } else if (error.request) {
      lastError = {
        date: new Date(),
        path: error.config?.url ?? "Unknown",
        error: new ApiError(0, "No response received from server", "API"),
      };
    } else {
      lastError = {
        date: new Date(),
        path: error.config?.url ?? "Unknown",
        error: new ApiError(
          0,
          error.message || "An unexpected error occurred",
          "API",
        ),
      };
    }
    throw lastError.error;
  },
);

export const validateResponse = <T extends z.ZodType>(
  schema: T,
  data: unknown,
): z.infer<T> => {
  try {
    return schema.parse(data);
  } catch (error) {
    if (error instanceof ZodError) {
      lastError = {
        date: new Date(),
        path: "response validation",
        error: new ApiError(400, error.issues[0].message, "Schema"),
      };
    } else {
      lastError = {
        date: new Date(),
        path: "response validation",
        error: new ApiError(
          400,
          `Failed to validate response: ${(error as Error).message}`,
          "Schema",
        ),
      };
    }
    throw lastError.error;
  }
};

// Only a 404 means the resource doesn't exist. Anything else (network drop,
// 5xx, schema mismatch) is a failed load and must not render as "not found".
export const isNotFoundError = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 404;

/**
 * A by-id lookup's answer, `null` when the API answers 404. Not found is an
 * answer: react-query does not retry it, and a refetch that finds nothing
 * replaces what an earlier fetch found instead of keeping it beside an error.
 */
export const nullIfNotFound = async <T>(
  lookup: Promise<T>,
): Promise<T | null> => {
  try {
    return await lookup;
  } catch (error) {
    if (isNotFoundError(error)) {
      return null;
    }
    throw error;
  }
};

export const getLastSuccessfulRequest = () => lastSuccessfulRequest;
export const getLastError = () => lastError;

export default client;
