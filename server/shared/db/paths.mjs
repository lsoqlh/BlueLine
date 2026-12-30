import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnv } from '../env.mjs'

loadEnv()
const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

// Relative environment paths belong to server/. CLI arguments belong to the caller.
export function databasePath(explicit) {
  if (explicit != null) {
    if (!explicit.trim()) throw new Error('Empty --db path')
    return resolve(explicit)
  }
  return resolve(serverRoot, process.env.BLUE_LINE_DB_FILE || 'blueline.sqlite')
}

export function databaseArgument(args) {
  const i = args.indexOf('--db')
  if (i >= 0) {
    if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('--db requires a path')
    return databasePath(args[i + 1])
  }
  return databasePath(args.find((arg) => arg.startsWith('--db='))?.slice(5))
}
