import { readdirSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'

// Only ship skill resources, never local dotfiles, caches or symlinks.
export function resources(root, prefix = '') {
  const files = {}
  for (const item of readdirSync(join(root, prefix), { withFileTypes: true })) {
    if (item.name.startsWith('.') || item.name === '__pycache__') continue
    const path = prefix + item.name
    if (item.isDirectory() && ['scripts', 'agents', 'references', 'assets'].includes(item.name)) {
      Object.assign(files, resources(root, path + '/'))
    } else if (item.isFile() && /(?:^SKILL\.md$|^scripts\/pr-wait$|\.(?:md|mjs|py|yaml|txt)$)/.test(path)) {
      const mode = path === 'scripts/pr-wait' ? 0o755 : 0o644
      files[path] = [readFileSync(join(root, path)), mode]
    } else {
      throw Error('Unexpected skill resource: ' + join(root, path))
    }
  }
  return files
}

// Keep one SKILL.md and bundle linked skills as supporting material.
// A Set terminates cycles such as plan ↔ orchestrator.
export function standalone(name, catalog) {
  const included = new Set([name])
  const files = {}
  const destination = (owner, path) => owner === name ? path :
    'references/related/' + owner + '/' + (path === 'SKILL.md' ? 'instructions.md' : path)

  for (const owner of included) {
    for (const [path, [bytes, mode]] of Object.entries(catalog.get(owner))) {
      const output = destination(owner, path)
      if (Object.hasOwn(files, output)) throw Error('Duplicate skill resource: ' + output)
      if (!path.endsWith('.md')) {
        files[output] = [bytes, mode]
        continue
      }
      const text = bytes.toString().replace(/\]\(([^#:)]+)(#[^)]*)?\)/g, (_, link, anchor = '') => {
        const target = posix.join(owner, posix.dirname(path), link)
        const [skill, ...parts] = target.split('/')
        const file = parts.join('/')
        if (!catalog.has(skill) || !Object.hasOwn(catalog.get(skill), file)) {
          throw Error('Missing skill link in ' + owner + '/' + path + ': ' + link)
        }
        included.add(skill)
        return '](' + posix.relative(posix.dirname(output), destination(skill, file)) + anchor + ')'
      })
      files[output] = [Buffer.from(text), mode]
    }
  }
  return files
}
