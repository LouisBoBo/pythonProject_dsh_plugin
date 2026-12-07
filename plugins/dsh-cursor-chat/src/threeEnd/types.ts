export const ARCHITECTURE = 'three-end-plugins' as const
export const ORDER = 'server-first-when-server-changes' as const

export class PortraitError extends Error {
  readonly code: 'directory_invalid'

  constructor(code: 'directory_invalid', message: string) {
    super(message)
    this.name = 'PortraitError'
    this.code = code
  }
}

export interface ServerPlugin {
  directory: string
  assembly: string
  artifact: string
}

export interface WebPlugin {
  directory: string
  subapp: string
  public_path: string
}

export interface AppPlugin {
  directory: string
  name: string
  zip: string
  version_type: string
}

export interface Lane<T> {
  root_present: boolean
  root: string
  artifact: 'dll' | 'dist-dir' | 'zip'
  deploy: 'host-plugins-restart' | 'web-host-subapp' | 'app-resource-upgrade'
  plugins: T[]
}

export interface Portrait {
  v: 1
  project_id: string
  workspace_path: string
  display_name: string
  architecture: typeof ARCHITECTURE
  created_at: string
  updated_at: string
  server: Lane<ServerPlugin>
  web: Lane<WebPlugin>
  app: Lane<AppPlugin>
  order: typeof ORDER
}

export interface EnsureResult {
  matched: boolean
  project_id: string
  portrait: Portrait | null
}
