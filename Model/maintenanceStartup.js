import { maintenance } from './maintenance.js'
import { recoverFullBackup } from './fullBackup.js'

// Run before configSafety reads, repairs or watches QQBot.yaml. Old status
// summaries never suppress login. Recovery only reconciles the transaction log.
await maintenance.startup(() => recoverFullBackup({ maintenanceRedis: globalThis.redis }))
