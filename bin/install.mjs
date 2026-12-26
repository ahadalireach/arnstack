import { getSupportedAgents, installSkills, listSkills, resolveSource } from 'skills'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { acquireFileLock } from '../skills/orchestrator/scripts/memory-store.mjs'
import { resources, standalone } from './skill-files.mjs'

const defaultAgents = ['codex', 'claude-code', 'antigravity-cli']
const supported = new Map(getSupportedAgents().map(agent => [agent.id, agent]))
export const agentNames = new Map([...supported.keys()].map(id => [id, id]))
for (const [alias, id] of Object.entries({ claude: 'claude-code', gemini: 'gemini-cli', kiro: 'kiro-cli', agy: 'antigravity-cli' })) {
  if (supported.has(id) && !agentNames.has(alias)) agentNames.set(alias, id)
}

export function installAgents(names = defaultAgents) {
  return [...new Set(names.map(name => {
    if (!agentNames.has(name)) throw Error(`Unknown agent: ${name}. Run arnstack --list-agents.`)
    return agentNames.get(name)
  }))]
}

const conflictModes = ['skip', 'rename', 'overwrite']
const prefixPattern = /^[a-z0-9][a-z0-9-]*$/
const arnstackSourcePattern = /(^|[\\/])(fossasia\/arnstack|ArnavBallinCode\/arnstack)([\\/]|$)|(^|[\\/])arnstack([\\/]skills)?$/i

function readJson(path) {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > 1024 * 1024) return {}
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

export function isArnstackSource(sourceValue, currentSource) {
  if (typeof sourceValue !== 'string' || !sourceValue) return false
  if (currentSource && resolve(sourceValue) === resolve(currentSource)) return true
  if (arnstackSourcePattern.test(sourceValue)) return true
  // npm link records the checkout's actual directory, which can have any name.
  return isAbsolute(sourceValue) && basename(sourceValue) === 'skills' &&
    readJson(join(dirname(sourceValue), 'package.json'))?.name === 'arnstack'
}

function lockEntries(cwd, scope) {
  const path = scope === 'global'
    ? join(homedir(), '.agents', '.skill-lock.json')
    : join(cwd, 'skills-lock.json')
  const data = readJson(path)
  return data?.skills && typeof data.skills === 'object' ? data.skills : {}
}

function agentSkillDirs(cwd, scope, targetAgents) {
  const dirs = new Set()
  dirs.add(scope === 'global' ? join(homedir(), '.agents', 'skills') : join(cwd, '.agents', 'skills'))
  for (const id of targetAgents) {
    const info = supported.get(id)
    if (!info) continue
    if (scope === 'global' && info.globalSkillsDir) dirs.add(info.globalSkillsDir)
    else if (scope === 'project' && info.projectSkillsDir) dirs.add(join(cwd, info.projectSkillsDir))
  }
  return [...dirs]
}

// A lock entry covers a name across agents. A different agent can still have
// its own copy of that name, so check each destination before replacing it.
function hasArnstackMetadata(dir) {
  try {
    const path = join(dir, 'SKILL.md')
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 1024 * 1024) return false
    const front = readFileSync(path, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1]
    return /^  author: ArnavBallinCode$/m.test(front)
  } catch {
    return false
  }
}

