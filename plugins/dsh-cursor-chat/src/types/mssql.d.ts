declare module 'mssql' {
  export class ConnectionPool {
    constructor(config: {
      connectionString?: string
      server?: string
      requestTimeout?: number
      connectionTimeout?: number
      pool?: { max?: number; min?: number; idleTimeoutMillis?: number }
      options?: Record<string, unknown>
    })
    connect(): Promise<ConnectionPool>
    close(): Promise<void>
    request(): Request
    static parseConnectionString(connectionString: string): {
      server?: string
      connectionTimeout?: number
      requestTimeout?: number
      options?: Record<string, unknown>
      pool?: { max?: number; min?: number; idleTimeoutMillis?: number }
    }
  }

  export class Transaction {
    constructor(pool: ConnectionPool)
    begin(): Promise<void>
    commit(): Promise<void>
    rollback(): Promise<void>
  }

  export class Request {
    constructor(parent?: Transaction | ConnectionPool)
    input(name: string, type: unknown, value: unknown): this
    query(command: string): Promise<{ recordset?: Array<Record<string, unknown>> }>
  }

  export function NVarChar(length: number): unknown
  export function Char(length: number): unknown
  export const DateTime2: unknown

  const mssql: {
    ConnectionPool: typeof ConnectionPool
    Transaction: typeof Transaction
    Request: typeof Request
    NVarChar: typeof NVarChar
    Char: typeof Char
    DateTime2: typeof DateTime2
  }
  export default mssql
}
