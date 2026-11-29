import type { Context } from '@deepseek-ai/cordis'

/** CloudQ currently has no persisted Cordis configuration fields. */
export type Config = Record<string, never>

/** No hard dependencies: version diagnostics run before optional service binding. */
export declare const inject: readonly []

/** Runtime configuration schema exported for Cordis. */
export declare const Config: unknown

/** Check DSH compatibility and bind the CloudQ skill and loopback HTTP routes. */
export declare function apply(ctx: Context, config?: Config): void