async function detectExisting(cwd, scope, targetAgents, source) {
  const locks = lockEntries(cwd, scope)
  const existing = new Map()
  const local = scope === 'global' ? 'user' : 'project'
  const classify = name => {
    const entry = locks[name]
    if (!entry) return local
    const from = entry.sourceType === 'local' && typeof entry.source === 'string' ? resolve(cwd, entry.source) : entry.source
    return isArnstackSource(from, source) ? 'arnstack' : 'external'
  }

  if (existsSync(cwd)) {
    try {
      const listed = await listSkills({ cwd, scope, agents: targetAgents })
      for (const skill of listed.skills) {
        const owner = skill.source
          ? (isArnstackSource(skill.source, source) ? 'arnstack' : 'external')
          : classify(skill.name)
        existing.set(skill.name, { name: skill.name, path: skill.path, owner, source: skill.source, renamedFrom: skill.renamedFrom })
      }
    } catch {
      // Fall back to direct directory inspection when a target directory or lockfile is unreadable.
    }
  }

  for (const dir of agentSkillDirs(cwd, scope, targetAgents)) {
    if (!existsSync(dir)) continue
    // Probe the lowercase install path so Review also protects review on case-insensitive volumes.
    let entries
    try { entries = new Set(readdirSync(dir)) } catch { continue }
    for (const entry of entries) {
      const name = entry.toLowerCase()
      if (name.startsWith('.') || (entry !== name && entries.has(name))) continue
      const full = join(dir, entry)
      try {
        if (!readdirSync(join(dir, name)).length) continue
      } catch (error) {
        // Only a dangling link is safe to replace. A file or unreadable directory may be personal.
        if (error.code !== 'ENOENT') existing.set(name, { name, path: full, owner: local })
        continue
      }
      const hit = existing.get(name)
      const owner = hit?.owner ?? classify(name)
      if (owner === 'arnstack' && !hasArnstackMetadata(full)) {
        existing.set(name, { name, path: full, owner: local })
      } else if (!hit) {
        existing.set(name, { name, path: full, owner })
      }
    }
  }

  return existing
}

export async function listBundledSkills(source) {
  const handle = await resolveSource(source)
  try {
    return handle.skills.map(skill => ({ name: skill.name, description: skill.description }))
  } finally {
    await handle.dispose()
  }
}

export async function planSkillInstall({ source, cwd, scope, requestedSkills, agents, onConflict = 'skip', prefix }) {
  const projectOnly = agents.filter(id => !supported.get(id)?.globalSkillsDir)
  if (scope === 'global' && projectOnly.length) {
    throw Error(`Use --project to install skills for ${projectOnly.join(', ')}. These agents have no global skills directory.`)
  }
  if (!conflictModes.includes(onConflict)) {
    throw Error(`Choose --on-conflict from ${conflictModes.join(', ')}.`)
  }
  if (prefix !== undefined && !prefixPattern.test(prefix)) {
    throw Error('Use a lowercase alphanumeric/hyphen --prefix (for example arnstack-).')
  }

  const handle = await resolveSource(source)
  let available
  try {
    available = handle.skills.map(s => s.name)
  } finally {
    await handle.dispose()
  }

  const selected = requestedSkills?.length
    ? requestedSkills.map(name => {
      if (!available.includes(name)) throw Error(`Unknown skill: ${name}. Run arnstack --list.`)
      return name
    })
    : available

  const existing = await detectExisting(cwd, scope, agents, source)
  const install = []
  const rename = {}
  const collisions = []
  const skipped = []

  for (const name of selected) {
    const baseTarget = prefix && !name.startsWith(prefix) ? prefix + name : name
    const hit = existing.get(baseTarget)
    if (hit && hit.owner !== 'arnstack') {
      if (onConflict === 'skip') {
        collisions.push({ name, targetName: baseTarget, path: hit.path, owner: hit.owner, action: 'skip' })
        skipped.push(name)
        continue
      }
      if (onConflict === 'rename') {
        const altPrefix = prefix || 'arnstack-'
        const altName = name.startsWith(altPrefix) ? name : altPrefix + name
        const altHit = existing.get(altName)
        if (altHit && altHit.owner !== 'arnstack') {
          collisions.push({ name, targetName: baseTarget, path: hit.path, owner: hit.owner, action: 'skip' })
          skipped.push(name)
          continue
        }
        collisions.push({ name, targetName: altName, collidingPath: hit.path, owner: hit.owner, action: 'rename' })
        install.push(name)
        rename[name] = altName
        continue
      }
      collisions.push({ name, targetName: baseTarget, path: hit.path, owner: hit.owner, action: 'overwrite' })
    }
    install.push(name)
    if (baseTarget !== name) rename[name] = baseTarget
  }

  return { selected, install, rename, collisions, skipped, onConflict, ...(prefix && { prefix }) }
}

