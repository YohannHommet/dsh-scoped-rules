/** User-facing configuration of the scoped-rules plugin, validated when the plugin activates. */
import z from '@deepseek-ai/schemastery'
import { DEFAULTS } from './rules.js'

// A relative path that stays inside the directory owning it and names a folder below it: no
// absolute path, no `..` segment, not `.` alone.
const INSIDE_OWNER = /^(?![\\/]|[A-Za-z]:)(?!.*(^|[\\/])\.\.([\\/]|$))(?=.*[^./\\]).+$/

export const Config = z.object({
  rulesDir: z.string().pattern(INSIDE_OWNER).default(DEFAULTS.rulesDir)
    .description('Folder holding the rules, relative to each directory that owns one.'),
  maxBytes: z.natural().min(1).default(DEFAULTS.maxBytes)
    .description('UTF-8 byte budget for the intro and the rules of one injected message; rules beyond it are named in a short notice, not inlined.'),
  maxFileBytes: z.natural().min(1).default(DEFAULTS.maxFileBytes)
    .description('Largest rule file loaded, in bytes; a larger file is named, not inlined.'),
  exclude: z.array(z.string()).default([...DEFAULTS.exclude])
    .description('Globs, relative to a rules folder, of rule files never loaded.'),
  outsideWorkspace: z.boolean().default(DEFAULTS.outsideWorkspace)
    .description('Also load the rules folders above a touched file that lies outside the working directory.'),
})
