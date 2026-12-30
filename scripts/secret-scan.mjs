import { readFile, readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const roots = ['src', 'scripts', 'skills', 'tests', '.github', '.changes', 'docs', 'assets']
const allowed = new Set(['.js', '.mjs', '.ts', '.tsx', '.py', '.yml', '.yaml', '.json', '.md', '.svg', '.txt'])
const patterns = [
  /AKID[A-Za-z0-9]{12,}/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /(?:secret(?:Id|Key)?|token|password)\s*[:=]\s*['"][^'"\s]{16,}['"]/i,
  /qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[0-9a-f]{8}-/i,
]

export function findSecrets(text) {
  return patterns.filter(pattern => pattern.test(text))
}

async function walk(directory, findings) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await walk(path, findings)
    else if (allowed.has(extname(entry.name))) {
      for (const pattern of findSecrets(await readFile(path, 'utf8'))) findings.push(`${path}: ${pattern}`)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const findings = []
  for (const root of roots) await walk(root, findings)
  if (findings.length > 0) throw new Error(`possible committed secrets:\n${findings.join('\n')}`)
  console.log('secret scan passed')
}
