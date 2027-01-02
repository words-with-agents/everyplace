const unsupported = (name: string) => () => {
  throw new Error(`Kysely is not bundled in Everyplace (${name}); Everyplace uses Drizzle.`)
}

export function getKyselyDatabaseType(): null {
  return null
}

export const createKyselyAdapter = unsupported("createKyselyAdapter")
export const kyselyAdapter = unsupported("kyselyAdapter")
export const getMigrations = unsupported("getMigrations")
export const getMssqlSchema = unsupported("getMssqlSchema")
export const getPostgresSchema = unsupported("getPostgresSchema")
export const introspectPostgresTables = unsupported("introspectPostgresTables")
export const toIntrospectedTables = unsupported("toIntrospectedTables")
export const toPhysicalSchema = unsupported("toPhysicalSchema")
export const sql = unsupported("sql")