// An interrupted cache cleanup can leave the directory but remove a helper.
function matchesBundle(root, files) {
  try {
    if (!lstatSync(root).isDirectory()) return false
    let count = 0
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) continue
      const path = join(entry.parentPath, entry.name)
      const expected = files.get(relative(root, path))
      if (!entry.isFile() || !expected || !readFileSync(path).equals(expected.bytes)) return false
      if (process.platform !== 'win32' && (lstatSync(path).mode & 0o100) !== (expected.mode & 0o100)) return false
      count++
    }
    return count === files.size
  } catch {
    return false
  }
}

// Give the Skills installer the final files up front so its copies, links and
// lockfile hashes agree. Keep the source available for subsequent restores.
function installSource(source, plan) {
  const dirs = readdirSync(source, { withFileTypes: true })
    .filter(item => item.isDirectory() && !item.name.startsWith('.'))
  // In a complete install all sibling links already resolve as written.
  if (plan.install.length === dirs.length && !Object.keys(plan.rename).length) return source
  // Read each skill's files only when a selected skill links to it.
  const names = new Set(dirs.map(({ name }) => name))
  const loaded = new Map()
  const catalog = {
    has: name => names.has(name),
    get: name => {
      if (!loaded.has(name)) loaded.set(name, resources(join(source, name)))
      return loaded.get(name)
    },
  }
  const files = new Map()
  const skills = join('arnstack', 'skills')
  let bundled = false
  for (const name of plan.install.toSorted()) {
    const skill = standalone(name, catalog)
    for (const [path, [data, mode]] of Object.entries(skill)) {
      if (path.startsWith('references/related/')) bundled = true
      let bytes = data
      if (plan.rename[name] && path === 'agents/openai.yaml') {
        const prompt = data.toString().replace(/\$[\w-]+/g, token => token === '$' + name ? '$' + plan.rename[name] : token)
        bytes = Buffer.from(prompt)
        bundled = true
      }
      files.set(join(skills, name, path), { bytes, mode })
    }
  }
  if (!bundled) return source
  const hash = createHash('sha256')
  for (const [path, { bytes, mode }] of files) hash.update(JSON.stringify([path, mode, bytes.length])).update(bytes)
  const cache = join(homedir(), '.cache', 'arnstack')
  const root = join(cache, hash.digest('hex'))
  if (!matchesBundle(root, files)) {
    mkdirSync(cache, { recursive: true })
    const temp = mkdtempSync(join(cache, 'skills-'))
    try {
      for (const [path, { bytes, mode }] of files) {
        const target = join(temp, 'new', path)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, bytes, { mode })
      }
      // Recheck under the lock so a second repair never moves a valid bundle out from under readers.
      const unlock = acquireFileLock(root, 10_000, 'skill cache')
      try {
        if (!matchesBundle(root, files)) {
          if (lstatSync(root, { throwIfNoEntry: false })) renameSync(root, join(temp, 'old'))
          renameSync(join(temp, 'new'), root)
        }
      } catch (error) {
        // Another process may already have published this exact bundle.
        if (!matchesBundle(root, files)) throw error
      } finally {
        unlock()
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }
  return join(root, skills)
}

export async function executeSkillInstall({ source, cwd, scope, agents, plan }) {
  if (!plan.install.length) {
    return { installed: [], skipped: plan.skipped, failed: [], collisions: plan.collisions }
  }
  const result = await installSkills(installSource(source, plan), {
    cwd,
    scope,
    skills: plan.install,
    agents,
    ...(Object.keys(plan.rename).length && { rename: plan.rename }),
    telemetry: false,
  })
  return { ...result, collisions: plan.collisions }
}
