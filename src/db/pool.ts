import pg from 'pg'

export type Pool = pg.Pool

/** Anything that can run a query: the app pool, a test pool, or a PoolClient inside BEGIN/COMMIT. */
export type Queryable = Pick<pg.Pool, 'query'>

export const createPool = (databaseUrl: string): Pool =>
  new pg.Pool({ connectionString: databaseUrl })
