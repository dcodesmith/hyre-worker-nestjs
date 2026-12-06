import { PrismaPg } from "@prisma/adapter-pg";

const VALID_POSTGRES_IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export interface PrismaPgPoolOptions {
  connectionTimeoutMillis?: number;
  idleTimeoutMillis?: number;
  options?: string;
}

/**
 * Extract a non-default PostgreSQL schema from a `DATABASE_URL` `?schema=...` query parameter.
 * Returns `undefined` when missing, unparseable, or equal to `"public"`.
 */
export function extractCustomPostgresSchema(databaseUrl: string | undefined): string | undefined {
  if (!databaseUrl) {
    return undefined;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(databaseUrl);
  } catch {
    return undefined;
  }

  const schema = parsedUrl.searchParams.get("schema")?.trim();
  if (!schema || schema === "public") {
    return undefined;
  }

  if (!VALID_POSTGRES_IDENTIFIER_REGEX.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema name: "${schema}"`);
  }

  return schema;
}

/**
 * Create a `PrismaPg` adapter that honors a non-`public` `?schema=` query parameter in
 * `DATABASE_URL` by setting both `PoolConfig.options` (`-c search_path=<schema>,public`)
 * and `PrismaPg`'s `{ schema }` option.
 */
export function createPrismaPgAdapter(
  databaseUrl: string | undefined,
  poolOptions?: PrismaPgPoolOptions,
): PrismaPg {
  const schema = extractCustomPostgresSchema(databaseUrl);
  if (!schema || !databaseUrl) {
    return new PrismaPg({
      ...poolOptions,
      connectionString: databaseUrl,
    });
  }

  const parsedUrl = new URL(databaseUrl);
  const existingUrlOptions = parsedUrl.searchParams.get("options")?.trim();
  if (existingUrlOptions !== undefined) {
    parsedUrl.searchParams.delete("options");
  }

  const searchPathOption = `-c search_path=${schema},public`;
  const mergedOptions = [existingUrlOptions, poolOptions?.options, searchPathOption]
    .filter((value): value is string => Boolean(value && value.length > 0))
    .join(" ");

  return new PrismaPg(
    {
      ...poolOptions,
      connectionString: parsedUrl.toString(),
      options: mergedOptions,
    },
    { schema },
  );
}
