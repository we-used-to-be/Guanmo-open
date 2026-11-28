import { UnsupportedCapabilityError } from './externalHttp'
const runtimeState = { status: 'idle' } as const
export function getDatabaseRuntimeState() { return runtimeState }
export function subscribeDatabaseRuntimeState() { return () => {} }
export function isDatabaseReady(): false { return false }
export function getDatabase(): never { throw new UnsupportedCapabilityError('数据库相关能力') }
export async function initDatabase(): Promise<never> { throw new UnsupportedCapabilityError('数据库相关能力') }
