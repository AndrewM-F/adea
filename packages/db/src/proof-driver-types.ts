// Proof scripts resolve the PostgreSQL driver from this workspace at runtime.
export type PostgresFactory = typeof import('postgres').default
export type PostgresQueryParameters = Parameters<ReturnType<PostgresFactory>['unsafe']>[1]
